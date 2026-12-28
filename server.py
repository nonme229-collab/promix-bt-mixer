import asyncio
import base64
import io
import json
import mimetypes
import os
import re
import socket
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional

import httpx
import qrcode
import uvicorn
import yt_dlp
from fastapi import FastAPI, File, HTTPException, Query, Request, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
IS_CLOUD = bool(
    os.environ.get("RENDER")
    or os.environ.get("RAILWAY_ENVIRONMENT")
    or os.environ.get("FLY_APP_NAME")
    or os.environ.get("CLOUD_MODE")
)
DATA_ROOT = Path(os.environ.get("MIXER_DATA_DIR", "/tmp/promix-bt" if IS_CLOUD else str(BASE_DIR)))
CACHE_DIR = DATA_ROOT / "cache"
UPLOAD_DIR = DATA_ROOT / "uploads"

CACHE_DIR.mkdir(parents=True, exist_ok=True)
UPLOAD_DIR.mkdir(parents=True, exist_ok=True)

PORT = int(os.environ.get("PORT") or os.environ.get("MIXER_PORT") or "8765")
MAX_CACHE_FILES = int(os.environ.get("MAX_CACHE_FILES", "16" if IS_CLOUD else "40"))
LONG_TRACK_SECONDS = 900  # > 15 min uses streaming proxy instead of full download
SERVER_STARTED_AT = time.time()


def _resolve_cookies_file() -> Optional[str]:
    b64 = (os.environ.get("YOUTUBE_COOKIES_B64") or "").strip()
    if b64:
        try:
            dest = DATA_ROOT / "yt_cookies.txt"
            dest.write_bytes(base64.b64decode(b64))
            return str(dest)
        except Exception:
            pass
    raw_txt = (os.environ.get("YOUTUBE_COOKIES_TXT") or "").strip()
    if raw_txt:
        try:
            dest = DATA_ROOT / "yt_cookies.txt"
            dest.write_text(raw_txt, encoding="utf-8")
            return str(dest)
        except Exception:
            pass
    path = (os.environ.get("YOUTUBE_COOKIES_FILE") or "").strip()
    if path and Path(path).exists():
        return path
    return None


COOKIES_FILE = _resolve_cookies_file()

YOUTUBE_ID_RE = re.compile(
    r"(?:v=|\/v\/|youtu\.be\/|\/embed\/|\/shorts\/|music\.youtube\.com\/watch\?v=)([A-Za-z0-9_-]{11})"
)

app = FastAPI(title="PRO-MIX BT Digital Console Server")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")

# In-memory locks & stream URL cache
download_locks: Dict[str, asyncio.Lock] = {}
stream_url_cache: Dict[str, Dict[str, Any]] = {}


def get_lan_ip() -> str:
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("8.8.8.8", 80))
            ip = s.getsockname()[0]
            if ip and not ip.startswith("127."):
                return ip
    except Exception:
        pass
    try:
        hostname = socket.gethostname()
        for info in socket.getaddrinfo(hostname, None, socket.AF_INET):
            ip = info[4][0]
            if ip and not ip.startswith("127.") and not ip.startswith("169.254."):
                return ip
    except Exception:
        pass
    return "127.0.0.1"


def format_duration(seconds: Optional[float]) -> str:
    if not seconds or seconds <= 0:
        return "0:00"
    total = int(seconds)
    hrs, rem = divmod(total, 3600)
    mins, secs = divmod(rem, 60)
    if hrs > 0:
        return f"{hrs}:{mins:02d}:{secs:02d}"
    return f"{mins}:{secs:02d}"


def extract_youtube_id(text: str) -> Optional[str]:
    text = text.strip()
    if re.fullmatch(r"[A-Za-z0-9_-]{11}", text):
        return text
    m = YOUTUBE_ID_RE.search(text)
    return m.group(1) if m else None


def cleanup_cache():
    try:
        meta_files = sorted(CACHE_DIR.glob("*.json"), key=lambda p: p.stat().st_mtime)
        while len(meta_files) > MAX_CACHE_FILES:
            oldest = meta_files.pop(0)
            vid = oldest.stem
            for f in CACHE_DIR.glob(f"{vid}.*"):
                try:
                    f.unlink()
                except OSError:
                    pass
    except Exception:
        pass


def make_initial_state() -> Dict[str, Any]:
    def ch(cid: str, name: str, color: str, xf: str) -> Dict[str, Any]:
        return {
            "id": cid,
            "name": name,
            "color": color,
            "fader": 0.80,
            "gain": 0.0,
            "hpf": 20.0,
            "eqLow": 0.0,
            "eqMid": 0.0,
            "eqHigh": 0.0,
            "pan": 0.0,
            "reverbSend": 0.0,
            "mute": False,
            "solo": False,
            "xfAssign": xf,
            "rate": 1.0,
            "loop": False,
            "track": None,
            "transport": {
                "playing": False,
                "position": 0.0,
                "updatedAt": time.time(),
            },
        }

    return {
        "outputMode": "iphone",  # "iphone" | "pc"
        "master": {
            "fader": 0.85,
            "mute": False,
            "dim": False,
            "mono": False,
            "stereoWidth": 1.0,
            "bassBoost": 0.0,
            "bassPunch": 0.0,
            "eq": [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            "eqPreset": "flat",
            "compEnabled": True,
            "compThreshold": -14.0,
            "compRatio": 4.0,
            "compMakeup": 0.0,
            "limiterEnabled": True,
            "reverbEnabled": True,
            "reverbReturn": 0.25,
            "reverbRoom": "club",
            "crossfader": 0.0,
        },
        "channels": {
            "ch1": ch("ch1", "CH 1 · YT A", "#06b6d4", "A"),
            "ch2": ch("ch2", "CH 2 · YT B", "#f59e0b", "B"),
            "ch3": ch("ch3", "CH 3 · YT C", "#a855f7", "THRU"),
            "ch4": ch("ch4", "CH 4 · AUX", "#10b981", "THRU"),
        },
        "queue": [],
    }


console_state: Dict[str, Any] = make_initial_state()


class ConnectionManager:
    def __init__(self):
        self.clients: Dict[WebSocket, str] = {}  # ws -> role ("mobile" | "pc-output")

    async def connect(self, ws: WebSocket):
        await ws.accept()
        self.clients[ws] = "mobile"

    def disconnect(self, ws: WebSocket):
        self.clients.pop(ws, None)

    def set_role(self, ws: WebSocket, role: str):
        self.clients[ws] = role

    def presence(self) -> Dict[str, int]:
        roles = list(self.clients.values())
        return {
            "mobile": roles.count("mobile"),
            "pcOutput": roles.count("pc-output"),
            "total": len(roles),
        }

    async def broadcast(self, message: Dict[str, Any], exclude: Optional[WebSocket] = None, only_role: Optional[str] = None):
        dead: List[WebSocket] = []
        payload = json.dumps(message)
        for ws, role in list(self.clients.items()):
            if ws is exclude:
                continue
            if only_role and role != only_role:
                continue
            try:
                await ws.send_text(payload)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.disconnect(ws)


manager = ConnectionManager()


def get_public_base_url(request: Request) -> str:
    host = request.headers.get("x-forwarded-host") or request.headers.get("host") or ""
    proto = request.headers.get("x-forwarded-proto") or request.url.scheme or "http"
    host_only = host.split(":")[0].lower() if host else ""
    if not host or host_only in ("localhost", "127.0.0.1", "0.0.0.0"):
        return f"http://{get_lan_ip()}:{PORT}"
    return f"{proto}://{host}"


def get_ytdlp_base_opts() -> Dict[str, Any]:
    opts: Dict[str, Any] = {
        "quiet": True,
        "no_warnings": True,
        "nocheckcertificate": True,
        "geo_bypass": True,
        "retries": 3,
        "socket_timeout": 15,
    }
    if COOKIES_FILE and Path(COOKIES_FILE).exists():
        opts["cookiefile"] = COOKIES_FILE
    return opts


def _clean_search_title(title: str) -> str:
    cleaned = re.sub(r"\[[^\]]*\]|\([^\)]*(?:official|mv|video|lyric|audio|hd|4k|live)[^\)]*\)", " ", title, flags=re.I)
    cleaned = re.sub(r"[|•·「」『』【】]", " ", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned or title


def _fetch_youtube_oembed_title(vid: str) -> Optional[str]:
    try:
        r = httpx.get(
            "https://www.youtube.com/oembed",
            params={"url": f"https://www.youtube.com/watch?v={vid}", "format": "json"},
            timeout=6.0,
        )
        if r.status_code == 200:
            data = r.json()
            title = data.get("title")
            author = data.get("author_name")
            if title:
                return f"{title} {author}" if author and author.lower() not in title.lower() else title
    except Exception:
        pass
    return None


def _search_soundcloud_sync(query: str, limit: int = 8) -> List[Dict[str, Any]]:
    opts = {
        **get_ytdlp_base_opts(),
        "extract_flat": True,
        "skip_download": True,
    }
    is_sc_url = "soundcloud.com/" in query.lower()
    target = query if is_sc_url else f"scsearch{limit}:{query}"
    if is_sc_url:
        opts["extract_flat"] = False

    with yt_dlp.YoutubeDL(opts) as ydl:
        res = ydl.extract_info(target, download=False)
        if not res:
            return []
        entries = res.get("entries") if "entries" in res else [res]
        results = []
        for e in (entries or []):
            if not e:
                continue
            eid = str(e.get("id") or "").strip()
            if not eid:
                continue
            dur = float(e.get("duration") or 0)
            thumbs = e.get("thumbnails") or []
            thumb = e.get("thumbnail") or (thumbs[-1]["url"] if thumbs else "")
            track_url = e.get("webpage_url") or e.get("url") or ""
            if not track_url:
                continue
            safe_id = f"sc_{re.sub(r'[^A-Za-z0-9_-]', '', eid)[:32]}"
            results.append({
                "id": safe_id,
                "title": e.get("title") or "SoundCloud Track",
                "channel": e.get("uploader") or e.get("channel") or "SoundCloud",
                "duration": dur,
                "durationStr": format_duration(dur),
                "thumbnail": thumb,
                "url": track_url,
                "source": "soundcloud",
            })
        return results


def _prepare_soundcloud_sync(
    cache_id: str,
    url: str,
    title_override: Optional[str] = None,
    thumb_override: Optional[str] = None,
    fallback_note: Optional[str] = None,
) -> Dict[str, Any]:
    safe_id = re.sub(r"[^A-Za-z0-9_-]", "", cache_id)[:40]
    meta_path = CACHE_DIR / f"{safe_id}.json"
    cached_audio = _find_cached_audio(safe_id)
    if cached_audio and meta_path.exists():
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
            cached_audio.touch()
            meta_path.touch()
            if fallback_note:
                meta["fallbackNote"] = fallback_note
            return meta
        except Exception:
            pass

    fmt = "bestaudio[ext=m4a]/bestaudio[ext=mp3]/bestaudio[acodec^=mp4a]/bestaudio"
    outtmpl = str(CACHE_DIR / f"{safe_id}.%(ext)s")
    dl_opts = {
        **get_ytdlp_base_opts(),
        "format": fmt,
        "outtmpl": outtmpl,
        "noplaylist": True,
        "overwrites": True,
    }
    with yt_dlp.YoutubeDL(dl_opts) as ydl:
        info = ydl.extract_info(url, download=True)

    cached_audio = _find_cached_audio(safe_id)
    if not cached_audio:
        raise RuntimeError("ดาวน์โหลดเสียงจาก SoundCloud ไม่สำเร็จ")

    dur = float((info or {}).get("duration") or 0)
    title = title_override or (info or {}).get("title") or "SoundCloud Track"
    channel = (info or {}).get("uploader") or "SoundCloud"
    thumb = thumb_override or (info or {}).get("thumbnail") or ""

    meta = {
        "id": safe_id,
        "title": title,
        "channel": channel,
        "duration": dur,
        "durationStr": format_duration(dur),
        "thumbnail": thumb,
        "audioUrl": f"/api/audio/{safe_id}",
        "mode": "buffer",
        "ext": cached_audio.suffix.lstrip("."),
        "source": "soundcloud",
    }
    if fallback_note:
        meta["fallbackNote"] = fallback_note
    meta_path.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
    cleanup_cache()
    return meta


def _search_youtube_sync(query: str, limit: int = 8) -> List[Dict[str, Any]]:
    vid = extract_youtube_id(query)
    opts = {
        **get_ytdlp_base_opts(),
        "extract_flat": True,
        "skip_download": True,
    }
    if vid:
        url = f"https://www.youtube.com/watch?v={vid}"
        opts["extract_flat"] = False
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=False)
            if not info:
                return []
            thumb = info.get("thumbnail") or f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"
            dur = info.get("duration") or 0
            return [{
                "id": info.get("id", vid),
                "title": info.get("title", "YouTube Track"),
                "channel": info.get("uploader") or info.get("channel") or "YouTube",
                "duration": dur,
                "durationStr": format_duration(dur),
                "thumbnail": thumb,
                "url": f"https://www.youtube.com/watch?v={info.get('id', vid)}",
            }]

    with yt_dlp.YoutubeDL(opts) as ydl:
        res = ydl.extract_info(f"ytsearch{limit}:{query}", download=False)
        entries = (res or {}).get("entries") or []
        results = []
        for e in entries:
            if not e:
                continue
            eid = e.get("id")
            if not eid:
                continue
            dur = e.get("duration") or 0
            thumbs = e.get("thumbnails") or []
            thumb = thumbs[-1]["url"] if thumbs else f"https://i.ytimg.com/vi/{eid}/hqdefault.jpg"
            results.append({
                "id": eid,
                "title": e.get("title") or "Untitled",
                "channel": e.get("channel") or e.get("uploader") or "YouTube",
                "duration": dur,
                "durationStr": format_duration(dur),
                "thumbnail": thumb,
                "url": f"https://www.youtube.com/watch?v={eid}",
            })
        return results


def _find_cached_audio(vid: str) -> Optional[Path]:
    for ext in ("m4a", "mp4", "mp3", "webm", "opus", "ogg"):
        p = CACHE_DIR / f"{vid}.{ext}"
        if p.exists() and p.stat().st_size > 1024:
            return p
    return None


def _prepare_youtube_sync(vid: str, title_hint: Optional[str] = None) -> Dict[str, Any]:
    meta_path = CACHE_DIR / f"{vid}.json"
    cached_audio = _find_cached_audio(vid)
    if cached_audio and meta_path.exists():
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
            cached_audio.touch()
            meta_path.touch()
            return meta
        except Exception:
            pass

    url = f"https://www.youtube.com/watch?v={vid}"
    # Prefer iPhone-native M4A/AAC audio so iOS Safari decodes & plays without ffmpeg!
    fmt = "bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio[ext=mp4]/bestaudio"

    # First probe metadata to check duration
    probe_opts = {
        **get_ytdlp_base_opts(),
        "format": fmt,
        "skip_download": True,
    }
    info = None
    last_err = None
    chosen_extra: Dict[str, Any] = {}
    for extra in (
        {},
        {"extractor_args": {"youtube": {"player_client": ["android_vr", "ios", "web"]}}},
        {"extractor_args": {"youtube": {"player_client": ["android", "tv"]}}},
        {"extractor_args": {"youtube": {"player_client": ["mweb", "ios"]}}},
    ):
        try:
            with yt_dlp.YoutubeDL({**probe_opts, **extra}) as ydl:
                info = ydl.extract_info(url, download=False)
                if info:
                    chosen_extra = extra
                    break
        except Exception as exc:
            last_err = exc

    if not info:
        err_text = str(last_err or "")
        # Auto-fallback to SoundCloud when YouTube blocks cloud datacenter IPs!
        if "Sign in" in err_text or "bot" in err_text.lower() or IS_CLOUD:
            search_q = title_hint or _fetch_youtube_oembed_title(vid)
            if search_q:
                cleaned = _clean_search_title(search_q)
                try:
                    sc_matches = _search_soundcloud_sync(cleaned, limit=5)
                    # Prefer full-length tracks (>= 45s) instead of 30s Go+ previews
                    chosen = next((x for x in sc_matches if (x.get("duration") or 0) >= 45), sc_matches[0] if sc_matches else None)
                    if chosen:
                        return _prepare_soundcloud_sync(
                            cache_id=chosen["id"],
                            url=chosen["url"],
                            title_override=title_hint or chosen["title"],
                            thumb_override=f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg",
                            fallback_note="☁️ โหลดเพลงเดียวกันจาก SoundCloud อัตโนมัติ (YouTube บล็อก IP คลาวด์)",
                        )
                except Exception:
                    pass
        if "Sign in" in err_text or "bot" in err_text.lower():
            raise RuntimeError(
                "YouTube ตรวจจับ IP ของคลาวด์ และไม่พบเพลงนี้บน SoundCloud — ลองเปลี่ยนแท็บเป็น SoundCloud หรือตั้งค่า YOUTUBE_COOKIES_FILE ใน Render ครับ"
            )
        raise RuntimeError(f"ไม่สามารถดึงข้อมูลเพลงจาก YouTube ได้: {last_err}")

    dur = float(info.get("duration") or 0)
    title = info.get("title") or "YouTube Track"
    channel = info.get("uploader") or info.get("channel") or "YouTube"
    thumb = info.get("thumbnail") or f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"

    # Long tracks (>15 min) or livestreams -> stream proxy mode
    if dur > LONG_TRACK_SECONDS or info.get("is_live"):
        direct_url = info.get("url")
        http_headers = info.get("http_headers") or {}
        if not direct_url:
            raise RuntimeError("ไม่พบลิงก์สตรีมเสียงสำหรับวิดีโอนี้")
        stream_url_cache[vid] = {
            "url": direct_url,
            "headers": http_headers,
            "ext": info.get("ext") or "m4a",
            "fetchedAt": time.time(),
        }
        return {
            "id": vid,
            "title": title,
            "channel": channel,
            "duration": dur,
            "durationStr": format_duration(dur),
            "thumbnail": thumb,
            "audioUrl": f"/api/youtube/stream/{vid}",
            "mode": "stream",
            "source": "youtube",
        }

    # Normal tracks -> download M4A into local cache for instant iPhone Web Audio decoding & seeking
    outtmpl = str(CACHE_DIR / f"{vid}.%(ext)s")
    dl_opts = {
        **get_ytdlp_base_opts(),
        **chosen_extra,
        "format": fmt,
        "outtmpl": outtmpl,
        "noplaylist": True,
        "overwrites": True,
    }
    with yt_dlp.YoutubeDL(dl_opts) as ydl:
        ydl.download([url])

    cached_audio = _find_cached_audio(vid)
    if not cached_audio:
        raise RuntimeError("ดาวน์โหลดไฟล์เสียงไม่สำเร็จ")

    meta = {
        "id": vid,
        "title": title,
        "channel": channel,
        "duration": dur,
        "durationStr": format_duration(dur),
        "thumbnail": thumb,
        "audioUrl": f"/api/audio/{vid}",
        "mode": "buffer",
        "ext": cached_audio.suffix.lstrip("."),
        "source": "youtube",
    }
    meta_path.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
    cleanup_cache()
    return meta


@app.get("/", response_class=HTMLResponse)
async def serve_console():
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/pc", response_class=HTMLResponse)
async def serve_pc_output():
    return FileResponse(STATIC_DIR / "pc-output.html")


@app.get("/healthz")
async def healthz():
    return {
        "ok": True,
        "cloud": IS_CLOUD,
        "uptime": round(time.time() - SERVER_STARTED_AT, 1),
        "cookiesConfigured": bool(COOKIES_FILE),
    }


@app.get("/api/info")
async def api_info(request: Request):
    lan_ip = get_lan_ip()
    public_url = get_public_base_url(request)
    cached = []
    for meta_file in sorted(CACHE_DIR.glob("*.json"), key=lambda p: p.stat().st_mtime, reverse=True)[:12]:
        try:
            cached.append(json.loads(meta_file.read_text(encoding="utf-8")))
        except Exception:
            pass
    return {
        "lanIp": lan_ip,
        "port": PORT,
        "isCloud": IS_CLOUD,
        "mobileUrl": public_url,
        "pcUrl": f"{public_url}/pc",
        "presence": manager.presence(),
        "outputMode": console_state["outputMode"],
        "recentTracks": cached,
    }


@app.get("/api/qr")
async def api_qr(request: Request):
    url = get_public_base_url(request)
    qr = qrcode.QRCode(version=1, box_size=8, border=2)
    qr.add_data(url)
    qr.make(fit=True)
    img = qr.make_image(fill_color="#0b0d12", back_color="#ffffff")
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return Response(content=buf.getvalue(), media_type="image/png")


@app.get("/api/youtube/search")
async def api_youtube_search(
    q: str = Query(..., min_length=1),
    source: str = Query("auto"),
):
    query = q.strip()
    try:
        if "soundcloud.com/" in query.lower() or source == "soundcloud":
            results = await asyncio.to_thread(_search_soundcloud_sync, query, 8)
            return {"query": query, "source": "soundcloud", "results": results}

        if extract_youtube_id(query):
            try:
                results = await asyncio.to_thread(_search_youtube_sync, query, 1)
                return {"query": query, "source": "youtube", "results": results}
            except Exception:
                # If cloud IP blocks YouTube video info, resolve via oEmbed so auto-fallback can play it!
                vid = extract_youtube_id(query)
                title = await asyncio.to_thread(_fetch_youtube_oembed_title, vid) if vid else None
                if vid and title:
                    return {
                        "query": query,
                        "source": "youtube",
                        "results": [{
                            "id": vid,
                            "title": title,
                            "channel": "YouTube (Auto-Fallback)",
                            "duration": 0,
                            "durationStr": "AUTO",
                            "thumbnail": f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg",
                            "url": f"https://www.youtube.com/watch?v={vid}",
                            "source": "youtube",
                        }],
                    }
                raise

        if source == "auto" and IS_CLOUD and not COOKIES_FILE:
            results = await asyncio.to_thread(_search_soundcloud_sync, query, 8)
            return {"query": query, "source": "soundcloud", "results": results}

        results = await asyncio.to_thread(_search_youtube_sync, query, 8)
        for item in results:
            item["source"] = "youtube"
        return {"query": query, "source": "youtube", "results": results}
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"ค้นหาเพลงไม่สำเร็จ: {exc}")


@app.post("/api/youtube/prepare")
async def api_youtube_prepare(payload: Dict[str, Any]):
    raw = str(payload.get("url") or payload.get("id") or "").strip()
    source = str(payload.get("source") or "").strip().lower()
    title_hint = str(payload.get("title") or "").strip() or None
    thumb_hint = str(payload.get("thumbnail") or "").strip() or None

    if source == "soundcloud" or "soundcloud.com" in raw.lower() or str(payload.get("id") or "").startswith("sc_"):
        sc_id = str(payload.get("id") or f"sc_{uuid.uuid4().hex[:10]}")
        lock = download_locks.setdefault(sc_id, asyncio.Lock())
        async with lock:
            try:
                return await asyncio.to_thread(
                    _prepare_soundcloud_sync, sc_id, raw, title_hint, thumb_hint
                )
            except Exception as exc:
                raise HTTPException(status_code=500, detail=f"ดึงเสียงจาก SoundCloud ไม่สำเร็จ: {exc}")

    vid = extract_youtube_id(raw)
    if not vid:
        raise HTTPException(status_code=400, detail="ลิงก์หรือรหัสเพลงไม่ถูกต้อง")

    lock = download_locks.setdefault(vid, asyncio.Lock())
    async with lock:
        try:
            meta = await asyncio.to_thread(_prepare_youtube_sync, vid, title_hint)
            return meta
        except Exception as exc:
            raise HTTPException(status_code=500, detail=str(exc))


@app.get("/api/audio/{vid}")
async def api_audio_file(vid: str):
    if not re.fullmatch(r"[A-Za-z0-9_-]{4,48}", vid):
        raise HTTPException(status_code=400, detail="Invalid audio ID")
    audio_path = _find_cached_audio(vid)
    if not audio_path:
        raise HTTPException(status_code=404, detail="Audio not cached")
    mime_map = {
        ".m4a": "audio/mp4",
        ".mp4": "audio/mp4",
        ".mp3": "audio/mpeg",
        ".webm": "audio/webm",
        ".opus": "audio/ogg",
        ".ogg": "audio/ogg",
    }
    media_type = mime_map.get(audio_path.suffix.lower(), "audio/mp4")
    return FileResponse(
        path=audio_path,
        media_type=media_type,
        headers={
            "Accept-Ranges": "bytes",
            "Cache-Control": "public, max-age=86400",
        },
    )


@app.get("/api/youtube/stream/{vid}")
async def api_youtube_stream(vid: str, request: Request):
    if not re.fullmatch(r"[A-Za-z0-9_-]{11}", vid):
        raise HTTPException(status_code=400, detail="Invalid video ID")
    cached = stream_url_cache.get(vid)
    if not cached or (time.time() - cached["fetchedAt"] > 3600):
        await asyncio.to_thread(_prepare_youtube_sync, vid)
        cached = stream_url_cache.get(vid)
    if not cached:
        raise HTTPException(status_code=404, detail="Stream unavailable")

    upstream_headers = dict(cached.get("headers") or {})
    if "range" in request.headers:
        upstream_headers["Range"] = request.headers["range"]

    client = httpx.AsyncClient(timeout=30.0, follow_redirects=True)
    req = client.build_request("GET", cached["url"], headers=upstream_headers)
    upstream = await client.send(req, stream=True)

    resp_headers = {
        "Accept-Ranges": "bytes",
        "Content-Type": upstream.headers.get("content-type", "audio/mp4"),
    }
    for h in ("content-length", "content-range"):
        if h in upstream.headers:
            resp_headers[h.title()] = upstream.headers[h]

    async def body_iter():
        try:
            async for chunk in upstream.aiter_bytes(chunk_size=65536):
                yield chunk
        finally:
            await upstream.aclose()
            await client.aclose()

    return StreamingResponse(body_iter(), status_code=upstream.status_code, headers=resp_headers)


@app.post("/api/upload")
async def api_upload(file: UploadFile = File(...)):
    ext = Path(file.filename or "track.mp3").suffix.lower() or ".mp3"
    if ext not in (".mp3", ".m4a", ".wav", ".ogg", ".flac", ".aac", ".mp4", ".webm"):
        raise HTTPException(status_code=400, detail="รองรับเฉพาะไฟล์เสียง MP3, M4A, WAV, OGG, FLAC, AAC")
    fid = uuid.uuid4().hex[:12]
    dest = UPLOAD_DIR / f"{fid}{ext}"
    data = await file.read()
    if len(data) > 120 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="ไฟล์มีขนาดใหญ่เกิน 120MB")
    dest.write_bytes(data)
    clean_title = Path(file.filename or "Local Audio").stem
    return {
        "id": f"local_{fid}",
        "title": clean_title,
        "channel": "Local File",
        "duration": 0,
        "durationStr": "--:--",
        "thumbnail": "",
        "audioUrl": f"/api/local/{fid}{ext}",
        "mode": "buffer" if len(data) < 20 * 1024 * 1024 else "stream",
        "source": "local",
    }


@app.get("/api/local/{filename}")
async def api_local_file(filename: str):
    safe = Path(filename).name
    p = UPLOAD_DIR / safe
    if not p.exists():
        raise HTTPException(status_code=404, detail="File not found")
    mime, _ = mimetypes.guess_type(str(p))
    return FileResponse(p, media_type=mime or "audio/mpeg", headers={"Accept-Ranges": "bytes"})


def _get_current_position(ch_state: Dict[str, Any]) -> float:
    tr = ch_state["transport"]
    pos = float(tr.get("position", 0.0))
    if tr.get("playing"):
        elapsed = max(0.0, time.time() - float(tr.get("updatedAt", time.time())))
        pos += elapsed * float(ch_state.get("rate", 1.0))
        dur = float((ch_state.get("track") or {}).get("duration") or 0)
        if dur > 0:
            if ch_state.get("loop"):
                pos = pos % dur
            else:
                pos = min(pos, dur)
    return pos


def _snapshot_state() -> Dict[str, Any]:
    snap = json.loads(json.dumps(console_state))
    now = time.time()
    for cid, ch in snap["channels"].items():
        ch["transport"]["position"] = _get_current_position(console_state["channels"][cid])
        ch["transport"]["updatedAt"] = now
    return snap


@app.websocket("/ws")
async def ws_endpoint(ws: WebSocket):
    await manager.connect(ws)
    try:
        while True:
            raw = await ws.receive_text()
            msg = json.loads(raw)
            mtype = msg.get("type")

            if mtype == "ping":
                await ws.send_text(json.dumps({"type": "pong", "t": time.time()}))
                continue

            if mtype == "hello":
                role = msg.get("role", "mobile")
                manager.set_role(ws, role)
                await ws.send_text(json.dumps({
                    "type": "state_sync",
                    "state": _snapshot_state(),
                    "presence": manager.presence(),
                    "serverTime": time.time(),
                }))
                await manager.broadcast({"type": "presence", "presence": manager.presence()}, exclude=ws)

            elif mtype == "param":
                target = msg.get("target")
                key = msg.get("key")
                val = msg.get("value")
                if target == "master" and key in console_state["master"]:
                    console_state["master"][key] = val
                    await manager.broadcast(msg, exclude=ws)
                elif target in console_state["channels"] and key in console_state["channels"][target]:
                    ch = console_state["channels"][target]
                    if key == "rate" and ch["transport"]["playing"]:
                        ch["transport"]["position"] = _get_current_position(ch)
                        ch["transport"]["updatedAt"] = time.time()
                    ch[key] = val
                    await manager.broadcast(msg, exclude=ws)

            elif mtype == "batch_params":
                target = msg.get("target")
                updates = msg.get("updates") or {}
                if target == "master":
                    for k, v in updates.items():
                        if k in console_state["master"]:
                            console_state["master"][k] = v
                    await manager.broadcast(msg, exclude=ws)
                elif target in console_state["channels"]:
                    for k, v in updates.items():
                        if k in console_state["channels"][target]:
                            console_state["channels"][target][k] = v
                    await manager.broadcast(msg, exclude=ws)

            elif mtype == "load_track":
                cid = msg.get("channel")
                track = msg.get("track")
                autoplay = bool(msg.get("autoplay", False))
                if cid in console_state["channels"]:
                    ch = console_state["channels"][cid]
                    ch["track"] = track
                    ch["transport"] = {
                        "playing": autoplay,
                        "position": 0.0,
                        "updatedAt": time.time(),
                    }
                    await manager.broadcast({
                        "type": "load_track",
                        "channel": cid,
                        "track": track,
                        "autoplay": autoplay,
                        "serverTime": time.time(),
                    }, exclude=ws)

            elif mtype == "transport":
                cid = msg.get("channel")
                action = msg.get("action")
                if cid in console_state["channels"]:
                    ch = console_state["channels"][cid]
                    now = time.time()
                    if action == "play":
                        pos = msg.get("position")
                        ch["transport"]["position"] = float(pos) if pos is not None else _get_current_position(ch)
                        ch["transport"]["playing"] = True
                        ch["transport"]["updatedAt"] = now
                    elif action == "pause":
                        pos = msg.get("position")
                        ch["transport"]["position"] = float(pos) if pos is not None else _get_current_position(ch)
                        ch["transport"]["playing"] = False
                        ch["transport"]["updatedAt"] = now
                    elif action == "stop":
                        ch["transport"]["position"] = 0.0
                        ch["transport"]["playing"] = False
                        ch["transport"]["updatedAt"] = now
                    elif action == "seek":
                        ch["transport"]["position"] = max(0.0, float(msg.get("position", 0.0)))
                        ch["transport"]["updatedAt"] = now

                    await manager.broadcast({
                        "type": "transport",
                        "channel": cid,
                        "action": action,
                        "transport": ch["transport"],
                        "serverTime": now,
                    }, exclude=ws)

            elif mtype == "output_mode":
                mode = msg.get("mode")
                if mode in ("iphone", "pc"):
                    console_state["outputMode"] = mode
                    await manager.broadcast({
                        "type": "output_mode",
                        "mode": mode,
                        "state": _snapshot_state(),
                        "serverTime": time.time(),
                    })

            elif mtype == "queue_update":
                q = msg.get("queue")
                if isinstance(q, list):
                    console_state["queue"] = q[:50]
                    await manager.broadcast({"type": "queue_update", "queue": console_state["queue"]}, exclude=ws)

            elif mtype == "sfx":
                await manager.broadcast(msg, exclude=ws)

            elif mtype == "reset_mixer":
                # Keep loaded tracks & outputMode, reset all faders/EQ/DSP to defaults
                fresh = make_initial_state()
                fresh["outputMode"] = console_state["outputMode"]
                fresh["queue"] = console_state["queue"]
                for cid in ("ch1", "ch2", "ch3", "ch4"):
                    fresh["channels"][cid]["track"] = console_state["channels"][cid]["track"]
                    fresh["channels"][cid]["transport"] = console_state["channels"][cid]["transport"]
                console_state.clear()
                console_state.update(fresh)
                await manager.broadcast({
                    "type": "state_sync",
                    "state": _snapshot_state(),
                    "presence": manager.presence(),
                    "serverTime": time.time(),
                })

            elif mtype == "meters":
                # PC audio host streams live meters & playhead positions to mobile controllers
                if console_state["outputMode"] == "pc":
                    await manager.broadcast(msg, exclude=ws, only_role="mobile")

    except WebSocketDisconnect:
        manager.disconnect(ws)
        await manager.broadcast({"type": "presence", "presence": manager.presence()})
    except Exception:
        manager.disconnect(ws)
        await manager.broadcast({"type": "presence", "presence": manager.presence()})


if __name__ == "__main__":
    lan_ip = get_lan_ip()
    print("=" * 62)
    print("  PRO-MIX BT | Digital Mixing Console Server")
    print("=" * 62)
    print(f"  Mode                : {'CLOUD' if IS_CLOUD else 'LOCAL WI-FI'}")
    print(f"  iPhone / Mobile URL : http://{lan_ip}:{PORT}")
    print(f"  PC Audio Output URL : http://localhost:{PORT}/pc")
    print("=" * 62)
    uvicorn.run(
        app,
        host="0.0.0.0",
        port=PORT,
        proxy_headers=True,
        forwarded_allow_ips="*",
        log_level="info",
    )
