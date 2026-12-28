/**
 * PRO-MIX BT — Web Audio API Digital Mixing Console Engine
 * Works identically on iPhone Safari (Bluetooth direct) and PC Browser (PC Audio Output).
 * Uses hybrid AudioBuffer (<= 15m tracks) + HTMLMediaElement streaming (> 15m tracks)
 * for 100% reliable simultaneous multi-channel mixing on iOS Safari!
 */

const EQ_FREQS = [60, 150, 400, 1000, 2400, 6000, 15000];

const EQ_PRESETS = {
  flat:    { label: 'Flat',    eq: [0, 0, 0, 0, 0, 0, 0],         bassBoost: 0,   bassPunch: 0 },
  bass:    { label: 'Deep Bass', eq: [6.5, 4.5, 1, -1, 0.5, 2, 2.5], bassBoost: 6.5, bassPunch: 3.5 },
  outdoor: { label: 'Outdoor', eq: [3.5, 2.5, 1.5, 2, 3.5, 4, 3], bassBoost: 3.5, bassPunch: 4.0 },
  vocal:   { label: 'Vocal',   eq: [-2, -1, 1.5, 4, 3.5, 2, 1],   bassBoost: 0,   bassPunch: 0 },
  club:    { label: 'Club EDM', eq: [7, 4, -1.5, 0, 2.5, 4.5, 5], bassBoost: 7.5, bassPunch: 5.0 },
  night:   { label: 'Night',   eq: [2.5, 1.5, 0, -1, -1.5, -2, -3], bassBoost: 2, bassPunch: 0 },
};

const REVERB_ROOMS = {
  room:    { label: 'Room',    duration: 0.9,  decay: 3.2, damp: 4500 },
  club:    { label: 'Club',    duration: 1.7,  decay: 2.5, damp: 3800 },
  hall:    { label: 'Hall',    duration: 2.8,  decay: 2.2, damp: 3200 },
  stadium: { label: 'Stadium', duration: 4.0,  decay: 1.8, damp: 2600 },
};

function dbToGain(db) {
  return Math.pow(10, db / 20);
}

// Smooth audio-taper fader curve (0..1.25 -> 0..+2dB, 0.8 = 0dB unity)
function faderToGain(v) {
  const val = Math.max(0, Math.min(1.25, Number(v) || 0));
  if (val <= 0.001) return 0;
  if (val <= 0.8) {
    // Smooth exponential taper from -inf to 0dB at 0.8
    const norm = val / 0.8;
    return Math.pow(norm, 2.2);
  }
  // 0.8 .. 1.25 -> 0dB .. +6dB boost
  const extra = (val - 0.8) / 0.45;
  return 1 + extra * 0.95;
}

function faderToDbLabel(v) {
  const g = faderToGain(v);
  if (g <= 0.0005) return '-∞';
  const db = 20 * Math.log10(g);
  return (db >= 0 ? '+' : '') + db.toFixed(1) + ' dB';
}

class ChannelDeck {
  constructor(engine, id) {
    this.engine = engine;
    this.id = id;
    const ctx = engine.ctx;

    // Input & DSP nodes
    this.inputNode = ctx.createGain();
    this.trimGain = ctx.createGain();

    this.hpf = ctx.createBiquadFilter();
    this.hpf.type = 'highpass';
    this.hpf.frequency.value = 20;
    this.hpf.Q.value = 0.707;

    this.eqLow = ctx.createBiquadFilter();
    this.eqLow.type = 'lowshelf';
    this.eqLow.frequency.value = 100;

    this.eqMid = ctx.createBiquadFilter();
    this.eqMid.type = 'peaking';
    this.eqMid.frequency.value = 1000;
    this.eqMid.Q.value = 1.0;

    this.eqHigh = ctx.createBiquadFilter();
    this.eqHigh.type = 'highshelf';
    this.eqHigh.frequency.value = 8000;

    this.panner = ctx.createStereoPanner ? ctx.createStereoPanner() : ctx.createGain();
    this.faderGain = ctx.createGain();
    this.reverbSend = ctx.createGain();
    this.reverbSend.gain.value = 0;

    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 256;
    this.analyser.smoothingTimeConstant = 0.72;
    this.timeData = new Float32Array(this.analyser.fftSize);

    // Connect chain
    this.inputNode.connect(this.trimGain);
    this.trimGain.connect(this.hpf);
    this.hpf.connect(this.eqLow);
    this.eqLow.connect(this.eqMid);
    this.eqMid.connect(this.eqHigh);
    this.eqHigh.connect(this.panner);
    this.panner.connect(this.faderGain);
    this.faderGain.connect(this.analyser);
    this.faderGain.connect(engine.mixBus);
    this.faderGain.connect(this.reverbSend);
    this.reverbSend.connect(engine.reverbSendBus);

    // Playback state
    this.track = null;
    this.mode = 'buffer'; // 'buffer' | 'stream'
    this.audioBuffer = null;
    this.bufferSource = null;
    this.audioEl = null;
    this.mediaSource = null;
    this.loading = false;
    this.loadToken = 0;

    this.playing = false;
    this.offset = 0;
    this.startCtxTime = 0;
    this.rate = 1.0;
    this.loop = false;
    this.duration = 0;

    // Live mic stream (optional for CH4)
    this.micStream = null;
    this.micSource = null;
    this.micActive = false;

    this.onEnded = null;
  }

  getCurrentTime() {
    if (this.mode === 'stream' && this.audioEl) {
      return Number.isFinite(this.audioEl.currentTime) ? this.audioEl.currentTime : 0;
    }
    if (!this.playing) return this.offset;
    const elapsed = Math.max(0, (this.engine.ctx.currentTime - this.startCtxTime) * this.rate);
    let pos = this.offset + elapsed;
    if (this.duration > 0) {
      if (this.loop) pos = pos % this.duration;
      else pos = Math.min(pos, this.duration);
    }
    return pos;
  }

  getDuration() {
    if (this.mode === 'buffer' && this.audioBuffer) return this.audioBuffer.duration;
    if (this.mode === 'stream' && this.audioEl && Number.isFinite(this.audioEl.duration)) {
      return this.audioEl.duration;
    }
    return (this.track && this.track.duration) ? Number(this.track.duration) : this.duration;
  }

  _stopBufferSource() {
    if (this.bufferSource) {
      try {
        this.bufferSource.onended = null;
        this.bufferSource.stop();
        this.bufferSource.disconnect();
      } catch (_) {}
      this.bufferSource = null;
    }
  }

  _cleanupStream() {
    if (this.audioEl) {
      try {
        this.audioEl.pause();
        this.audioEl.removeAttribute('src');
        this.audioEl.load();
      } catch (_) {}
    }
  }

  async loadTrack(track, { autoplay = false, startAt = 0 } = {}) {
    const token = ++this.loadToken;
    this.stop(false);
    this.track = track;
    this.audioBuffer = null;
    this.duration = Number(track?.duration || 0);

    if (!track || !track.audioUrl) {
      this.loading = false;
      return;
    }

    this.loading = true;
    this.mode = track.mode === 'stream' ? 'stream' : 'buffer';

    try {
      if (this.mode === 'buffer') {
        const res = await fetch(track.audioUrl);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const arrayBuf = await res.arrayBuffer();
        if (token !== this.loadToken) return;
        const decoded = await this.engine.ctx.decodeAudioData(arrayBuf.slice(0));
        if (token !== this.loadToken) return;
        this.audioBuffer = decoded;
        this.duration = decoded.duration;
        this.offset = Math.max(0, Math.min(startAt || 0, this.duration));
      } else {
        if (!this.audioEl) {
          const el = document.createElement('audio');
          el.crossOrigin = 'anonymous';
          el.preload = 'auto';
          el.setAttribute('playsinline', '');
          el.setAttribute('webkit-playsinline', '');
          el.volume = 1.0; // Always 1.0 — iOS controls volume via Web Audio GainNode!
          el.addEventListener('ended', () => {
            if (!this.loop) {
              this.playing = false;
              this.offset = 0;
              if (this.onEnded) this.onEnded(this.id);
            }
          });
          this.audioEl = el;
          this.mediaSource = this.engine.ctx.createMediaElementSource(el);
          this.mediaSource.connect(this.inputNode);
        }
        this.audioEl.src = track.audioUrl;
        this.audioEl.loop = this.loop;
        this.audioEl.playbackRate = this.rate;
        this.audioEl.currentTime = startAt || 0;
        this.offset = startAt || 0;
      }
      this.loading = false;
      if (autoplay) {
        this.play(this.offset);
      }
    } catch (err) {
      this.loading = false;
      console.error(`[${this.id}] Load failed:`, err);
      throw err;
    }
  }

  play(atPosition = null) {
    if (this.loading || !this.track) return;
    if (atPosition !== null && Number.isFinite(atPosition)) {
      this.offset = Math.max(0, atPosition);
    }

    if (this.mode === 'buffer') {
      if (!this.audioBuffer) return;
      this._stopBufferSource();
      if (this.offset >= this.audioBuffer.duration - 0.05) {
        this.offset = 0;
      }
      const src = this.engine.ctx.createBufferSource();
      src.buffer = this.audioBuffer;
      src.playbackRate.value = this.rate;
      src.loop = this.loop;
      src.connect(this.inputNode);

      const expectedSrc = src;
      src.onended = () => {
        if (this.bufferSource === expectedSrc && this.playing && !this.loop) {
          this.playing = false;
          this.offset = 0;
          this.bufferSource = null;
          if (this.onEnded) this.onEnded(this.id);
        }
      };

      this.bufferSource = src;
      this.startCtxTime = this.engine.ctx.currentTime;
      this.playing = true;
      src.start(0, this.offset);
    } else if (this.audioEl) {
      if (atPosition !== null && Number.isFinite(atPosition)) {
        try { this.audioEl.currentTime = atPosition; } catch (_) {}
      }
      this.audioEl.loop = this.loop;
      this.audioEl.playbackRate = this.rate;
      this.playing = true;
      const p = this.audioEl.play();
      if (p && p.catch) p.catch((e) => console.warn(`[${this.id}] stream play blocked:`, e));
    }
  }

  pause() {
    if (!this.playing) return;
    this.offset = this.getCurrentTime();
    this.playing = false;
    if (this.mode === 'buffer') {
      this._stopBufferSource();
    } else if (this.audioEl) {
      this.audioEl.pause();
    }
  }

  stop(resetOffset = true) {
    this.playing = false;
    if (resetOffset) this.offset = 0;
    this._stopBufferSource();
    if (this.audioEl) {
      this.audioEl.pause();
      if (resetOffset) {
        try { this.audioEl.currentTime = 0; } catch (_) {}
      }
    }
  }

  seek(seconds) {
    const dur = this.getDuration();
    const clamped = Math.max(0, dur > 0 ? Math.min(seconds, dur - 0.05) : seconds);
    const wasPlaying = this.playing;
    this.offset = clamped;
    if (this.mode === 'buffer') {
      if (wasPlaying) this.play(clamped);
    } else if (this.audioEl) {
      try { this.audioEl.currentTime = clamped; } catch (_) {}
    }
  }

  setRate(rate) {
    const clamped = Math.max(0.5, Math.min(1.5, Number(rate) || 1.0));
    if (this.playing && this.mode === 'buffer') {
      this.offset = this.getCurrentTime();
      this.startCtxTime = this.engine.ctx.currentTime;
      if (this.bufferSource) {
        this.bufferSource.playbackRate.setTargetAtTime(clamped, this.engine.ctx.currentTime, 0.015);
      }
    }
    this.rate = clamped;
    if (this.audioEl) this.audioEl.playbackRate = clamped;
  }

  setLoop(loop) {
    this.loop = !!loop;
    if (this.bufferSource) this.bufferSource.loop = this.loop;
    if (this.audioEl) this.audioEl.loop = this.loop;
  }

  async toggleMic(enable) {
    if (enable && !this.micActive) {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('เบราว์เซอร์ไม่รองรับไมโครโฟนผ่าน HTTP (ใช้งานได้เต็มที่บนคอม localhost)');
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
      this.micStream = stream;
      this.micSource = this.engine.ctx.createMediaStreamSource(stream);
      this.micSource.connect(this.inputNode);
      this.micActive = true;
    } else if (!enable && this.micActive) {
      if (this.micSource) {
        try { this.micSource.disconnect(); } catch (_) {}
        this.micSource = null;
      }
      if (this.micStream) {
        this.micStream.getTracks().forEach((t) => t.stop());
        this.micStream = null;
      }
      this.micActive = false;
    }
    return this.micActive;
  }

  getPeakLevel() {
    this.analyser.getFloatTimeDomainData(this.timeData);
    let max = 0;
    for (let i = 0; i < this.timeData.length; i++) {
      const a = Math.abs(this.timeData[i]);
      if (a > max) max = a;
    }
    return Math.min(1, max);
  }
}

class ProMixAudioEngine {
  constructor() {
    this.ctx = null;
    this.initialized = false;
    this.outputEnabled = true; // True when THIS device is the active audio output
    this.channels = {};
    this.state = null;
    this.reverbBuffers = {};
    this.currentRoom = 'club';
  }

  init() {
    if (this.initialized) return;

    // Enable iOS 17+ AudioSession playback mode so Web Audio plays over Bluetooth even on Silent Switch!
    try {
      if ('audioSession' in navigator && navigator.audioSession) {
        navigator.audioSession.type = 'playback';
      }
    } catch (_) {}

    const AC = window.AudioContext || window.webkitAudioContext;
    this.ctx = new AC({ latencyHint: 'interactive' });

    // Mix bus & Reverb return
    this.mixBus = this.ctx.createGain();
    this.reverbSendBus = this.ctx.createGain();
    this.reverbConvolver = this.ctx.createConvolver();
    this.reverbReturnGain = this.ctx.createGain();
    this.reverbReturnGain.gain.value = 0.25;

    this.reverbSendBus.connect(this.reverbConvolver);
    this.reverbConvolver.connect(this.reverbReturnGain);
    this.reverbReturnGain.connect(this.mixBus);

    // Generate procedural stereo reverb impulse responses
    for (const [key, cfg] of Object.entries(REVERB_ROOMS)) {
      this.reverbBuffers[key] = this._createReverbIR(cfg.duration, cfg.decay, cfg.damp);
    }
    this.reverbConvolver.buffer = this.reverbBuffers.club;

    // Master Bass Boost & Sub Enhancer (specifically voiced for Bluetooth speakers)
    this.bassSub = this.ctx.createBiquadFilter();
    this.bassSub.type = 'lowshelf';
    this.bassSub.frequency.value = 55;

    this.bassPunch = this.ctx.createBiquadFilter();
    this.bassPunch.type = 'peaking';
    this.bassPunch.frequency.value = 105;
    this.bassPunch.Q.value = 1.1;

    // 7-Band Master Graphic EQ
    this.eqBands = EQ_FREQS.map((freq, idx) => {
      const f = this.ctx.createBiquadFilter();
      f.type = idx === 0 ? 'lowshelf' : idx === EQ_FREQS.length - 1 ? 'highshelf' : 'peaking';
      f.frequency.value = freq;
      f.Q.value = idx === 0 || idx === EQ_FREQS.length - 1 ? 0.8 : 1.25;
      f.gain.value = 0;
      return f;
    });

    // Mid-Side Stereo Width / Mono Matrix
    this.msSplitter = this.ctx.createChannelSplitter(2);
    this.msMerger = this.ctx.createChannelMerger(2);
    this.midL = this.ctx.createGain(); this.midL.gain.value = 0.5;
    this.midR = this.ctx.createGain(); this.midR.gain.value = 0.5;
    this.sideL = this.ctx.createGain(); this.sideL.gain.value = 0.5;
    this.sideR = this.ctx.createGain(); this.sideR.gain.value = -0.5;
    this.midSum = this.ctx.createGain();
    this.sideSum = this.ctx.createGain();
    this.sideWidth = this.ctx.createGain(); this.sideWidth.gain.value = 1.0;
    this.sideInv = this.ctx.createGain(); this.sideInv.gain.value = -1.0;

    this.msSplitter.connect(this.midL, 0);
    this.msSplitter.connect(this.midR, 1);
    this.midL.connect(this.midSum);
    this.midR.connect(this.midSum);

    this.msSplitter.connect(this.sideL, 0);
    this.msSplitter.connect(this.sideR, 1);
    this.sideL.connect(this.sideSum);
    this.sideR.connect(this.sideSum);
    this.sideSum.connect(this.sideWidth);
    this.sideWidth.connect(this.sideInv);

    this.midSum.connect(this.msMerger, 0, 0);
    this.sideWidth.connect(this.msMerger, 0, 0);
    this.midSum.connect(this.msMerger, 0, 1);
    this.sideInv.connect(this.msMerger, 0, 1);

    // Master Compressor + Makeup Gain
    this.compressor = this.ctx.createDynamicsCompressor();
    this.compressor.threshold.value = -14;
    this.compressor.knee.value = 12;
    this.compressor.ratio.value = 4;
    this.compressor.attack.value = 0.008;
    this.compressor.release.value = 0.16;
    this.compMakeup = this.ctx.createGain();

    // Speaker Protection Brickwall Limiter
    this.limiter = this.ctx.createDynamicsCompressor();
    this.limiter.threshold.value = -1.5;
    this.limiter.knee.value = 0;
    this.limiter.ratio.value = 20;
    this.limiter.attack.value = 0.002;
    this.limiter.release.value = 0.08;

    // Master Fader + Output Gate
    this.masterGain = this.ctx.createGain();
    this.masterGain.gain.value = faderToGain(0.85);
    this.outputGate = this.ctx.createGain();
    this.outputGate.gain.value = this.outputEnabled ? 1 : 0;

    // Master Metering (Stereo L/R + Spectrum FFT)
    this.meterSplitter = this.ctx.createChannelSplitter(2);
    this.analyserL = this.ctx.createAnalyser();
    this.analyserR = this.ctx.createAnalyser();
    this.analyserL.fftSize = 256;
    this.analyserR.fftSize = 256;
    this.bufL = new Float32Array(256);
    this.bufR = new Float32Array(256);

    this.fftAnalyser = this.ctx.createAnalyser();
    this.fftAnalyser.fftSize = 128;
    this.fftAnalyser.smoothingTimeConstant = 0.78;
    this.fftData = new Uint8Array(this.fftAnalyser.frequencyBinCount);

    // Connect Master Chain
    this.mixBus.connect(this.bassSub);
    this.bassSub.connect(this.bassPunch);
    let prev = this.bassPunch;
    for (const band of this.eqBands) {
      prev.connect(band);
      prev = band;
    }
    prev.connect(this.msSplitter);
    this.msMerger.connect(this.compressor);
    this.compressor.connect(this.compMakeup);
    this.compMakeup.connect(this.limiter);
    this.limiter.connect(this.masterGain);

    this.masterGain.connect(this.meterSplitter);
    this.meterSplitter.connect(this.analyserL, 0);
    this.meterSplitter.connect(this.analyserR, 1);
    this.masterGain.connect(this.fftAnalyser);

    this.masterGain.connect(this.outputGate);
    this.outputGate.connect(this.ctx.destination);

    // Create 4 stereo channel decks
    for (const cid of ['ch1', 'ch2', 'ch3', 'ch4']) {
      this.channels[cid] = new ChannelDeck(this, cid);
    }

    this.initialized = true;
  }

  async unlock() {
    this.init();
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }
    // Play a 1-sample silent buffer to guarantee iOS Safari hardware audio wake-up
    try {
      const silent = this.ctx.createBuffer(1, 1, 22050);
      const src = this.ctx.createBufferSource();
      src.buffer = silent;
      src.connect(this.ctx.destination);
      src.start(0);
    } catch (_) {}
    return this.ctx.state === 'running';
  }

  _createReverbIR(duration, decay, dampFreq) {
    const rate = this.ctx.sampleRate;
    const length = Math.floor(rate * duration);
    const impulse = this.ctx.createBuffer(2, length, rate);
    const alpha = Math.min(1, (2 * Math.PI * dampFreq) / rate);
    for (let ch = 0; ch < 2; ch++) {
      const data = impulse.getChannelData(ch);
      let lp = 0;
      for (let i = 0; i < length; i++) {
        const t = i / length;
        const env = Math.pow(1 - t, decay);
        const white = Math.random() * 2 - 1;
        lp += alpha * (white - lp);
        data[i] = lp * env;
      }
    }
    return impulse;
  }

  setOutputEnabled(enabled) {
    this.outputEnabled = !!enabled;
    if (!this.initialized) return;
    const now = this.ctx.currentTime;
    this.outputGate.gain.setTargetAtTime(this.outputEnabled ? 1 : 0, now, 0.02);
  }

  applyState(state) {
    this.state = state;
    if (!this.initialized) return;
    this.applyMaster(state.master);
    this.applyAllChannelGains(state);
    for (const cid of ['ch1', 'ch2', 'ch3', 'ch4']) {
      this.applyChannelDSP(cid, state.channels[cid]);
    }
  }

  applyMaster(m) {
    if (!this.initialized || !m) return;
    const now = this.ctx.currentTime;
    const t = 0.015;

    let gain = m.mute ? 0 : faderToGain(m.fader);
    if (m.dim && !m.mute) gain *= 0.25; // -12dB Dim
    this.masterGain.gain.setTargetAtTime(gain, now, t);

    this.bassSub.gain.setTargetAtTime(Number(m.bassBoost) || 0, now, t);
    this.bassPunch.gain.setTargetAtTime(Number(m.bassPunch) || 0, now, t);

    if (Array.isArray(m.eq)) {
      m.eq.forEach((val, idx) => {
        if (this.eqBands[idx]) {
          this.eqBands[idx].gain.setTargetAtTime(Number(val) || 0, now, t);
        }
      });
    }

    // Stereo width / Mono sum
    const width = m.mono ? 0 : Math.max(0, Math.min(1.6, Number(m.stereoWidth ?? 1.0)));
    this.sideWidth.gain.setTargetAtTime(width, now, t);

    // Compressor
    if (m.compEnabled) {
      this.compressor.threshold.setTargetAtTime(Number(m.compThreshold ?? -14), now, t);
      this.compressor.ratio.setTargetAtTime(Math.max(1, Number(m.compRatio ?? 4)), now, t);
      this.compMakeup.gain.setTargetAtTime(dbToGain(Number(m.compMakeup ?? 0)), now, t);
    } else {
      this.compressor.threshold.setTargetAtTime(0, now, t);
      this.compressor.ratio.setTargetAtTime(1, now, t);
      this.compMakeup.gain.setTargetAtTime(1, now, t);
    }

    // Speaker Limiter
    if (m.limiterEnabled) {
      this.limiter.threshold.setTargetAtTime(-1.5, now, t);
      this.limiter.ratio.setTargetAtTime(20, now, t);
    } else {
      this.limiter.threshold.setTargetAtTime(0, now, t);
      this.limiter.ratio.setTargetAtTime(1, now, t);
    }

    // Master Reverb
    const revLevel = m.reverbEnabled ? Math.max(0, Math.min(1, Number(m.reverbReturn ?? 0.25))) : 0;
    this.reverbReturnGain.gain.setTargetAtTime(revLevel, now, t);
    if (m.reverbRoom && m.reverbRoom !== this.currentRoom && this.reverbBuffers[m.reverbRoom]) {
      this.currentRoom = m.reverbRoom;
      this.reverbConvolver.buffer = this.reverbBuffers[m.reverbRoom];
    }

    // Crossfader affects channel gains
    if (this.state) this.applyAllChannelGains(this.state);
  }

  applyChannelDSP(cid, ch) {
    if (!this.initialized || !ch || !this.channels[cid]) return;
    const deck = this.channels[cid];
    const now = this.ctx.currentTime;
    const t = 0.015;

    deck.trimGain.gain.setTargetAtTime(dbToGain(Number(ch.gain) || 0), now, t);
    deck.hpf.frequency.setTargetAtTime(Math.max(20, Math.min(400, Number(ch.hpf) || 20)), now, t);
    deck.eqLow.gain.setTargetAtTime(Number(ch.eqLow) || 0, now, t);
    deck.eqMid.gain.setTargetAtTime(Number(ch.eqMid) || 0, now, t);
    deck.eqHigh.gain.setTargetAtTime(Number(ch.eqHigh) || 0, now, t);
    if (deck.panner.pan) {
      deck.panner.pan.setTargetAtTime(Math.max(-1, Math.min(1, Number(ch.pan) || 0)), now, t);
    }
    deck.reverbSend.gain.setTargetAtTime(Math.max(0, Math.min(1, Number(ch.reverbSend) || 0)), now, t);
    deck.setRate(ch.rate ?? 1.0);
    deck.setLoop(!!ch.loop);
  }

  applyAllChannelGains(state) {
    if (!this.initialized || !state) return;
    const now = this.ctx.currentTime;
    const anySolo = Object.values(state.channels).some((c) => c.solo);
    const xf = Math.max(-1, Math.min(1, Number(state.master?.crossfader ?? 0))); // -1 = A, 0 = Center, +1 = B
    // Equal-power crossfader curve
    const xNorm = (xf + 1) / 2; // 0..1
    const gainA = Math.cos(xNorm * Math.PI * 0.5);
    const gainB = Math.sin(xNorm * Math.PI * 0.5);

    for (const [cid, ch] of Object.entries(state.channels)) {
      const deck = this.channels[cid];
      if (!deck) continue;
      let g = faderToGain(ch.fader);
      if (ch.mute) g = 0;
      if (anySolo && !ch.solo) g = 0;
      if (ch.xfAssign === 'A') g *= gainA;
      else if (ch.xfAssign === 'B') g *= gainB;
      deck.faderGain.gain.setTargetAtTime(g, now, 0.015);
    }
  }

  // Built-in procedural DJ/Console SFX synthesizer (plays through Master Bus!)
  triggerSFX(name) {
    if (!this.initialized || !this.outputEnabled) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;

    if (name === 'airhorn') {
      const freqs = [392, 466.16, 523.25, 659.25];
      const master = ctx.createGain();
      master.gain.setValueAtTime(0.001, now);
      master.gain.exponentialRampToValueAtTime(0.28, now + 0.03);
      master.gain.setValueAtTime(0.26, now + 0.55);
      master.gain.exponentialRampToValueAtTime(0.001, now + 0.85);
      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.value = 1400;
      filter.Q.value = 0.8;
      master.connect(filter);
      filter.connect(this.mixBus);
      freqs.forEach((f) => {
        const osc = ctx.createOscillator();
        osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(f * 0.94, now);
        osc.frequency.exponentialRampToValueAtTime(f, now + 0.06);
        osc.connect(master);
        osc.start(now);
        osc.stop(now + 0.88);
      });
    } else if (name === 'subdrop') {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(125, now);
      osc.frequency.exponentialRampToValueAtTime(32, now + 1.15);
      gain.gain.setValueAtTime(0.75, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 1.25);
      osc.connect(gain);
      gain.connect(this.mixBus);
      osc.start(now);
      osc.stop(now + 1.3);
    } else if (name === 'laser') {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(2200, now);
      osc.frequency.exponentialRampToValueAtTime(140, now + 0.35);
      gain.gain.setValueAtTime(0.28, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.36);
      osc.connect(gain);
      gain.connect(this.mixBus);
      osc.start(now);
      osc.stop(now + 0.38);
    } else if (name === 'clap') {
      const dur = 0.32;
      const buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * dur), ctx.sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < data.length; i++) {
        const t = i / ctx.sampleRate;
        const burst = (t < 0.04 && Math.floor(t * 95) % 2 === 0) ? 1.0 : Math.exp(-t * 14);
        data[i] = (Math.random() * 2 - 1) * burst;
      }
      const src = ctx.createBufferSource();
      src.buffer = buf;
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 1500;
      bp.Q.value = 1.2;
      const g = ctx.createGain();
      g.gain.value = 0.65;
      src.connect(bp);
      bp.connect(g);
      g.connect(this.mixBus);
      g.connect(this.reverbSendBus);
      src.start(now);
    } else if (name === 'siren') {
      const osc = ctx.createOscillator();
      const lfo = ctx.createOscillator();
      const lfoGain = ctx.createGain();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.value = 720;
      lfo.frequency.value = 5.5;
      lfoGain.gain.value = 260;
      lfo.connect(lfoGain);
      lfoGain.connect(osc.frequency);
      gain.gain.setValueAtTime(0.001, now);
      gain.gain.exponentialRampToValueAtTime(0.28, now + 0.06);
      gain.gain.setValueAtTime(0.26, now + 0.85);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 1.15);
      osc.connect(gain);
      gain.connect(this.mixBus);
      osc.start(now);
      lfo.start(now);
      osc.stop(now + 1.2);
      lfo.stop(now + 1.2);
    } else if (name === 'kick') {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(160, now);
      osc.frequency.exponentialRampToValueAtTime(42, now + 0.14);
      gain.gain.setValueAtTime(0.9, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.28);
      osc.connect(gain);
      gain.connect(this.mixBus);
      osc.start(now);
      osc.stop(now + 0.3);
    }
  }

  getMeters() {
    if (!this.initialized) {
      return { masterL: 0, masterR: 0, gr: 0, ch: { ch1: 0, ch2: 0, ch3: 0, ch4: 0 }, fft: null };
    }
    this.analyserL.getFloatTimeDomainData(this.bufL);
    this.analyserR.getFloatTimeDomainData(this.bufR);
    let maxL = 0, maxR = 0;
    for (let i = 0; i < this.bufL.length; i++) {
      const al = Math.abs(this.bufL[i]);
      const ar = Math.abs(this.bufR[i]);
      if (al > maxL) maxL = al;
      if (ar > maxR) maxR = ar;
    }
    this.fftAnalyser.getByteFrequencyData(this.fftData);
    const ch = {};
    for (const cid of ['ch1', 'ch2', 'ch3', 'ch4']) {
      ch[cid] = this.channels[cid].getPeakLevel();
    }
    const compGR = Math.abs(this.compressor.reduction || 0);
    const limGR = Math.abs(this.limiter.reduction || 0);
    return {
      masterL: Math.min(1, maxL),
      masterR: Math.min(1, maxR),
      gr: Math.min(24, compGR + limGR),
      ch,
      fft: this.fftData,
    };
  }
}

window.EQ_FREQS = EQ_FREQS;
window.EQ_PRESETS = EQ_PRESETS;
window.REVERB_ROOMS = REVERB_ROOMS;
window.faderToDbLabel = faderToDbLabel;
window.ProMixAudioEngine = ProMixAudioEngine;
