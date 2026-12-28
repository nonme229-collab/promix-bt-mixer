# ☁️ คู่มือเอา PRO-MIX BT ขึ้นคลาวด์ (เปิดผ่าน Safari บน iPhone ไม่ต้องใช้คอม!)

เมื่อนำโปรเจกต์นี้ขึ้นคลาวด์ คุณจะได้ลิงก์ **`https://ชื่อเว็บของคุณ.onrender.com`** (หรือ Railway) ที่สามารถเปิดผ่าน **Safari บน iPhone** ได้จากทุกที่ทั่วโลก โดย **ไม่ต้องเปิดคอมพิวเตอร์ทิ้งไว้เลย** และยังคงใช้งานฟีเจอร์ทั้งหมดได้ 100%:
- ค้นหาและเปิดเพลงจาก YouTube มิกซ์พร้อมกัน 4 แชนเนล
- ปรับ 7-Band Graphic EQ, Bass Boost, Compressor/Limiter, Reverb, Crossfader ออกลำโพงบลูทูธ
- ได้ **HTTPS อัตโนมัติ** ทำให้ใช้ปุ่ม **🎙 ไมโครโฟน iPhone (CH 4)** และเพิ่มเป็นแอปเต็มจอบนหน้าจอโฮมได้ด้วย!

---

## 🚀 วิธีที่ 1: Deploy ฟรีบน Render.com (แนะนำ — ง่ายที่สุด 3 นาที)

### ขั้นตอนที่ 1: อัปโหลดไฟล์ขึ้น GitHub (ไม่ต้องใช้คำสั่ง Git)
1. เข้าเว็บ [https://github.com/new](https://github.com/new) (สมัคร/ล็อกอิน GitHub ฟรี)
2. ตั้งชื่อ Repository เช่น `promix-bt-mixer` → กด **Create repository**
3. กดลิงก์ **"uploading an existing file"** บนหน้าเว็บ GitHub
4. แตกไฟล์ **`promix-bt-cloud.zip`** (หรือลากไฟล์ทั้งหมดจากโฟลเดอร์ `cloud-release/` ที่ผมจัดเตรียมไว้ให้แล้ว) ลากวางลงใน GitHub → กด **Commit changes**

### ขั้นตอนที่ 2: กด Deploy บน Render (ฟรี)
1. เข้าเว็บ [https://render.com](https://render.com) → ล็อกอินด้วยบัญชี GitHub
2. กดปุ่ม **New +** มุมขวาบน → เลือก **Blueprint** (หรือ **Web Service**)
3. เลือก Repository `promix-bt-mixer` ที่เพิ่งสร้าง
   - ถ้าเลือก **Blueprint**: Render จะอ่านไฟล์ `render.yaml` ให้อัตโนมัติ (ตั้ง Region: Singapore ใกล้ไทยที่สุด, แผน Free, Docker พร้อม FFmpeg) → กด **Apply** ได้เลย!
   - ถ้าเลือก **Web Service**: เลือก Runtime เป็น **Docker**, Region เป็น **Singapore**, Plan เป็น **Free** → กด **Create Web Service**
4. รอประมาณ 2–3 นาทีจนขึ้นสถานะ **Live** สีเขียว → จะได้ลิงก์ **`https://promix-bt-mixer.onrender.com`**

### ขั้นตอนที่ 3: เปิดใช้งานบน iPhone
1. เชื่อมลำโพงบลูทูธกับ iPhone
2. เปิด Safari บน iPhone แล้วเข้าลิงก์ `https://...onrender.com`
3. กดปุ่ม **แชร์ (Share) → เพิ่มไปยังหน้าจอโฮม (Add to Home Screen)** เพื่อใช้งานแบบเต็มจอ!
4. แตะ **"🔊 เปิดเสียงเลย"** → กดแท็บ **`▶️ YOUTUBE`** ค้นหาเพลงและเริ่มมิกซ์ได้ทันที!

---

## ⚡ วิธีที่ 2: Deploy บน Railway.app (เร็วมาก ไม่หลับตอนไม่ได้ใช้งาน)
1. เข้า [https://railway.app](https://railway.app) → ล็อกอินด้วย GitHub
2. กด **New Project → Deploy from GitHub Repo** → เลือก `promix-bt-mixer`
3. Railway จะอ่าน `railway.json` + `Dockerfile` และ build อัตโนมัติ
4. ไปที่แท็บ **Settings → Networking → Generate Domain** เพื่อรับลิงก์ `https://...up.railway.app`

---

## 💡 เคล็ดลับเพิ่มเติมสำหรับคลาวด์

1. **Render Free Tier พักเครื่องเมื่อไม่ได้ใช้ 15 นาที**:
   - เมื่อเปิดลิงก์ครั้งแรกหลังไม่ได้ใช้นาน อาจรอตื่น ~20–40 วินาที จากนั้นใช้งานลื่นปกติตลอดเวลาที่เปิดหน้ามิกเซอร์ (โค้ดมีระบบ Keep-Alive ให้อัตโนมัติ)
2. **หากคลาวด์บางเครื่องเจอ YouTube แจ้ง "ตรวจจับ IP ของคลาวด์"**:
   - สามารถส่งออกไฟล์ `cookies.txt` จากเบราว์เซอร์ (เช่นส่วนขยาย *Get cookies.txt LOCALLY* ขณะล็อกอิน YouTube)
   - แปลงเป็น Base64 แล้วนำไปใส่ในหน้า **Environment Variables** ของ Render/Railway ชื่อตัวแปร **`YOUTUBE_COOKIES_B64`** → กด Save & Restart ระบบจะใช้ cookies อัตโนมัติทันที
