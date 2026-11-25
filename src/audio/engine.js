// Bangas-Only audio engine — Web Audio API graph, playback, recording, mixdown.

export class AudioEngine {
  constructor() {
    this.ctx = null;
    this.master = null;
    this.masterVolume = 0.8;
    this.masterMuted = false;
    this.trackNodes = new Map(); // trackId -> { input, gain, pan }
    this.sources = new Set();
    this.previewSource = null;
    this.playing = false;
    this.position = 0; // seconds, when paused/stopped
    this.startCtxTime = 0;
    this.startOffset = 0;
    this.endTimer = null;
    this.loop = false;
    this.projectEnd = 30;
    this.onEnded = null;
  }

  ensure() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AC();
      this.master = this.ctx.createGain();
      this.master.gain.value = this.masterMuted ? 0 : this.masterVolume;
      this.master.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') void this.ctx.resume();
    return this.ctx;
  }

  ensureTrack(id) {
    this.ensure();
    if (!this.trackNodes.has(id)) {
      const input = this.ctx.createGain();
      const gain = this.ctx.createGain();
      const pan = this.ctx.createStereoPanner();
      input.connect(gain);
      gain.connect(pan);
      pan.connect(this.master);
      this.trackNodes.set(id, { input, gain, pan });
    }
    return this.trackNodes.get(id);
  }

  removeTrack(id) {
    const n = this.trackNodes.get(id);
    if (n) {
      try { n.input.disconnect(); } catch (e) { /* already gone */ }
      this.trackNodes.delete(id);
    }
  }

  updateTrack(id, { volume, pan, audible }) {
    const n = this.trackNodes.get(id);
    if (!n || !this.ctx) return;
    const t = this.ctx.currentTime;
    n.gain.gain.setTargetAtTime(audible ? volume : 0, t, 0.01);
    n.pan.pan.setTargetAtTime(pan, t, 0.01);
  }

  setMasterVolume(v) {
    this.masterVolume = v;
    if (this.master && this.ctx) {
      this.master.gain.setTargetAtTime(this.masterMuted ? 0 : v, this.ctx.currentTime, 0.01);
    }
  }

  setMasterMute(m) {
    this.masterMuted = m;
    if (this.master && this.ctx) {
      this.master.gain.setTargetAtTime(m ? 0 : this.masterVolume, this.ctx.currentTime, 0.01);
    }
  }

  getPosition() {
    if (!this.ctx) return this.position;
    if (this.playing) return this.startOffset + (this.ctx.currentTime - this.startCtxTime);
    return this.position;
  }

  play(tracks, buffers, fromPos, { loop, projectEnd, onEnded }) {
    this.ensure();
    this.stopSources();
    this.loop = loop;
    this.projectEnd = projectEnd;
    this.onEnded = onEnded || null;
    const t0 = this.ctx.currentTime + 0.08;
    this.startCtxTime = t0;
    this.startOffset = fromPos;
    const anySolo = tracks.some((t) => t.solo);
    for (const track of tracks) {
      const audible = !track.mute && (!anySolo || track.solo);
      this.ensureTrack(track.id);
      this.updateTrack(track.id, { volume: track.volume, pan: track.pan, audible });
      const nodes = this.trackNodes.get(track.id);
      for (const clip of track.clips) {
        const buffer = buffers.get(clip.id);
        if (!buffer || !audible) continue;
        const clipEnd = clip.start + clip.duration;
        if (clipEnd <= fromPos) continue;
        const when = t0 + Math.max(0, clip.start - fromPos);
        const offset = Math.max(0, fromPos - clip.start);
        const dur = clip.duration - offset;
        const src = this.ctx.createBufferSource();
        src.buffer = buffer;
        src.connect(nodes.input);
        src.start(when, offset, dur);
        this.sources.add(src);
        src.onended = () => this.sources.delete(src);
      }
    }
    this.playing = true;
    this.position = fromPos;
    const remaining = Math.max(0.05, projectEnd - fromPos);
    clearTimeout(this.endTimer);
    this.endTimer = setTimeout(() => {
      if (!this.playing) return;
      if (this.loop) {
        this.play(tracks, buffers, 0, { loop, projectEnd, onEnded });
      } else {
        this.stop();
        if (this.onEnded) this.onEnded();
      }
    }, remaining * 1000);
  }

  pause() {
    if (!this.playing) return this.position;
    this.position = this.getPosition();
    this.stopSources();
    this.playing = false;
    clearTimeout(this.endTimer);
    return this.position;
  }

  stop() {
    this.stopSources();
    this.playing = false;
    this.position = 0;
    clearTimeout(this.endTimer);
  }

  stopSources() {
    for (const s of this.sources) {
      try { s.stop(); } catch (e) { /* already stopped */ }
      try { s.disconnect(); } catch (e) { /* already gone */ }
    }
    this.sources.clear();
  }

  async decodeFile(file) {
    this.ensure();
    const ab = await file.arrayBuffer();
    return await this.ctx.decodeAudioData(ab);
  }

  async decodeBlob(blob) {
    this.ensure();
    const ab = await blob.arrayBuffer();
    return await this.ctx.decodeAudioData(ab);
  }

  preview(buffer) {
    this.ensure();
    this.stopPreview();
    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(this.master);
    src.start();
    this.previewSource = src;
    src.onended = () => { if (this.previewSource === src) this.previewSource = null; };
  }

  stopPreview() {
    if (this.previewSource) {
      try { this.previewSource.stop(); } catch (e) { /* already stopped */ }
      try { this.previewSource.disconnect(); } catch (e) { /* already gone */ }
      this.previewSource = null;
    }
  }

  async renderMixdown(tracks, buffers, projectEnd) {
    const sr = 44100;
    const len = Math.max(1, Math.ceil(projectEnd * sr));
    const off = new OfflineAudioContext(2, len, sr);
    const master = off.createGain();
    master.gain.value = this.masterMuted ? 0 : this.masterVolume;
    master.connect(off.destination);
    const anySolo = tracks.some((t) => t.solo);
    for (const track of tracks) {
      const audible = !track.mute && (!anySolo || track.solo);
      if (!audible) continue;
      const gain = off.createGain();
      gain.gain.value = track.volume;
      const pan = off.createStereoPanner();
      pan.pan.value = track.pan;
      gain.connect(pan);
      pan.connect(master);
      for (const clip of track.clips) {
        const buffer = buffers.get(clip.id);
        if (!buffer) continue;
        const src = off.createBufferSource();
        src.buffer = buffer;
        src.connect(gain);
        src.start(clip.start);
      }
    }
    return await off.startRendering();
  }
}

// Microphone recording with a live input level meter.
// Returns { stop() } — stop() resolves to { blob, durationSec }.
export async function startRecording(onLevel) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error('Microphone is not available in this browser.');
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: false, noiseSuppression: false },
  });
  const AC = window.AudioContext || window.webkitAudioContext;
  const ctx = new AC();
  const source = ctx.createMediaStreamSource(stream);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 512;
  source.connect(analyser);
  const rec = new MediaRecorder(stream);
  const chunks = [];
  rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  const data = new Uint8Array(analyser.fftSize);
  let running = true;
  let raf = 0;
  const tick = () => {
    if (!running) return;
    analyser.getByteTimeDomainData(data);
    let sum = 0;
    for (let i = 0; i < data.length; i++) {
      const v = (data[i] - 128) / 128;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / data.length);
    if (onLevel) onLevel(Math.min(1, rms * 3));
    raf = requestAnimationFrame(tick);
  };
  tick();
  rec.start(250);
  const startedAt = Date.now();
  return {
    async stop() {
      running = false;
      cancelAnimationFrame(raf);
      const blob = await new Promise((resolve) => {
        rec.onstop = () => resolve(new Blob(chunks, { type: rec.mimeType || 'audio/webm' }));
        rec.stop();
      });
      stream.getTracks().forEach((t) => t.stop());
      await ctx.close();
      return { blob, durationSec: (Date.now() - startedAt) / 1000 };
    },
  };
}
