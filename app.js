/* NCX Voice Recorder — lossless capture, WAV/MP3 export, trim/split, WhatsApp & Google Drive sharing. */
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);

  // ---------------------------------------------------------------- settings
  const DEFAULTS = { bits: '24', kbps: '320', raw: true, clientId: '', folder: 'NCX Voice Recorder', fmt: 'wav' };
  const settings = Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem('ncx-settings') || '{}'));
  const saveSettings = () => localStorage.setItem('ncx-settings', JSON.stringify(settings));

  // ---------------------------------------------------------------- utils
  const fmtTime = (s, tenths = true) => {
    s = Math.max(0, s || 0);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    const ss = tenths ? sec.toFixed(1).padStart(4, '0') : String(Math.floor(sec)).padStart(2, '0');
    return (h ? h + ':' + String(m).padStart(2, '0') : String(m).padStart(2, '0')) + ':' + ss;
  };
  const fmtDate = (t) => new Date(t).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const fmtSize = (b) => b > 1e6 ? (b / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1e3)) + ' KB';
  const safeName = (n) => (n || 'recording').replace(/[\\/:*?"<>|]+/g, '-').trim().slice(0, 80);
  let toastTimer;
  const toast = (msg, ms = 2600) => {
    const t = $('toast'); t.textContent = msg; t.classList.add('show');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), ms);
  };
  const busy = (msg) => { $('busyText').textContent = msg; $('busy').classList.remove('hidden'); };
  const unbusy = () => $('busy').classList.add('hidden');
  const nextFrame = () => new Promise((r) => setTimeout(r, 0));
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

  // ---------------------------------------------------------------- storage (IndexedDB)
  const DB = (() => {
    let dbp;
    const open = () => dbp || (dbp = new Promise((res, rej) => {
      const r = indexedDB.open('ncx-voice-recorder', 1);
      r.onupgradeneeded = () => {
        r.result.createObjectStore('meta', { keyPath: 'id' });
        r.result.createObjectStore('pcm');
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    }));
    const tx = async (stores, mode, fn) => {
      const db = await open();
      return new Promise((res, rej) => {
        const t = db.transaction(stores, mode);
        let out;
        Promise.resolve(fn(t)).then((v) => { out = v; });
        t.oncomplete = () => res(out);
        t.onerror = () => rej(t.error);
        t.onabort = () => rej(t.error || new Error('Storage aborted (device may be full)'));
      });
    };
    const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    return {
      list: () => tx(['meta'], 'readonly', (t) => req(t.objectStore('meta').getAll())),
      getPcm: (id) => tx(['pcm'], 'readonly', (t) => req(t.objectStore('pcm').get(id))),
      put: (meta, pcm) => tx(['meta', 'pcm'], 'readwrite', (t) => {
        t.objectStore('meta').put(meta);
        if (pcm) t.objectStore('pcm').put(pcm.buffer.byteLength === pcm.byteLength ? pcm.buffer : pcm.slice().buffer, meta.id);
      }),
      del: (id) => tx(['meta', 'pcm'], 'readwrite', (t) => { t.objectStore('meta').delete(id); t.objectStore('pcm').delete(id); }),
    };
  })();
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

  // ---------------------------------------------------------------- encoders
  function encodeWAV(pcm, sampleRate, bits) {
    const bytes = bits / 8, dataLen = pcm.length * bytes;
    const buf = new ArrayBuffer(44 + dataLen), v = new DataView(buf);
    const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    w(0, 'RIFF'); v.setUint32(4, 36 + dataLen, true); w(8, 'WAVE');
    w(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * bytes, true);
    v.setUint16(32, bytes, true); v.setUint16(34, bits, true);
    w(36, 'data'); v.setUint32(40, dataLen, true);
    let o = 44;
    if (bits === 16) {
      for (let i = 0; i < pcm.length; i++, o += 2) {
        const s = Math.max(-1, Math.min(1, pcm[i]));
        v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      }
    } else {
      for (let i = 0; i < pcm.length; i++, o += 3) {
        const s = Math.max(-1, Math.min(1, pcm[i]));
        const x = Math.round(s < 0 ? s * 0x800000 : s * 0x7fffff);
        v.setUint8(o, x & 0xff); v.setUint8(o + 1, (x >> 8) & 0xff); v.setUint8(o + 2, (x >> 16) & 0xff);
      }
    }
    return new Blob([buf], { type: 'audio/wav' });
  }

  async function encodeMP3(pcm, sampleRate, kbps, onProgress) {
    if (!window.lamejs) throw new Error('MP3 encoder not loaded');
    // LAME supports 32/44.1/48 kHz natively for MPEG-1 Layer III.
    const enc = new lamejs.Mp3Encoder(1, sampleRate, kbps);
    const block = 1152, chunk = block * 200, out = [];
    const i16 = new Int16Array(chunk);
    for (let pos = 0; pos < pcm.length; pos += chunk) {
      const n = Math.min(chunk, pcm.length - pos);
      for (let i = 0; i < n; i++) {
        const s = Math.max(-1, Math.min(1, pcm[pos + i]));
        i16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }
      for (let i = 0; i < n; i += block) {
        const b = enc.encodeBuffer(i16.subarray(i, Math.min(i + block, n)));
        if (b.length) out.push(new Uint8Array(b));
      }
      if (onProgress) onProgress(pos / pcm.length);
      await nextFrame();
    }
    const end = enc.flush();
    if (end.length) out.push(new Uint8Array(end));
    return new Blob(out, { type: 'audio/mpeg' });
  }

  // ---------------------------------------------------------------- recorder
  const rec = { state: 'idle', ctx: null, stream: null, node: null, src: null, chunks: [], length: 0, rate: 48000, levels: [], raf: 0, startedAt: 0 };

  async function startRecording() {
    try {
      const raw = !!settings.raw;
      rec.stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: !raw, noiseSuppression: !raw, autoGainControl: !raw },
      });
    } catch (e) {
      toast(e && e.name === 'NotAllowedError' ? 'Microphone blocked — allow it in Settings › Safari › Microphone' : 'Could not open microphone');
      return;
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    rec.ctx = new AC({ latencyHint: 'playback' });
    if (rec.ctx.state === 'suspended') await rec.ctx.resume();
    rec.rate = rec.ctx.sampleRate;
    rec.chunks = []; rec.length = 0; rec.levels = [];
    rec.src = rec.ctx.createMediaStreamSource(rec.stream);
    const onChunk = (f32) => {
      if (rec.state !== 'recording') return;
      rec.chunks.push(f32); rec.length += f32.length;
      let peak = 0;
      for (let i = 0; i < f32.length; i += 4) { const a = Math.abs(f32[i]); if (a > peak) peak = a; }
      rec.levels.push(peak);
    };
    try {
      await rec.ctx.audioWorklet.addModule('recorder-worklet.js');
      rec.node = new AudioWorkletNode(rec.ctx, 'ncx-recorder', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit' });
      rec.node.port.onmessage = (e) => {
        if (e.data && e.data.flushed) { onChunk(e.data.flushed); if (rec.onFlush) rec.onFlush(); }
        else onChunk(e.data);
      };
    } catch (_) {
      // Fallback for very old browsers.
      rec.node = rec.ctx.createScriptProcessor(4096, 1, 1);
      rec.node.onaudioprocess = (e) => onChunk(new Float32Array(e.inputBuffer.getChannelData(0)));
    }
    const mute = rec.ctx.createGain(); mute.gain.value = 0;
    rec.src.connect(rec.node); rec.node.connect(mute); mute.connect(rec.ctx.destination);
    rec.state = 'recording';
    updateRecUI();
    drawLive();
  }

  function togglePause() {
    if (rec.state === 'recording') rec.state = 'paused';
    else if (rec.state === 'paused') rec.state = 'recording';
    updateRecUI();
  }

  async function stopRecording(discard = false) {
    if (rec.state === 'idle') return;
    if (!discard && rec.state === 'recording' && rec.node && rec.node.port) {
      // Collect the last partial buffer still inside the worklet.
      await new Promise((res) => { rec.onFlush = res; rec.node.port.postMessage('flush'); setTimeout(res, 400); });
      rec.onFlush = null;
    }
    rec.state = 'idle';
    cancelAnimationFrame(rec.raf);
    try { rec.src.disconnect(); rec.node.disconnect(); } catch (_) {}
    rec.stream.getTracks().forEach((t) => t.stop());
    rec.ctx.close().catch(() => {});
    const chunks = rec.chunks, len = rec.length, rate = rec.rate;
    rec.chunks = []; rec.length = 0;
    updateRecUI();
    if (discard) { toast('Recording discarded'); return; }
    if (len < rate * 0.2) { toast('Recording too short'); return; }
    const pcm = new Float32Array(len);
    let o = 0; for (const c of chunks) { pcm.set(c, o); o += c.length; }
    const n = (await DB.list()).length + 1;
    const meta = { id: uid(), name: 'Recording ' + n, created: Date.now(), rate, length: len };
    try { await DB.put(meta, pcm); } catch (e) { toast('Save failed: ' + e.message); return; }
    toast('Saved ✓');
    await renderList();
    openEditor(meta.id);
  }

  function updateRecUI() {
    const b = $('btnRecord');
    b.classList.toggle('recording', rec.state !== 'idle');
    b.classList.toggle('paused', rec.state === 'paused');
    b.setAttribute('aria-label', rec.state === 'idle' ? 'Record' : 'Stop and save');
    $('btnPause').classList.toggle('hidden', rec.state === 'idle');
    $('btnDiscard').classList.toggle('hidden', rec.state === 'idle');
    $('btnPause').innerHTML = rec.state === 'paused'
      ? '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="6" fill="#ff3b30"/></svg>'
      : '<svg viewBox="0 0 24 24"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>';
    $('recInfo').textContent = rec.state === 'idle'
      ? 'Tap to record · ' + Math.round((rec.ctx ? rec.rate : 48000) / 1000) + ' kHz lossless'
      : rec.state === 'paused' ? 'Paused — tap ● to resume, ■ to save' : 'Recording… ' + (rec.rate / 1000).toFixed(1) + ' kHz · 32-bit float';
    if (rec.state === 'idle') { $('timer').textContent = fmtTime(0); clearLive(); }
  }

  function sizeCanvas(c) {
    const dpr = window.devicePixelRatio || 1, r = c.getBoundingClientRect();
    const w = Math.round(r.width * dpr), h = Math.round(r.height * dpr);
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    return { w, h, dpr };
  }
  function clearLive() {
    const c = $('liveWave'), { w, h, dpr } = sizeCanvas(c), g = c.getContext('2d');
    g.clearRect(0, 0, w, h); g.fillStyle = '#2a2a34'; g.fillRect(0, h / 2 - dpr / 2, w, dpr);
  }
  function drawLive() {
    const c = $('liveWave'), { w, h, dpr } = sizeCanvas(c), g = c.getContext('2d');
    g.clearRect(0, 0, w, h);
    const bar = 3 * dpr, gap = 2 * dpr, n = Math.floor(w / (bar + gap));
    const lv = rec.levels.slice(-n);
    g.fillStyle = rec.state === 'paused' ? '#8b8b98' : '#ff3b30';
    for (let i = 0; i < lv.length; i++) {
      const v = Math.min(1, Math.sqrt(lv[i]) * 1.1), bh = Math.max(dpr * 2, v * h * 0.92);
      const x = w - (lv.length - i) * (bar + gap);
      g.beginPath(); g.roundRect ? g.roundRect(x, (h - bh) / 2, bar, bh, bar / 2) : g.rect(x, (h - bh) / 2, bar, bh); g.fill();
    }
    $('timer').textContent = fmtTime(rec.length / rec.rate);
    if (rec.state !== 'idle') rec.raf = requestAnimationFrame(drawLive);
  }

  $('btnRecord').addEventListener('click', () => (rec.state === 'idle' ? startRecording() : stopRecording()));
  $('btnPause').addEventListener('click', togglePause);
  $('btnDiscard').addEventListener('click', () => { if (confirm('Discard this recording?')) stopRecording(true); });

  // ---------------------------------------------------------------- list
  async function renderList() {
    const items = (await DB.list()).sort((a, b) => b.created - a.created);
    const ul = $('list'); ul.innerHTML = '';
    $('empty').classList.toggle('hidden', items.length > 0);
    $('count').textContent = items.length ? '(' + items.length + ')' : '';
    for (const m of items) {
      const li = document.createElement('li');
      li.className = 'item';
      li.innerHTML = '<div class="ic"><svg viewBox="0 0 24 24"><path d="M12 15a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3Zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.9V21h2v-2.1A7 7 0 0 0 19 12h-2Z"/></svg></div>' +
        '<div class="meta"><div class="nm"></div><div class="sub"></div></div><div class="dur"></div>';
      li.querySelector('.nm').textContent = m.name;
      li.querySelector('.sub').textContent = fmtDate(m.created) + ' · ' + (m.rate / 1000).toFixed(1) + ' kHz';
      li.querySelector('.dur').textContent = fmtTime(m.length / m.rate, false);
      li.addEventListener('click', () => openEditor(m.id));
      ul.appendChild(li);
    }
  }

  // ---------------------------------------------------------------- editor
  const ed = { meta: null, pcm: null, undo: [], sel: null, pos: 0, peaks: null, peaksW: 0, audio: new Audio(), url: null, playing: false, stopAt: null, raf: 0, dirtyAudio: true };
  ed.audio.preload = 'auto';
  ed.audio.setAttribute('playsinline', '');

  const dur = () => (ed.pcm ? ed.pcm.length / ed.meta.rate : 0);

  async function openEditor(id) {
    busy('Opening…');
    try {
      const metas = await DB.list();
      ed.meta = metas.find((m) => m.id === id);
      const buf = await DB.getPcm(id);
      ed.pcm = new Float32Array(buf);
    } finally { unbusy(); }
    ed.undo = []; ed.sel = null; ed.pos = 0; ed.peaks = null; ed.dirtyAudio = true;
    $('edName').textContent = ed.meta.name;
    $('editor').classList.remove('hidden');
    document.body.style.overflow = 'hidden';
    updateFmtInfo();
    refreshEditor();
  }

  function closeEditor() {
    stopPlayback();
    $('editor').classList.add('hidden');
    document.body.style.overflow = '';
    if (ed.url) { URL.revokeObjectURL(ed.url); ed.url = null; }
    ed.pcm = null; ed.undo = [];
    renderList();
  }

  function computePeaks(w) {
    const p = ed.pcm, n = p.length, peaks = new Float32Array(w * 2), step = n / w;
    for (let x = 0; x < w; x++) {
      let mn = 1, mx = -1;
      const a = Math.floor(x * step), b = Math.min(n, Math.floor((x + 1) * step) + 1);
      const inc = Math.max(1, Math.floor((b - a) / 400));
      for (let i = a; i < b; i += inc) { const v = p[i]; if (v < mn) mn = v; if (v > mx) mx = v; }
      if (mn > mx) { mn = 0; mx = 0; }
      peaks[x * 2] = mn; peaks[x * 2 + 1] = mx;
    }
    ed.peaks = peaks; ed.peaksW = w;
  }

  const PAD = 14; // css px horizontal padding inside the wave canvas
  function drawWave() {
    const c = $('edWave'), { w, h, dpr } = sizeCanvas(c), g = c.getContext('2d');
    const pad = PAD * dpr, iw = w - pad * 2;
    if (!ed.peaks || ed.peaksW !== Math.round(iw)) computePeaks(Math.round(iw));
    g.clearRect(0, 0, w, h);
    const D = dur() || 1, X = (t) => pad + (t / D) * iw;
    if (ed.sel) {
      g.fillStyle = 'rgba(255,59,48,0.18)';
      g.fillRect(X(ed.sel.a), 0, X(ed.sel.b) - X(ed.sel.a), h);
    }
    const mid = h / 2, amp = h * 0.46;
    // normalise view so quiet recordings are still visible
    let max = 0.05; for (let i = 0; i < ed.peaks.length; i++) max = Math.max(max, Math.abs(ed.peaks[i]));
    const k = Math.min(8, 1 / max);
    for (let x = 0; x < ed.peaksW; x++) {
      const t = (x / ed.peaksW) * D;
      const inSel = ed.sel && t >= ed.sel.a && t <= ed.sel.b;
      g.fillStyle = inSel ? '#ff6b61' : (t <= ed.pos ? '#ffffff' : '#6c6c78');
      const y1 = mid - ed.peaks[x * 2 + 1] * amp * k, y2 = mid - ed.peaks[x * 2] * amp * k;
      g.fillRect(pad + x, y1, 1, Math.max(dpr, y2 - y1));
    }
    if (ed.sel) {
      for (const t of [ed.sel.a, ed.sel.b]) {
        const x = X(t);
        g.fillStyle = '#ff3b30'; g.fillRect(x - dpr, 0, 2 * dpr, h);
        g.beginPath(); g.arc(x, 10 * dpr, 7 * dpr, 0, Math.PI * 2); g.fill();
        g.beginPath(); g.arc(x, h - 10 * dpr, 7 * dpr, 0, Math.PI * 2); g.fill();
      }
    }
    g.fillStyle = '#ffffff'; g.fillRect(X(ed.pos) - dpr, 0, 2 * dpr, h);
  }

  function refreshEditor() {
    drawWave();
    $('edPos').textContent = fmtTime(ed.pos);
    $('edDur').textContent = fmtTime(dur());
    $('edSel').textContent = ed.sel ? 'Selected ' + fmtTime(ed.sel.b - ed.sel.a) : 'Drag on the wave to select';
    $('btnTrim').disabled = !ed.sel;
    $('btnCut').disabled = !ed.sel;
    $('btnSplit').disabled = !(ed.pos > 0.1 && ed.pos < dur() - 0.1);
    $('btnUndo').disabled = !ed.undo.length;
  }

  // pointer interaction on the waveform
  (() => {
    const c = $('edWave');
    let mode = null, downT = 0, downX = 0, moved = false;
    const tAt = (e) => {
      const r = c.getBoundingClientRect();
      const f = (e.clientX - r.left - PAD) / (r.width - PAD * 2);
      return Math.max(0, Math.min(1, f)) * dur();
    };
    const xOf = (t) => { const r = c.getBoundingClientRect(); return r.left + PAD + (t / (dur() || 1)) * (r.width - PAD * 2); };
    c.addEventListener('pointerdown', (e) => {
      if (!ed.pcm) return;
      c.setPointerCapture(e.pointerId);
      downT = tAt(e); downX = e.clientX; moved = false;
      if (ed.sel && Math.abs(e.clientX - xOf(ed.sel.a)) < 22) mode = 'a';
      else if (ed.sel && Math.abs(e.clientX - xOf(ed.sel.b)) < 22) mode = 'b';
      else mode = 'new';
    });
    c.addEventListener('pointermove', (e) => {
      if (!mode) return;
      const t = tAt(e);
      if (Math.abs(e.clientX - downX) > 6) moved = true;
      if (!moved) return;
      if (mode === 'a') ed.sel.a = Math.min(t, ed.sel.b - 0.01);
      else if (mode === 'b') ed.sel.b = Math.max(t, ed.sel.a + 0.01);
      else ed.sel = { a: Math.min(downT, t), b: Math.max(downT, t) };
      refreshEditor();
    });
    const up = (e) => {
      if (!mode) return;
      if (!moved) {
        // a tap: move playhead, clear selection if tapping outside it
        const t = tAt(e);
        if (mode === 'new' && ed.sel && (t < ed.sel.a || t > ed.sel.b)) ed.sel = null;
        seek(t);
      } else if (ed.sel) {
        seek(ed.sel.a);
      }
      mode = null; refreshEditor();
    };
    c.addEventListener('pointerup', up);
    c.addEventListener('pointercancel', () => { mode = null; });
  })();

  // playback via <audio> (plays even with the iPhone silent switch on)
  function ensureAudio() {
    if (!ed.dirtyAudio && ed.url) return;
    if (ed.url) URL.revokeObjectURL(ed.url);
    ed.url = URL.createObjectURL(encodeWAV(ed.pcm, ed.meta.rate, 16));
    ed.audio.src = ed.url;
    ed.dirtyAudio = false;
  }
  function seek(t) {
    ed.pos = Math.max(0, Math.min(dur(), t));
    if (ed.playing) { ed.audio.currentTime = ed.pos; ed.stopAt = ed.sel && ed.pos < ed.sel.b ? ed.sel.b : null; }
    refreshEditor();
  }
  async function play() {
    ensureAudio();
    if (ed.pos >= dur() - 0.02) ed.pos = ed.sel ? ed.sel.a : 0;
    ed.stopAt = ed.sel && ed.pos >= ed.sel.a - 0.01 && ed.pos < ed.sel.b ? ed.sel.b : null;
    try {
      ed.audio.currentTime = ed.pos;
      await ed.audio.play();
    } catch (e) { toast('Playback failed'); return; }
    ed.playing = true; setPlayIcon();
    const tick = () => {
      if (!ed.playing) return;
      ed.pos = ed.audio.currentTime;
      if (ed.stopAt != null && ed.pos >= ed.stopAt) { ed.pos = ed.stopAt; stopPlayback(); refreshEditor(); return; }
      refreshEditor();
      ed.raf = requestAnimationFrame(tick);
    };
    tick();
  }
  function stopPlayback() {
    ed.playing = false; ed.audio.pause(); cancelAnimationFrame(ed.raf); setPlayIcon();
  }
  function setPlayIcon() {
    document.querySelector('#btnPlay .i-play').classList.toggle('hidden', ed.playing);
    document.querySelector('#btnPlay .i-pause').classList.toggle('hidden', !ed.playing);
  }
  ed.audio.addEventListener('ended', () => { ed.pos = dur(); stopPlayback(); refreshEditor(); });
  $('btnPlay').addEventListener('click', () => (ed.playing ? stopPlayback() : play()));
  $('btnRew').addEventListener('click', () => seek(ed.pos - 5));
  $('btnFwd').addEventListener('click', () => seek(ed.pos + 5));

  // editing
  const S = (t) => Math.round(t * ed.meta.rate);
  async function applyEdit(newPcm, msg) {
    stopPlayback();
    ed.undo.push(ed.pcm); if (ed.undo.length > 8) ed.undo.shift();
    ed.pcm = newPcm; ed.sel = null; ed.peaks = null; ed.dirtyAudio = true;
    ed.pos = Math.min(ed.pos, dur());
    ed.meta.length = newPcm.length;
    await DB.put(ed.meta, newPcm);
    refreshEditor(); toast(msg);
  }
  $('btnTrim').addEventListener('click', () => {
    if (!ed.sel) return;
    const out = ed.pcm.slice(S(ed.sel.a), S(ed.sel.b));
    if (out.length < 100) return toast('Selection too short');
    ed.pos = 0;
    applyEdit(out, 'Trimmed to selection');
  });
  $('btnCut').addEventListener('click', () => {
    if (!ed.sel) return;
    const a = S(ed.sel.a), b = S(ed.sel.b);
    const out = new Float32Array(ed.pcm.length - (b - a));
    if (out.length < 100) return toast('That would delete everything');
    out.set(ed.pcm.subarray(0, a)); out.set(ed.pcm.subarray(b), a);
    ed.pos = ed.sel.a;
    applyEdit(out, 'Selection deleted');
  });
  $('btnSplit').addEventListener('click', async () => {
    const cut = S(ed.pos);
    if (cut <= 0 || cut >= ed.pcm.length) return;
    stopPlayback();
    const p1 = ed.pcm.slice(0, cut), p2 = ed.pcm.slice(cut);
    const base = ed.meta.name.replace(/ \(part \d+\)$/, '');
    const m2 = { id: uid(), name: base + ' (part 2)', created: ed.meta.created + 1, rate: ed.meta.rate, length: p2.length };
    ed.meta.name = base + ' (part 1)';
    await DB.put(m2, p2);
    ed.undo = []; // split creates a new file; undo not supported across files
    ed.pcm = p1; ed.sel = null; ed.peaks = null; ed.dirtyAudio = true; ed.pos = 0;
    ed.meta.length = p1.length;
    await DB.put(ed.meta, p1);
    $('edName').textContent = ed.meta.name;
    refreshEditor();
    toast('Split into part 1 & part 2');
  });
  $('btnUndo').addEventListener('click', async () => {
    const prev = ed.undo.pop(); if (!prev) return;
    stopPlayback();
    ed.pcm = prev; ed.sel = null; ed.peaks = null; ed.dirtyAudio = true; ed.pos = Math.min(ed.pos, dur());
    ed.meta.length = prev.length;
    await DB.put(ed.meta, prev);
    refreshEditor(); toast('Undone');
  });
  $('edName').addEventListener('click', async () => {
    const n = prompt('Rename recording', ed.meta.name);
    if (n && n.trim()) { ed.meta.name = n.trim(); $('edName').textContent = ed.meta.name; await DB.put(ed.meta); }
  });
  $('btnDelete').addEventListener('click', async () => {
    if (!confirm('Delete "' + ed.meta.name + '"? This cannot be undone.')) return;
    await DB.del(ed.meta.id);
    toast('Deleted');
    closeEditor();
  });
  $('btnBack').addEventListener('click', closeEditor);
  window.addEventListener('resize', () => { if (ed.pcm) { ed.peaks = null; drawWave(); } if (rec.state === 'idle') clearLive(); });

  // ---------------------------------------------------------------- export & share
  document.querySelectorAll('.seg-btn').forEach((b) => b.addEventListener('click', () => {
    settings.fmt = b.dataset.fmt; saveSettings(); updateFmtInfo();
  }));
  function updateFmtInfo() {
    document.querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.fmt === settings.fmt));
    const secs = dur(), rate = ed.meta ? ed.meta.rate : 48000;
    const size = settings.fmt === 'wav' ? 44 + secs * rate * (+settings.bits / 8) : (secs * +settings.kbps * 1000) / 8;
    $('fmtInfo').textContent = settings.fmt === 'wav'
      ? 'Lossless WAV · ' + settings.bits + '-bit · ' + (rate / 1000).toFixed(1) + ' kHz · ≈ ' + fmtSize(size)
      : 'MP3 · ' + settings.kbps + ' kbps · ' + (rate / 1000).toFixed(1) + ' kHz · ≈ ' + fmtSize(size);
  }

  async function buildFile() {
    stopPlayback();
    const name = safeName('NCX ' + ed.meta.name);
    let blob;
    if (settings.fmt === 'mp3') {
      busy('Encoding MP3…');
      try {
        blob = await encodeMP3(ed.pcm, ed.meta.rate, +settings.kbps, (p) => { $('busyText').textContent = 'Encoding MP3… ' + Math.round(p * 100) + '%'; });
      } finally { unbusy(); }
      return new File([blob], name + '.mp3', { type: 'audio/mpeg' });
    }
    busy('Preparing WAV…'); await nextFrame();
    try { blob = encodeWAV(ed.pcm, ed.meta.rate, +settings.bits); } finally { unbusy(); }
    return new File([blob], name + '.wav', { type: 'audio/wav' });
  }

  function download(file) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file); a.download = file.name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }
  const canShareFile = (f) => !!(navigator.canShare && navigator.share && navigator.canShare({ files: [f] }));
  async function shareFile(file, text) {
    try { await navigator.share({ files: [file], title: file.name, text }); return true; }
    catch (e) { if (e && e.name === 'AbortError') return true; return false; }
  }

  $('btnSave').addEventListener('click', async () => {
    try {
      const file = await buildFile();
      const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
      // On iPhone the share sheet's "Save to Files" is the most reliable way to save.
      if (isIOS && canShareFile(file)) { await shareFile(file); return; }
      download(file); toast('Saved ' + file.name);
    } catch (e) { toast('Export failed: ' + e.message); }
  });

  $('btnWhatsApp').addEventListener('click', async () => {
    try {
      const file = await buildFile();
      if (canShareFile(file)) {
        toast('Choose WhatsApp in the share sheet', 2000);
        if (await shareFile(file)) return;
      }
      // Desktop fallback: save the file and open WhatsApp so it can be attached.
      download(file);
      window.open('https://wa.me/?text=' + encodeURIComponent('Voice recording: ' + file.name + ' (attached)'), '_blank');
      toast('File saved — attach it in WhatsApp', 4000);
    } catch (e) { toast('Export failed: ' + e.message); }
  });

  // ---- Google Drive (direct upload with OAuth, falls back to share sheet)
  const drive = { token: null, exp: 0, folderId: null, gisLoaded: null };
  const loadGIS = () => drive.gisLoaded || (drive.gisLoaded = new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client'; s.async = true;
    s.onload = res; s.onerror = () => { drive.gisLoaded = null; rej(new Error('Could not reach Google (offline?)')); };
    document.head.appendChild(s);
  }));
  async function getToken() {
    if (drive.token && Date.now() < drive.exp - 60000) return drive.token;
    if (!window.google || !google.accounts) await loadGIS();
    return new Promise((res, rej) => {
      const client = google.accounts.oauth2.initTokenClient({
        client_id: settings.clientId.trim(),
        scope: 'https://www.googleapis.com/auth/drive.file',
        callback: (r) => {
          if (r.error) return rej(new Error(r.error_description || r.error));
          drive.token = r.access_token; drive.exp = Date.now() + r.expires_in * 1000; res(drive.token);
        },
        error_callback: (e) => rej(new Error(e && e.message ? e.message : 'Sign-in cancelled')),
      });
      client.requestAccessToken({ prompt: localStorage.getItem('ncx-drive-ok') ? '' : 'consent' });
    });
  }
  async function gfetch(url, opts = {}) {
    const r = await fetch(url, Object.assign({}, opts, { headers: Object.assign({ Authorization: 'Bearer ' + drive.token }, opts.headers || {}) }));
    if (!r.ok) throw new Error('Drive error ' + r.status + ': ' + (await r.text()).slice(0, 140));
    return r.json();
  }
  async function getFolderId() {
    const name = (settings.folder || DEFAULTS.folder).trim();
    const key = 'ncx-folder:' + name;
    if (drive.folderId && drive.folderName === name) return drive.folderId;
    const cached = localStorage.getItem(key);
    if (cached) {
      try {
        const f = await gfetch('https://www.googleapis.com/drive/v3/files/' + cached + '?fields=id,trashed');
        if (!f.trashed) { drive.folderId = cached; drive.folderName = name; return cached; }
      } catch (_) { /* fall through and look it up again */ }
    }
    const q = encodeURIComponent("mimeType='application/vnd.google-apps.folder' and trashed=false and name='" + name.replace(/'/g, "\\'") + "'");
    const found = await gfetch('https://www.googleapis.com/drive/v3/files?q=' + q + '&fields=files(id,name)&spaces=drive');
    let id = found.files && found.files[0] && found.files[0].id;
    if (!id) {
      const made = await gfetch('https://www.googleapis.com/drive/v3/files?fields=id', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder' }),
      });
      id = made.id;
    }
    localStorage.setItem(key, id); drive.folderId = id; drive.folderName = name;
    return id;
  }
  async function uploadToDrive(file) {
    // Ask for the token first, directly from the tap, so iOS doesn't block the Google popup.
    await getToken();
    localStorage.setItem('ncx-drive-ok', '1');
    busy('Uploading to Google Drive…');
    try {
      const folderId = await getFolderId();
      const meta = { name: file.name, parents: [folderId], mimeType: file.type };
      const form = new FormData();
      form.append('metadata', new Blob([JSON.stringify(meta)], { type: 'application/json' }));
      form.append('file', file);
      const res = await gfetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink', { method: 'POST', body: form });
      toast('Uploaded to Drive › ' + (settings.folder || DEFAULTS.folder) + ' ✓', 3500);
      return res;
    } finally { unbusy(); }
  }
  $('btnDrive').addEventListener('click', async () => {
    try {
      if (settings.clientId.trim()) {
        // Start sign-in during the tap (popup needs a user gesture), then encode.
        const tokenP = getToken().catch((e) => e);
        const file = await buildFile();
        const t = await tokenP;
        if (t instanceof Error) throw t;
        await uploadToDrive(file);
        return;
      }
      const file = await buildFile();
      if (canShareFile(file)) {
        toast('Choose "Drive" in the share sheet', 2200);
        if (await shareFile(file)) return;
      }
      download(file);
      window.open('https://drive.google.com/drive/my-drive', '_blank');
      toast('File saved — drag it into your Drive folder. Add a Client ID in Settings for direct upload.', 5000);
    } catch (e) { unbusy(); toast('Drive: ' + e.message, 4500); }
  });

  // ---------------------------------------------------------------- settings UI
  function openSettings() {
    $('setBits').value = settings.bits; $('setKbps').value = settings.kbps; $('setRaw').checked = !!settings.raw;
    $('setClientId').value = settings.clientId; $('setFolder').value = settings.folder;
    $('settings').classList.remove('hidden');
    if (navigator.storage && navigator.storage.estimate) navigator.storage.estimate().then((e) => {
      $('storageUse').textContent = fmtSize(e.usage || 0) + (e.quota ? ' of ' + fmtSize(e.quota) : '');
    });
  }
  function closeSettings() {
    settings.bits = $('setBits').value; settings.kbps = $('setKbps').value; settings.raw = $('setRaw').checked;
    settings.clientId = $('setClientId').value.trim(); settings.folder = $('setFolder').value.trim() || DEFAULTS.folder;
    saveSettings(); $('settings').classList.add('hidden'); updateFmtInfo();
    if (settings.clientId) loadGIS().catch(() => {});
  }
  $('btnSettings').addEventListener('click', openSettings);
  $('btnSettingsClose').addEventListener('click', closeSettings);
  $('btnDriveSignout').addEventListener('click', () => {
    if (drive.token && window.google) google.accounts.oauth2.revoke(drive.token, () => {});
    drive.token = null; drive.folderId = null; localStorage.removeItem('ncx-drive-ok');
    toast('Google account disconnected');
  });

  // ---------------------------------------------------------------- install hint & SW
  const standalone = window.navigator.standalone || matchMedia('(display-mode: standalone)').matches;
  const isIOSSafari = /iP(hone|ad|od)/.test(navigator.userAgent) && !/CriOS|FxiOS|EdgiOS/.test(navigator.userAgent);
  if (isIOSSafari && !standalone && !localStorage.getItem('ncx-hint-closed')) $('installHint').classList.remove('hidden');
  $('installClose').addEventListener('click', () => { $('installHint').classList.add('hidden'); localStorage.setItem('ncx-hint-closed', '1'); });
  if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});

  // Warn before leaving mid-recording.
  window.addEventListener('beforeunload', (e) => { if (rec.state !== 'idle') { e.preventDefault(); e.returnValue = ''; } });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && rec.state === 'recording') toast('Keep NCX open while recording — iPhone pauses web apps in the background', 5000);
  });

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    $('recInfo').textContent = 'Microphone needs HTTPS — open the hosted https:// link';
    $('btnRecord').disabled = true;
  }

  if (settings.clientId) loadGIS().catch(() => {}); // preload so the sign-in popup opens straight from the tap
  clearLive();
  renderList();
  window.__ncx = { DB, encodeWAV, encodeMP3, openEditor, ed, rec }; // for testing
})();
