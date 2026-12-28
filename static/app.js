/**
 * PRO-MIX BT — Digital Mixing Console Controller (iPhone & Mobile Web)
 */

const CH_IDS = ['ch1', 'ch2', 'ch3', 'ch4'];
const CH_SHORT = { ch1: 'CH 1', ch2: 'CH 2', ch3: 'CH 3', ch4: 'CH 4' };
const CH_COLORS = { ch1: '#06b6d4', ch2: '#f59e0b', ch3: '#a855f7', ch4: '#10b981' };
const EQ_LABELS = ['60', '150', '400', '1K', '2.4K', '6K', '15K'];

const engine = new ProMixAudioEngine();
let state = null;
let ws = null;
let presence = { mobile: 1, pcOutput: 0, total: 1 };
let selectedCh = 'ch1';
let audioUnlocked = false;
let remoteMeters = { masterL: 0, masterR: 0, gr: 0, ch: { ch1: 0, ch2: 0, ch3: 0, ch4: 0 }, positions: {} };
let autoFadeRAF = null;
let seekDragging = false;
let toastTimer = null;
let searchSource = 'auto';

function setSearchSource(src) {
  searchSource = src;
  document.querySelectorAll('#sourceTabs .pill-tab').forEach((el) => {
    el.classList.toggle('active', el.dataset.src === src);
  });
}

// ==================== UTILITIES ====================
function fmtTime(sec) {
  if (!sec || !Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function showToast(msg, ms = 2600) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

function wsSend(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
  }
}

async function unlockAudio() {
  try {
    const ok = await engine.unlock();
    audioUnlocked = true;
    CH_IDS.forEach((cid) => {
      if (engine.channels[cid]) {
        engine.channels[cid].onEnded = (id) => {
          if (state && state.channels[id]) {
            state.channels[id].transport.playing = false;
            state.channels[id].transport.position = 0;
            wsSend({ type: 'transport', channel: id, action: 'stop', position: 0 });
            renderAllUI();
          }
        };
      }
    });
    document.getElementById('unlockBanner').classList.add('hidden');
    if (state) {
      engine.setOutputEnabled(state.outputMode === 'iphone');
      engine.applyState(state);
      if (state.outputMode === 'iphone') {
        await syncAllDecksFromState(state);
      }
    }
    if (ok) showToast('🔊 ระบบเสียงพร้อมใช้งานกับลำโพงบลูทูธแล้ว!');
  } catch (e) {
    console.error('Unlock failed:', e);
  }
}

// Auto-unlock on first user gesture anywhere if iPhone mode is active
['pointerdown', 'touchstart', 'click'].forEach((evt) => {
  window.addEventListener(evt, () => {
    if (!audioUnlocked && (!state || state.outputMode === 'iphone')) {
      unlockAudio();
    }
  }, { passive: true, once: true });
});

// ==================== WEBSOCKET SYNC ====================
function connectWS() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws`);

  ws.onopen = () => {
    document.getElementById('wsDot').classList.add('online');
    wsSend({ type: 'hello', role: 'mobile' });
  };

  ws.onclose = () => {
    document.getElementById('wsDot').classList.remove('online');
    setTimeout(connectWS, 1500);
  };

  ws.onerror = () => {
    try { ws.close(); } catch (_) {}
  };

  ws.onmessage = async (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch (_) { return; }

    if (msg.type === 'state_sync') {
      state = msg.state;
      presence = msg.presence || presence;
      buildStaticControlsOnce();
      renderAllUI();
      if (engine.initialized) {
        engine.setOutputEnabled(state.outputMode === 'iphone');
        engine.applyState(state);
        if (state.outputMode === 'iphone') {
          await syncAllDecksFromState(state);
        }
      }
    } else if (msg.type === 'presence') {
      presence = msg.presence || presence;
      updatePresenceUI();
    } else if (msg.type === 'param' && state) {
      if (msg.target === 'master') {
        state.master[msg.key] = msg.value;
        engine.applyMaster(state.master);
      } else if (state.channels[msg.target]) {
        state.channels[msg.target][msg.key] = msg.value;
        engine.applyChannelDSP(msg.target, state.channels[msg.target]);
        engine.applyAllChannelGains(state);
      }
      renderAllUI();
    } else if (msg.type === 'batch_params' && state) {
      if (msg.target === 'master') {
        Object.assign(state.master, msg.updates);
        engine.applyMaster(state.master);
      } else if (state.channels[msg.target]) {
        Object.assign(state.channels[msg.target], msg.updates);
        engine.applyChannelDSP(msg.target, state.channels[msg.target]);
        engine.applyAllChannelGains(state);
      }
      renderAllUI();
    } else if (msg.type === 'load_track' && state) {
      const ch = state.channels[msg.channel];
      if (ch) {
        ch.track = msg.track;
        ch.transport = { playing: !!msg.autoplay, position: 0, updatedAt: Date.now() / 1000 };
        renderAllUI();
        if (state.outputMode === 'iphone' && engine.initialized) {
          await engine.channels[msg.channel].loadTrack(msg.track, { autoplay: !!msg.autoplay, startAt: 0 });
        }
      }
    } else if (msg.type === 'transport' && state) {
      const ch = state.channels[msg.channel];
      if (ch) {
        ch.transport = msg.transport;
        renderAllUI();
        if (state.outputMode === 'iphone' && engine.initialized) {
          applyTransportToDeck(msg.channel, msg.action, msg.transport);
        }
      }
    } else if (msg.type === 'output_mode' && state) {
      state = msg.state;
      const isIphone = state.outputMode === 'iphone';
      if (engine.initialized) {
        engine.setOutputEnabled(isIphone);
        if (isIphone) {
          await syncAllDecksFromState(state);
        } else {
          // Stop local decoding/playback when PC owns output
          CH_IDS.forEach((cid) => engine.channels[cid].pause());
        }
      }
      renderAllUI();
    } else if (msg.type === 'sfx') {
      if (state && state.outputMode === 'iphone' && engine.initialized) {
        engine.triggerSFX(msg.name);
      }
    } else if (msg.type === 'meters') {
      remoteMeters = msg;
    }
  };
}

async function syncAllDecksFromState(st) {
  if (!engine.initialized) return;
  for (const cid of CH_IDS) {
    const ch = st.channels[cid];
    const deck = engine.channels[cid];
    if (!ch.track) {
      deck.stop(true);
      continue;
    }
    const pos = ch.transport?.position || 0;
    const sameTrack = deck.track && deck.track.audioUrl === ch.track.audioUrl && (deck.audioBuffer || deck.audioEl);
    if (!sameTrack) {
      try {
        await deck.loadTrack(ch.track, { autoplay: !!ch.transport?.playing, startAt: pos });
      } catch (e) {
        console.warn('Sync load failed:', cid, e);
      }
    } else {
      if (ch.transport?.playing) {
        deck.play(pos);
      } else {
        deck.pause();
        deck.seek(pos);
      }
    }
  }
}

function applyTransportToDeck(cid, action, tr) {
  const deck = engine.channels[cid];
  if (!deck) return;
  if (action === 'play') deck.play(tr.position);
  else if (action === 'pause') deck.pause();
  else if (action === 'stop') deck.stop(true);
  else if (action === 'seek') deck.seek(tr.position);
}

// ==================== BUILD CONSOLE CONTROLS ====================
let controlsBuilt = false;

function makeLedSegments(count = 14) {
  let html = '';
  for (let i = 0; i < count; i++) {
    const cls = i >= count - 2 ? 'r' : i >= count - 5 ? 'y' : 'g';
    html += `<div class="led-seg ${cls}"></div>`;
  }
  return html;
}

function buildStaticControlsOnce() {
  if (controlsBuilt) return;
  controlsBuilt = true;

  // 1. Build 4 channel strips + Master strip
  const grid = document.getElementById('stripsGrid');
  let html = '';
  CH_IDS.forEach((cid) => {
    const color = CH_COLORS[cid];
    html += `
      <div class="strip" data-strip="${cid}">
        <div class="strip-accent" style="background:${color}"></div>
        <div class="strip-head">
          <span class="strip-id">${CH_SHORT[cid]}</span>
          <button class="xf-chip" id="xf-${cid}" onclick="cycleXfAssign('${cid}')">T</button>
        </div>
        <div class="track-slot" onclick="openTrackPicker('${cid}')">
          <div class="track-slot-title empty" id="title-${cid}">+ เพลง YT</div>
          <div class="track-slot-time">
            <span id="time-${cid}">--:--</span>
            <span id="dur-${cid}"></span>
          </div>
        </div>
        <div class="strip-transport">
          <button class="hw-btn play" id="play-${cid}" onclick="togglePlay('${cid}')">▶</button>
          <button class="hw-btn dsp-btn" onclick="openChannelDsp('${cid}')">EQ</button>
        </div>
        <div class="strip-transport">
          <button class="hw-btn mute" id="mute-${cid}" onclick="toggleChBool('${cid}','mute')">M</button>
          <button class="hw-btn solo" id="solo-${cid}" onclick="toggleChBool('${cid}','solo')">S</button>
        </div>
        <div class="fader-stage">
          <div class="fader-track-wrap" id="fader-${cid}">
            <div class="fader-slot"><div class="fader-fill" id="ffill-${cid}" style="background:${color}"></div></div>
            <div class="fader-unity-mark"></div>
            <div class="fader-cap" id="fcap-${cid}"></div>
          </div>
          <div class="led-meter" id="led-${cid}">${makeLedSegments(14)}</div>
        </div>
        <div class="fader-db" id="fdb-${cid}">0.0 dB</div>
      </div>
    `;
  });

  // Master Strip
  html += `
    <div class="strip master-strip">
      <div class="strip-accent" style="background:#ef4444"></div>
      <div class="strip-head">
        <span class="strip-id" style="color:#fca5a5">MASTER</span>
      </div>
      <div class="track-slot" onclick="switchTab('eq')" style="border-color:rgba(239,68,68,0.28)">
        <div class="track-slot-title" style="text-align:center;color:#fca5a5" id="masterOutLabel">BT OUT</div>
        <div class="track-slot-time" style="justify-content:center"><span id="masterSubStatus">7-EQ</span></div>
      </div>
      <div class="strip-transport">
        <button class="hw-btn dim" id="btnMasterDim" onclick="toggleMasterBool('dim')">DIM</button>
        <button class="hw-btn mono" id="btnMasterMonoSmall" onclick="toggleMasterBool('mono')">MONO</button>
      </div>
      <div class="strip-transport" style="grid-template-columns:1fr">
        <button class="hw-btn mute" id="btnMasterMute" onclick="toggleMasterBool('mute')">MASTER MUTE</button>
      </div>
      <div class="fader-stage">
        <div class="fader-track-wrap" id="fader-master">
          <div class="fader-slot"><div class="fader-fill" id="ffill-master" style="background:#ef4444"></div></div>
          <div class="fader-unity-mark"></div>
          <div class="fader-cap" id="fcap-master"></div>
        </div>
        <div class="led-meter dual">
          <div class="led-col" id="led-masterL">${makeLedSegments(14)}</div>
          <div class="led-col" id="led-masterR">${makeLedSegments(14)}</div>
        </div>
      </div>
      <div class="fader-db" id="fdb-master">0.0 dB</div>
    </div>
  `;
  grid.innerHTML = html;

  // Bind multi-touch vertical faders
  CH_IDS.forEach((cid) => {
    bindVerticalFader(
      document.getElementById(`fader-${cid}`),
      0, 1.25, 0.80,
      (val) => setParam(cid, 'fader', val)
    );
  });
  bindVerticalFader(
    document.getElementById('fader-master'),
    0, 1.25, 0.85,
    (val) => setParam('master', 'fader', val)
  );

  // Bind Crossfader
  bindCrossfader(document.getElementById('crossfaderWrap'));

  // 2. Build CH DSP selector tabs
  const chTabs = document.getElementById('chDspTabs');
  chTabs.innerHTML = CH_IDS.map((cid) => `
    <button class="pill-tab ${cid === selectedCh ? 'active' : ''}" data-ch="${cid}" onclick="selectDspChannel('${cid}')">
      <span style="color:${CH_COLORS[cid]}">●</span> ${CH_SHORT[cid]}
    </button>
  `).join('');

  // 3. Build EQ Presets & 7-Band Graphic EQ faders
  const presetGrid = document.getElementById('presetGrid');
  presetGrid.innerHTML = Object.entries(EQ_PRESETS).map(([key, p]) => `
    <button class="preset-btn" data-preset="${key}" onclick="applyEqPreset('${key}')">${p.label}</button>
  `).join('');

  const geqGrid = document.getElementById('geqGrid');
  geqGrid.innerHTML = EQ_FREQS.map((freq, idx) => `
    <div class="geq-col">
      <span class="geq-val" id="geqv-${idx}">0</span>
      <div class="geq-fader-wrap" id="geq-${idx}">
        <div class="geq-rail"></div>
        <div class="geq-zero"></div>
        <div class="geq-thumb" id="geqt-${idx}" style="bottom:50%"></div>
      </div>
      <span class="geq-freq">${EQ_LABELS[idx]}</span>
    </div>
  `).join('');

  EQ_FREQS.forEach((_, idx) => {
    bindVerticalFader(
      document.getElementById(`geq-${idx}`),
      -12, 12, 0,
      (val) => {
        const rounded = Math.round(val * 2) / 2;
        const eq = [...state.master.eq];
        eq[idx] = rounded;
        setBatchParams('master', { eq, eqPreset: 'custom' });
      },
      10
    );
  });

  // 4. Build Reverb Rooms
  const roomGrid = document.getElementById('roomGrid');
  roomGrid.innerHTML = Object.entries(REVERB_ROOMS).map(([key, r]) => `
    <button class="preset-btn" data-room="${key}" onclick="setParam('master','reverbRoom','${key}')">${r.label}</button>
  `).join('');

  // 5. Bind range sliders
  bindRange('slChGain', (v) => setParam(selectedCh, 'gain', Number(v)));
  bindRange('slChHpf', (v) => setParam(selectedCh, 'hpf', Number(v)));
  bindRange('slChHigh', (v) => setParam(selectedCh, 'eqHigh', Number(v)));
  bindRange('slChMid', (v) => setParam(selectedCh, 'eqMid', Number(v)));
  bindRange('slChLow', (v) => setParam(selectedCh, 'eqLow', Number(v)));
  bindRange('slChPan', (v) => setParam(selectedCh, 'pan', Number(v)));
  bindRange('slChRev', (v) => setParam(selectedCh, 'reverbSend', Number(v)));
  bindRange('slChRate', (v) => setParam(selectedCh, 'rate', Number(v)));

  bindRange('slBassSub', (v) => setParam('master', 'bassBoost', Number(v)));
  bindRange('slBassPunch', (v) => setParam('master', 'bassPunch', Number(v)));
  bindRange('slStereoWidth', (v) => setParam('master', 'stereoWidth', Number(v)));

  bindRange('slCompThresh', (v) => setParam('master', 'compThreshold', Number(v)));
  bindRange('slCompRatio', (v) => setParam('master', 'compRatio', Number(v)));
  bindRange('slCompMakeup', (v) => setParam('master', 'compMakeup', Number(v)));
  bindRange('slRevReturn', (v) => setParam('master', 'reverbReturn', Number(v)));

  // Seek slider
  const seekEl = document.getElementById('dspSeek');
  seekEl.addEventListener('pointerdown', () => { seekDragging = true; });
  seekEl.addEventListener('input', () => {
    const ch = state?.channels[selectedCh];
    const dur = getDeckDuration(selectedCh);
    if (ch && dur > 0) {
      const sec = (Number(seekEl.value) / 100) * dur;
      document.getElementById('dspTrackSub').textContent = `${fmtTime(sec)} / ${fmtTime(dur)}`;
    }
  });
  const commitSeek = () => {
    seekDragging = false;
    const dur = getDeckDuration(selectedCh);
    if (dur > 0) {
      const sec = (Number(seekEl.value) / 100) * dur;
      sendTransport(selectedCh, 'seek', sec);
    }
  };
  seekEl.addEventListener('change', commitSeek);
  seekEl.addEventListener('pointerup', commitSeek);

  // Track ended handler
  CH_IDS.forEach((cid) => {
    if (engine.channels[cid]) {
      engine.channels[cid].onEnded = (id) => {
        if (state && state.channels[id]) {
          state.channels[id].transport.playing = false;
          state.channels[id].transport.position = 0;
          wsSend({ type: 'transport', channel: id, action: 'stop', position: 0 });
          renderAllUI();
        }
      };
    }
  });
}

function bindRange(id, onVal) {
  const el = document.getElementById(id);
  let lastSend = 0;
  el.addEventListener('input', () => {
    const now = performance.now();
    if (now - lastSend > 18) {
      lastSend = now;
      onVal(el.value);
    }
  });
  el.addEventListener('change', () => onVal(el.value));
}

function bindVerticalFader(el, min, max, defaultVal, onChange, padPx = 12) {
  let activePointer = null;
  let lastTap = 0;
  let lastEmit = 0;

  const updateFromClientY = (clientY, force = false) => {
    const rect = el.getBoundingClientRect();
    const usable = Math.max(10, rect.height - padPx * 2);
    const y = rect.bottom - padPx - clientY;
    const ratio = Math.max(0, Math.min(1, y / usable));
    const val = min + ratio * (max - min);
    const now = performance.now();
    if (force || now - lastEmit > 16) {
      lastEmit = now;
      onChange(Number(val.toFixed(3)));
    }
  };

  el.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const now = Date.now();
    if (now - lastTap < 280) {
      onChange(defaultVal);
      lastTap = 0;
      return;
    }
    lastTap = now;
    activePointer = e.pointerId;
    el.setPointerCapture(e.pointerId);
    updateFromClientY(e.clientY, true);
  });

  el.addEventListener('pointermove', (e) => {
    if (e.pointerId !== activePointer) return;
    e.preventDefault();
    updateFromClientY(e.clientY, false);
  });

  const end = (e) => {
    if (e.pointerId !== activePointer) return;
    updateFromClientY(e.clientY, true);
    activePointer = null;
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
}

function bindCrossfader(el) {
  let activePointer = null;
  let lastTap = 0;
  let lastEmit = 0;

  const update = (clientX, force = false) => {
    const rect = el.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    let val = ratio * 2 - 1;
    if (Math.abs(val) < 0.04) val = 0; // gentle center detent
    const now = performance.now();
    if (force || now - lastEmit > 16) {
      lastEmit = now;
      setParam('master', 'crossfader', Number(val.toFixed(3)));
    }
  };

  el.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    if (autoFadeRAF) {
      cancelAnimationFrame(autoFadeRAF);
      autoFadeRAF = null;
      document.getElementById('btnAutoFade').classList.remove('running');
    }
    const now = Date.now();
    if (now - lastTap < 280) {
      setParam('master', 'crossfader', 0);
      lastTap = 0;
      return;
    }
    lastTap = now;
    activePointer = e.pointerId;
    el.setPointerCapture(e.pointerId);
    update(e.clientX, true);
  });

  el.addEventListener('pointermove', (e) => {
    if (e.pointerId !== activePointer) return;
    e.preventDefault();
    update(e.clientX, false);
  });

  const end = (e) => {
    if (e.pointerId !== activePointer) return;
    update(e.clientX, true);
    activePointer = null;
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
}

// ==================== STATE ACTIONS ====================
function setParam(target, key, value) {
  if (!state) return;
  if (target === 'master') {
    state.master[key] = value;
    engine.applyMaster(state.master);
  } else if (state.channels[target]) {
    state.channels[target][key] = value;
    engine.applyChannelDSP(target, state.channels[target]);
    engine.applyAllChannelGains(state);
  }
  wsSend({ type: 'param', target, key, value });
  renderAllUI();
}

function setBatchParams(target, updates) {
  if (!state) return;
  if (target === 'master') {
    Object.assign(state.master, updates);
    engine.applyMaster(state.master);
  } else if (state.channels[target]) {
    Object.assign(state.channels[target], updates);
    engine.applyChannelDSP(target, state.channels[target]);
    engine.applyAllChannelGains(state);
  }
  wsSend({ type: 'batch_params', target, updates });
  renderAllUI();
}

function toggleChBool(cid, key) {
  if (!state) return;
  setParam(cid, key, !state.channels[cid][key]);
}

function toggleMasterBool(key) {
  if (!state) return;
  setParam('master', key, !state.master[key]);
}

function cycleXfAssign(cid) {
  if (!state) return;
  const order = ['A', 'THRU', 'B'];
  const cur = state.channels[cid].xfAssign || 'THRU';
  const next = order[(order.indexOf(cur) + 1) % order.length];
  setParam(cid, 'xfAssign', next);
}

function applyEqPreset(key) {
  const p = EQ_PRESETS[key];
  if (!p) return;
  setBatchParams('master', {
    eq: [...p.eq],
    bassBoost: p.bassBoost,
    bassPunch: p.bassPunch,
    eqPreset: key,
  });
  showToast(`📊 ตั้งค่า EQ: ${p.label}`);
}

function resetSelectedChannelDSP() {
  setBatchParams(selectedCh, {
    gain: 0, hpf: 20, eqLow: 0, eqMid: 0, eqHigh: 0, pan: 0, reverbSend: 0, rate: 1.0,
  });
  showToast(`รีเซ็ตเสียง ${CH_SHORT[selectedCh]} แล้ว`);
}

function resetMixer() {
  if (!confirm('รีเซ็ตสไลเดอร์ EQ และเอฟเฟกต์ทั้งหมดเป็นค่าเริ่มต้น?')) return;
  wsSend({ type: 'reset_mixer' });
  showToast('↺ รีเซ็ตมิกเซอร์เรียบร้อย');
}

function triggerAutoFade() {
  if (!state) return;
  const btn = document.getElementById('btnAutoFade');
  if (autoFadeRAF) {
    cancelAnimationFrame(autoFadeRAF);
    autoFadeRAF = null;
    btn.classList.remove('running');
    return;
  }
  const startVal = state.master.crossfader;
  const targetVal = startVal <= 0 ? 1 : -1;
  const duration = 3500;
  const startTime = performance.now();
  btn.classList.add('running');

  const step = (now) => {
    const t = Math.min(1, (now - startTime) / duration);
    // Smooth S-curve
    const eased = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
    const val = startVal + (targetVal - startVal) * eased;
    setParam('master', 'crossfader', Number(val.toFixed(3)));
    if (t < 1) {
      autoFadeRAF = requestAnimationFrame(step);
    } else {
      autoFadeRAF = null;
      btn.classList.remove('running');
    }
  };
  autoFadeRAF = requestAnimationFrame(step);
}

async function setOutputMode(mode) {
  if (!state) return;
  if (mode === 'iphone') {
    await unlockAudio();
  } else if (presence.pcOutput === 0) {
    showToast(`⚠️ เปิดหน้า ${location.origin}/pc บนคอมก่อนเพื่อให้เสียงออกลำโพงคอม!`, 4200);
  }
  wsSend({ type: 'output_mode', mode });
  showToast(mode === 'iphone' ? '📱 สลับเสียงออกที่ iPhone (Bluetooth)' : '💻 สลับเสียงออกที่คอมพิวเตอร์ (Remote)');
}

function fireSFX(name) {
  if (state?.outputMode === 'iphone') {
    unlockAudio().then(() => engine.triggerSFX(name));
  }
  wsSend({ type: 'sfx', name });
}

// ==================== TRANSPORT ====================
async function sendTransport(cid, action, position = null) {
  if (!state) return;
  const ch = state.channels[cid];
  if (!ch.track) {
    openTrackPicker(cid);
    return;
  }
  if (state.outputMode === 'iphone') {
    await unlockAudio();
    const deck = engine.channels[cid];
    if (!deck.audioBuffer && !deck.audioEl) {
      await deck.loadTrack(ch.track, { autoplay: action === 'play', startAt: position ?? ch.transport.position });
    } else {
      if (action === 'play') deck.play(position);
      else if (action === 'pause') deck.pause();
      else if (action === 'stop') deck.stop(true);
      else if (action === 'seek') deck.seek(position);
    }
    const pos = position !== null ? position : deck.getCurrentTime();
    ch.transport = { playing: action === 'play' || (action === 'seek' && ch.transport.playing), position: pos, updatedAt: Date.now() / 1000 };
    wsSend({ type: 'transport', channel: cid, action, position: pos });
  } else {
    const pos = position !== null ? position : (remoteMeters.positions?.[cid] ?? ch.transport.position);
    ch.transport = { playing: action === 'play' || (action === 'seek' && ch.transport.playing), position: pos, updatedAt: Date.now() / 1000 };
    wsSend({ type: 'transport', channel: cid, action, position: pos });
  }
  renderAllUI();
}

function togglePlay(cid) {
  if (!state) return;
  const ch = state.channels[cid];
  if (!ch.track) {
    openTrackPicker(cid);
    return;
  }
  sendTransport(cid, ch.transport.playing ? 'pause' : 'play');
}

function toggleSelectedPlay() { togglePlay(selectedCh); }
function stopSelected() { sendTransport(selectedCh, 'stop', 0); }
function toggleSelectedLoop() { toggleChBool(selectedCh, 'loop'); }

async function toggleMicCh4() {
  try {
    await unlockAudio();
    const deck = engine.channels.ch4;
    const active = await deck.toggleMic(!deck.micActive);
    const btn = document.getElementById('dspBtnMic');
    btn.classList.toggle('play', active);
    btn.classList.toggle('active', active);
    showToast(active ? '🎙 เปิดไมค์เข้า CH 4 แล้ว' : '🎙 ปิดไมค์ CH 4 แล้ว');
  } catch (e) {
    showToast(e.message || 'เปิดไมค์ไม่ได้บน HTTP', 3800);
  }
}

// ==================== YOUTUBE SEARCH & TRACK LOADING ====================
function switchTab(tab) {
  document.querySelectorAll('.view-panel').forEach((el) => el.classList.remove('active'));
  document.querySelectorAll('.nav-btn').forEach((el) => el.classList.toggle('active', el.dataset.tab === tab));
  const panel = document.getElementById(`view-${tab}`);
  if (panel) panel.classList.add('active');
  if (tab === 'eq') drawEqCurve();
  if (tab === 'youtube') loadRecentCache();
}

function openChannelDsp(cid) {
  selectedCh = cid;
  switchTab('channel');
  renderAllUI();
}

function selectDspChannel(cid) {
  selectedCh = cid;
  renderAllUI();
}

function openTrackPicker(cid) {
  selectedCh = cid;
  document.getElementById('ytTargetHint').textContent = `กำลังเลือกเพลงสำหรับ ${CH_SHORT[cid]}`;
  switchTab('youtube');
  setTimeout(() => document.getElementById('ytSearchInput').focus(), 120);
}

function jumpToYoutubeForChannel() {
  openTrackPicker(selectedCh);
}

function quickSearch(q) {
  document.getElementById('ytSearchInput').value = q;
  doYoutubeSearch();
}

async function doYoutubeSearch(e) {
  if (e) e.preventDefault();
  const q = document.getElementById('ytSearchInput').value.trim();
  if (!q) return;

  const statusBox = document.getElementById('ytStatusBox');
  const listEl = document.getElementById('ytResultsList');
  statusBox.style.display = 'block';
  statusBox.textContent = '🔍 กำลังค้นหาเพลง...';
  listEl.innerHTML = '';

  try {
    const res = await fetch(`/api/youtube/search?q=${encodeURIComponent(q)}&source=${encodeURIComponent(searchSource)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || 'ค้นหาไม่สำเร็จ');
    statusBox.style.display = 'none';
    if (!data.results || data.results.length === 0) {
      statusBox.style.display = 'block';
      statusBox.textContent = 'ไม่พบเพลงที่ค้นหา ลองพิมพ์คำอื่นหรือสลับแหล่งเพลงด้านบน';
      return;
    }
    renderYoutubeCards(listEl, data.results);
  } catch (err) {
    statusBox.style.display = 'block';
    statusBox.textContent = `❌ ${err.message}`;
  }
}

function renderYoutubeCards(container, items) {
  container.innerHTML = items.map((item) => {
    const safeItem = encodeURIComponent(JSON.stringify(item));
    return `
      <div class="yt-item">
        <div class="yt-item-top">
          <img class="yt-thumb" src="${item.thumbnail || '/static/icon.svg'}" loading="lazy" alt="" />
          <div class="yt-meta">
            <div class="yt-title">${escapeHtml(item.title)}</div>
            <div class="yt-sub">${escapeHtml(item.channel || 'YouTube')} · ${item.durationStr || 'LIVE'}</div>
          </div>
        </div>
        <div class="yt-load-row">
          <button class="load-ch-btn c1" onclick="loadYoutubeToChannel('ch1', '${safeItem}', this)">▶ CH 1</button>
          <button class="load-ch-btn c2" onclick="loadYoutubeToChannel('ch2', '${safeItem}', this)">▶ CH 2</button>
          <button class="load-ch-btn c3" onclick="loadYoutubeToChannel('ch3', '${safeItem}', this)">▶ CH 3</button>
          <button class="load-ch-btn c4" onclick="loadYoutubeToChannel('ch4', '${safeItem}', this)">▶ CH 4</button>
        </div>
      </div>
    `;
  }).join('');
}

async function loadYoutubeToChannel(cid, encodedItem, btnEl) {
  const item = JSON.parse(decodeURIComponent(encodedItem));
  if (state?.outputMode === 'iphone') {
    await unlockAudio();
  }
  const origText = btnEl ? btnEl.textContent : '';
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = '⏳...';
  }
  showToast(`⏳ กำลังดึงเสียง "${item.title.slice(0, 28)}..." เข้า ${CH_SHORT[cid]}`, 6000);

  try {
    const res = await fetch('/api/youtube/prepare', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: item.id,
        url: item.url,
        source: item.source || searchSource,
        title: item.title,
        thumbnail: item.thumbnail,
      }),
    });
    const track = await res.json();
    if (!res.ok) throw new Error(track.detail || 'ดึงไฟล์เสียงไม่สำเร็จ');

    if (state) {
      state.channels[cid].track = track;
      state.channels[cid].transport = { playing: true, position: 0, updatedAt: Date.now() / 1000 };
    }
    wsSend({ type: 'load_track', channel: cid, track, autoplay: true });

    if (state?.outputMode === 'iphone') {
      await engine.channels[cid].loadTrack(track, { autoplay: true, startAt: 0 });
    }

    renderAllUI();
    showToast(track.fallbackNote ? track.fallbackNote : `▶ เปิดเพลงใน ${CH_SHORT[cid]} แล้ว!`, 3200);
    switchTab('mixer');
  } catch (err) {
    showToast(`❌ ${err.message}`, 4000);
  } finally {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = origText;
    }
  }
}

async function loadRecentCache() {
  try {
    const res = await fetch('/api/info');
    const info = await res.json();
    const card = document.getElementById('recentCard');
    const list = document.getElementById('recentList');
    if (info.recentTracks && info.recentTracks.length > 0) {
      card.style.display = 'block';
      renderYoutubeCards(list, info.recentTracks);
    } else {
      card.style.display = 'none';
    }
  } catch (_) {}
}

async function handleLocalUpload(ev) {
  const file = ev.target.files?.[0];
  if (!file) return;
  if (state?.outputMode === 'iphone') await unlockAudio();
  showToast(`⏳ กำลังอัปโหลด ${file.name}...`, 5000);
  const fd = new FormData();
  fd.append('file', file);
  try {
    const res = await fetch('/api/upload', { method: 'POST', body: fd });
    const track = await res.json();
    if (!res.ok) throw new Error(track.detail || 'อัปโหลดไม่สำเร็จ');
    state.channels[selectedCh].track = track;
    state.channels[selectedCh].transport = { playing: true, position: 0, updatedAt: Date.now() / 1000 };
    wsSend({ type: 'load_track', channel: selectedCh, track, autoplay: true });
    if (state.outputMode === 'iphone') {
      await engine.channels[selectedCh].loadTrack(track, { autoplay: true, startAt: 0 });
    }
    renderAllUI();
    showToast(`▶ โหลดไฟล์เข้า ${CH_SHORT[selectedCh]} แล้ว!`);
  } catch (err) {
    showToast(`❌ ${err.message}`, 3500);
  } finally {
    ev.target.value = '';
  }
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ==================== QR MODAL ====================
async function openQrModal() {
  document.getElementById('qrModal').classList.add('open');
  document.getElementById('qrImage').src = `/api/qr?t=${Date.now()}`;
  try {
    const res = await fetch('/api/info');
    const info = await res.json();
    document.getElementById('mobileUrlBox').textContent = info.mobileUrl;
    presence = info.presence || presence;
    updatePresenceUI();
  } catch (_) {}
}

function closeQrModal(e) {
  if (e.target.id === 'qrModal') {
    document.getElementById('qrModal').classList.remove('open');
  }
}

function updatePresenceUI() {
  const el = document.getElementById('presenceInfo');
  if (el) {
    el.innerHTML = `📱 มือถือเชื่อมต่อ: <b>${presence.mobile}</b> · 💻 หน้าเสียงคอม (/pc): <b style="color:${presence.pcOutput > 0 ? '#22c55e' : '#f59e0b'}">${presence.pcOutput > 0 ? 'พร้อมใช้งาน' : 'ยังไม่เปิด'}</b>`;
  }
}

// ==================== RENDER ALL UI ====================
function setFaderVisual(capId, fillId, val, min = 0, max = 1.25) {
  const pct = Math.max(0, Math.min(1, (val - min) / (max - min)));
  const cap = document.getElementById(capId);
  const fill = document.getElementById(fillId);
  if (cap) cap.style.bottom = `calc(12px + (100% - 24px) * ${pct})`;
  if (fill) fill.style.height = `${pct * 100}%`;
}

function renderAllUI() {
  if (!state || !controlsBuilt) return;
  const m = state.master;

  // Output mode buttons
  const isIphone = state.outputMode === 'iphone';
  document.getElementById('btnOutIphone').classList.toggle('active', isIphone);
  const pcBtn = document.getElementById('btnOutPc');
  pcBtn.classList.toggle('active', !isIphone);
  pcBtn.classList.toggle('pc-mode', !isIphone);

  const cloudTag = location.protocol === 'https:' ? '☁️ CLOUD · ' : '';
  document.getElementById('oledStatus').textContent = isIphone
    ? `${cloudTag}OUT: IPHONE BLUETOOTH · LIVE WEB AUDIO`
    : `${cloudTag}OUT: PC SPEAKER REMOTE ${presence.pcOutput > 0 ? '· CONNECTED' : '· OPEN /pc ON PC'}`;
  document.getElementById('masterOutLabel').textContent = isIphone ? '📱 iPhone' : '💻 PC OUT';
  document.getElementById('masterDbReadout').textContent = faderToDbLabel(m.fader);
  document.getElementById('eqPresetBadge').textContent = (EQ_PRESETS[m.eqPreset]?.label || 'CUSTOM').toUpperCase();

  // Master strip
  setFaderVisual('fcap-master', 'ffill-master', m.fader);
  document.getElementById('fdb-master').textContent = faderToDbLabel(m.fader);
  document.getElementById('btnMasterDim').classList.toggle('active', !!m.dim);
  document.getElementById('btnMasterMute').classList.toggle('active', !!m.mute);
  document.getElementById('btnMasterMonoSmall').classList.toggle('active', !!m.mono);

  // Crossfader
  const xfPct = ((m.crossfader + 1) / 2) * 100;
  document.getElementById('crossfaderThumb').style.left = `${xfPct}%`;

  // Channel strips
  CH_IDS.forEach((cid) => {
    const ch = state.channels[cid];
    setFaderVisual(`fcap-${cid}`, `ffill-${cid}`, ch.fader);
    document.getElementById(`fdb-${cid}`).textContent = faderToDbLabel(ch.fader);
    document.getElementById(`mute-${cid}`).classList.toggle('active', !!ch.mute);
    document.getElementById(`solo-${cid}`).classList.toggle('active', !!ch.solo);
    const playBtn = document.getElementById(`play-${cid}`);
    playBtn.classList.toggle('active', !!ch.transport?.playing);
    playBtn.textContent = ch.transport?.playing ? '⏸' : '▶';

    const xfEl = document.getElementById(`xf-${cid}`);
    xfEl.textContent = ch.xfAssign === 'THRU' ? 'T' : ch.xfAssign;
    xfEl.className = `xf-chip ${ch.xfAssign === 'A' ? 'is-A' : ch.xfAssign === 'B' ? 'is-B' : ''}`;

    const titleEl = document.getElementById(`title-${cid}`);
    if (ch.track) {
      titleEl.textContent = ch.track.title;
      titleEl.classList.remove('empty');
      document.getElementById(`dur-${cid}`).textContent = ch.track.durationStr || fmtTime(getDeckDuration(cid));
    } else {
      titleEl.textContent = '+ เพลง YT';
      titleEl.classList.add('empty');
      document.getElementById(`time-${cid}`).textContent = '--:--';
      document.getElementById(`dur-${cid}`).textContent = '';
    }
  });

  // Channel DSP View
  document.querySelectorAll('#chDspTabs .pill-tab').forEach((el) => {
    el.classList.toggle('active', el.dataset.ch === selectedCh);
  });
  const sch = state.channels[selectedCh];
  document.getElementById('dspChTitle').textContent = sch.name;
  document.getElementById('dspThumb').src = sch.track?.thumbnail || '/static/icon.svg';
  document.getElementById('dspTrackTitle').textContent = sch.track ? sch.track.title : 'ยังไม่ได้โหลดเพลง — กดเลือกเพลงจาก YouTube';
  document.getElementById('dspBtnPlay').classList.toggle('active', !!sch.transport?.playing);
  document.getElementById('dspBtnPlay').textContent = sch.transport?.playing ? '⏸ พัก' : '▶ เล่น';
  document.getElementById('dspBtnLoop').classList.toggle('active', !!sch.loop);
  document.getElementById('dspBtnMic').style.display = selectedCh === 'ch4' ? 'block' : 'none';

  document.getElementById('slChGain').value = sch.gain;
  document.getElementById('valChGain').textContent = `${sch.gain >= 0 ? '+' : ''}${Number(sch.gain).toFixed(1)} dB`;
  document.getElementById('slChHpf').value = sch.hpf;
  document.getElementById('valChHpf').textContent = `${Math.round(sch.hpf)} Hz`;
  document.getElementById('slChHigh').value = sch.eqHigh;
  document.getElementById('valChHigh').textContent = `${sch.eqHigh >= 0 ? '+' : ''}${Number(sch.eqHigh).toFixed(1)} dB`;
  document.getElementById('slChMid').value = sch.eqMid;
  document.getElementById('valChMid').textContent = `${sch.eqMid >= 0 ? '+' : ''}${Number(sch.eqMid).toFixed(1)} dB`;
  document.getElementById('slChLow').value = sch.eqLow;
  document.getElementById('valChLow').textContent = `${sch.eqLow >= 0 ? '+' : ''}${Number(sch.eqLow).toFixed(1)} dB`;
  document.getElementById('slChPan').value = sch.pan;
  document.getElementById('valChPan').textContent = Math.abs(sch.pan) < 0.04 ? 'C' : (sch.pan < 0 ? `L${Math.round(-sch.pan * 100)}` : `R${Math.round(sch.pan * 100)}`);
  document.getElementById('slChRev').value = sch.reverbSend;
  document.getElementById('valChRev').textContent = `${Math.round(sch.reverbSend * 100)}%`;
  document.getElementById('slChRate').value = sch.rate;
  document.getElementById('valChRate').textContent = `${Number(sch.rate).toFixed(2)}x`;

  // Master EQ View
  document.querySelectorAll('#presetGrid .preset-btn').forEach((el) => {
    el.classList.toggle('active', el.dataset.preset === m.eqPreset);
  });
  m.eq.forEach((val, idx) => {
    const pct = (val + 12) / 24;
    const t = document.getElementById(`geqt-${idx}`);
    const v = document.getElementById(`geqv-${idx}`);
    if (t) t.style.bottom = `calc(10px + (100% - 20px) * ${pct})`;
    if (v) v.textContent = (val > 0 ? '+' : '') + val.toFixed(val % 1 === 0 ? 0 : 1);
  });
  drawEqCurve();

  document.getElementById('btnMasterMono').classList.toggle('on', !!m.mono);
  document.getElementById('slBassSub').value = m.bassBoost;
  document.getElementById('valBassSub').textContent = `+${Number(m.bassBoost).toFixed(1)} dB`;
  document.getElementById('slBassPunch').value = m.bassPunch;
  document.getElementById('valBassPunch').textContent = `+${Number(m.bassPunch).toFixed(1)} dB`;
  document.getElementById('slStereoWidth').value = m.stereoWidth;
  document.getElementById('valStereoWidth').textContent = m.mono ? 'MONO (0%)' : `${Math.round(m.stereoWidth * 100)}%`;

  // FX / Dynamics View
  const compBtn = document.getElementById('btnCompToggle');
  compBtn.classList.toggle('on', !!m.compEnabled);
  compBtn.textContent = m.compEnabled ? 'COMP ON' : 'COMP OFF';

  const limBtn = document.getElementById('btnLimToggle');
  limBtn.classList.toggle('on', !!m.limiterEnabled);
  limBtn.textContent = m.limiterEnabled ? 'LIMITER ON' : 'LIMITER OFF';

  document.getElementById('slCompThresh').value = m.compThreshold;
  document.getElementById('valCompThresh').textContent = `${Math.round(m.compThreshold)} dB`;
  document.getElementById('slCompRatio').value = m.compRatio;
  document.getElementById('valCompRatio').textContent = `${Number(m.compRatio).toFixed(1)} : 1`;
  document.getElementById('slCompMakeup').value = m.compMakeup;
  document.getElementById('valCompMakeup').textContent = `+${Number(m.compMakeup).toFixed(1)} dB`;

  const revBtn = document.getElementById('btnRevToggle');
  revBtn.classList.toggle('on', !!m.reverbEnabled);
  revBtn.textContent = m.reverbEnabled ? 'FX ON' : 'FX OFF';
  document.querySelectorAll('#roomGrid .preset-btn').forEach((el) => {
    el.classList.toggle('active', el.dataset.room === m.reverbRoom);
  });
  document.getElementById('slRevReturn').value = m.reverbReturn;
  document.getElementById('valRevReturn').textContent = `${Math.round(m.reverbReturn * 100)}%`;

  updatePresenceUI();
}

function drawEqCurve() {
  const canvas = document.getElementById('eqCurveCanvas');
  if (!canvas || !state) return;
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 320;
  const h = canvas.clientHeight || 76;
  if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
    canvas.width = w * dpr;
    canvas.height = h * dpr;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  // Zero line
  ctx.strokeStyle = 'rgba(255,255,255,0.12)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, h / 2);
  ctx.lineTo(w, h / 2);
  ctx.stroke();

  const eq = state.master.eq;
  const pts = eq.map((db, i) => ({
    x: (i / (eq.length - 1)) * (w - 24) + 12,
    y: h / 2 - (db / 14) * (h / 2 - 8),
  }));

  // Gradient fill under curve
  ctx.beginPath();
  ctx.moveTo(pts[0].x, h / 2);
  pts.forEach((p, i) => {
    if (i === 0) ctx.lineTo(p.x, p.y);
    else {
      const prev = pts[i - 1];
      const cx = (prev.x + p.x) / 2;
      ctx.bezierCurveTo(cx, prev.y, cx, p.y, p.x, p.y);
    }
  });
  ctx.lineTo(pts[pts.length - 1].x, h / 2);
  ctx.closePath();
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, 'rgba(6, 182, 212, 0.35)');
  grad.addColorStop(1, 'rgba(6, 182, 212, 0.02)');
  ctx.fillStyle = grad;
  ctx.fill();

  // Stroke
  ctx.beginPath();
  pts.forEach((p, i) => {
    if (i === 0) ctx.moveTo(p.x, p.y);
    else {
      const prev = pts[i - 1];
      const cx = (prev.x + p.x) / 2;
      ctx.bezierCurveTo(cx, prev.y, cx, p.y, p.x, p.y);
    }
  });
  ctx.strokeStyle = '#38bdf8';
  ctx.lineWidth = 2.2;
  ctx.stroke();

  // Dots
  pts.forEach((p) => {
    ctx.beginPath();
    ctx.arc(p.x, p.y, 3.2, 0, Math.PI * 2);
    ctx.fillStyle = '#e0f2fe';
    ctx.fill();
  });
}

// ==================== LIVE 60FPS METERS & SPECTRUM LOOP ====================
function getDeckDuration(cid) {
  if (state?.outputMode === 'iphone' && engine.initialized && engine.channels[cid]) {
    const d = engine.channels[cid].getDuration();
    if (d > 0) return d;
  }
  return Number(state?.channels[cid]?.track?.duration || 0);
}

function getDeckPosition(cid) {
  if (state?.outputMode === 'iphone' && engine.initialized && engine.channels[cid]) {
    return engine.channels[cid].getCurrentTime();
  }
  if (remoteMeters.positions && typeof remoteMeters.positions[cid] === 'number') {
    return remoteMeters.positions[cid];
  }
  return Number(state?.channels[cid]?.transport?.position || 0);
}

function paintLedBar(elId, level) {
  const el = document.getElementById(elId);
  if (!el) return;
  const segs = el.children;
  const lit = Math.round(Math.pow(Math.min(1, level * 1.15), 0.65) * segs.length);
  for (let i = 0; i < segs.length; i++) {
    segs[i].classList.toggle('on', i < lit);
  }
}

function drawSpectrum(fftData) {
  const canvas = document.getElementById('spectrumCanvas');
  if (!canvas) return;
  const w = canvas.clientWidth || 200;
  const h = canvas.clientHeight || 36;
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, w, h);

  const bars = 28;
  const gap = 2;
  const bw = Math.max(2, (w - gap * (bars + 1)) / bars);

  for (let i = 0; i < bars; i++) {
    let val = 0;
    if (fftData && fftData.length > i) {
      val = fftData[i] / 255;
    } else if (state?.outputMode === 'pc') {
      // Smooth pseudo-spectrum from master level when viewing remotely
      const base = (remoteMeters.masterL + remoteMeters.masterR) * 0.5;
      const shape = Math.sin((i / bars) * Math.PI) * (0.6 + 0.4 * Math.sin(performance.now() * 0.01 + i));
      val = Math.min(1, base * shape * 1.4);
    }
    const bh = Math.max(2, val * (h - 6));
    const x = gap + i * (bw + gap);
    const y = h - bh - 2;
    ctx.fillStyle = val > 0.8 ? '#ef4444' : val > 0.55 ? '#f59e0b' : '#06b6d4';
    ctx.fillRect(x, y, bw, bh);
  }
}

function animationLoop() {
  if (state && controlsBuilt) {
    const isIphone = state.outputMode === 'iphone';
    const m = isIphone ? engine.getMeters() : remoteMeters;

    paintLedBar('led-masterL', m.masterL || 0);
    paintLedBar('led-masterR', m.masterR || 0);
    CH_IDS.forEach((cid) => paintLedBar(`led-${cid}`, (m.ch && m.ch[cid]) || 0));

    const grPct = Math.min(100, ((m.gr || 0) / 18) * 100);
    const grEl = document.getElementById('grBarFill');
    if (grEl) grEl.style.width = `${grPct}%`;

    drawSpectrum(isIphone ? m.fft : null);

    // Update deck time readouts
    CH_IDS.forEach((cid) => {
      if (state.channels[cid].track) {
        const pos = getDeckPosition(cid);
        const tEl = document.getElementById(`time-${cid}`);
        if (tEl) tEl.textContent = fmtTime(pos);
      }
    });

    // Update selected channel DSP seek bar
    const sch = state.channels[selectedCh];
    if (sch && sch.track && !seekDragging) {
      const pos = getDeckPosition(selectedCh);
      const dur = getDeckDuration(selectedCh);
      document.getElementById('dspTrackSub').textContent = `${fmtTime(pos)} / ${fmtTime(dur)}`;
      if (dur > 0) {
        document.getElementById('dspSeek').value = ((pos / dur) * 100).toFixed(2);
      }
    }
  }
  requestAnimationFrame(animationLoop);
}

// Keep WebSocket alive across Cloud reverse proxies (Render / Railway / Cloudflare)
setInterval(() => {
  wsSend({ type: 'ping' });
}, 25000);

// Resume AudioContext & reconnect WS cleanly when iPhone wakes from lock/background
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    if (!ws || ws.readyState === WebSocket.CLOSED) connectWS();
    if (engine.initialized && engine.ctx && engine.ctx.state === 'suspended') {
      engine.ctx.resume().catch(() => {});
    }
  }
});

// Boot
connectWS();
requestAnimationFrame(animationLoop);
