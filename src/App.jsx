import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Play, Pause, Square, Repeat, Mic, Upload, Download, Save, Plus,
  Trash2, Volume2, VolumeX, Star, Search, Music, X,
} from 'lucide-react';
import { AudioEngine, startRecording } from './audio/engine';
import { encodeWAV } from './audio/wav';
import { saveProject, loadProject } from './audio/db';
import {
  CONNECT_URL, CLOUD_PROJECT_NAME, MERCH_URL, TAPIN_WEB_BASE,
  extractTokenFromHash, getStoredToken, clearStoredToken,
  validateToken, fetchCloudProjects, saveProjectToCloud,
  serializeProject, deserializeProject, toMs,
} from './tapin';
import Waveform from './components/Waveform';

const PX_PER_SEC = 48;
const TRACK_COLORS = ['#d4af37', '#e05252', '#2ea8a0', '#7a5cff', '#3e9e4d', '#e07ab8', '#e08a3c'];
const uid = () => Math.random().toString(36).slice(2, 10);
const fmtTime = (s) => {
  if (!isFinite(s)) return '0:00';
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${String(sec).padStart(2, '0')}`;
};
const fmtTimeFull = (s) => {
  const m = Math.floor(s / 60);
  const sec = s % 60;
  return `${m}:${sec < 10 ? '0' : ''}${sec.toFixed(1)}`;
};
const newTrack = (n) => ({
  id: uid(),
  name: `Track ${n}`,
  color: TRACK_COLORS[(n - 1) % TRACK_COLORS.length],
  volume: 0.8,
  pan: 0,
  mute: false,
  solo: false,
  clips: [],
});
const isAudible = (track, all) => !track.mute && (!all.some((t) => t.solo) || track.solo);

export default function App() {
  const engineRef = useRef(null);
  if (!engineRef.current) engineRef.current = new AudioEngine();
  const buffersRef = useRef(new Map()); // clipId -> AudioBuffer
  const libBuffersRef = useRef(new Map()); // libraryId -> AudioBuffer
  const playheadRef = useRef(null);
  const timeRef = useRef(null);
  const meterFillRef = useRef(null);
  const fileInputRef = useRef(null);
  const lanesRef = useRef(null);
  const innerRef = useRef(null);
  const recordRef = useRef(null);
  const playRef = useRef(null);

  const [tracks, setTracks] = useState(() => [newTrack(1), newTrack(2)]);
  const [selectedTrackId, setSelectedTrackId] = useState(null);
  const [masterVol, setMasterVol] = useState(0.8);
  const [masterMuted, setMasterMuted] = useState(false);
  const [loop, setLoop] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const [library, setLibrary] = useState([]);
  const [search, setSearch] = useState('');
  const [message, setMessage] = useState(null);
  const [recording, setRecording] = useState(null); // { trackId, startPos, startedAt }
  const [recElapsed, setRecElapsed] = useState(0);
  const [saveNote, setSaveNote] = useState('');
  const [exporting, setExporting] = useState(false);
  const [previewId, setPreviewId] = useState(null);
  const [drag, setDrag] = useState(null); // { clipId, trackId, startX, origStart }
  const [buffersVersion, setBuffersVersion] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [user, setUser] = useState(null); // Tap In username when signed in, else null
  const [authReady, setAuthReady] = useState(false);
  const authRef = useRef({ token: null, username: null });
  const cloudRef = useRef({ lastSavedAt: 0, inFlight: false });
  const loadStartedRef = useRef(false);

  const selectedTrack = tracks.find((t) => t.id === selectedTrackId) || tracks[0];
  const projectEnd = useMemo(() => {
    let end = 30;
    for (const t of tracks) {
      for (const c of t.clips) end = Math.max(end, c.start + c.duration);
    }
    return end;
  }, [tracks]);

  // ---------- Tap In sign-in (token from authorize redirect, or stored) ----------
  useEffect(() => {
    (async () => {
      let token = extractTokenFromHash();
      if (!token) token = getStoredToken();
      if (token) {
        const username = await validateToken(token);
        if (username) {
          authRef.current = { token, username };
          setUser(username);
        } else {
          clearStoredToken(); // bad/expired token — signed out, local work untouched
        }
      }
      setAuthReady(true);
    })();
  }, []);

  // ---------- Load saved project on mount (local + cloud merge when signed in) ----------
  useEffect(() => {
    if (!authReady || loadStartedRef.current) return;
    loadStartedRef.current = true;
    (async () => {
      try {
        let data = await loadProject();
        let restoredFromCloud = false;
        // Cloud merge, signed in only. Cloud wins when newer, local wins
        // when newer (then pushed up) or when the cloud has no copy yet.
        // Any cloud failure leaves the local project untouched.
        const auth = authRef.current;
        if (auth.token) {
          try {
            const projects = await fetchCloudProjects(auth.token);
            const mine = projects.find((p) => p.name === CLOUD_PROJECT_NAME);
            const localTs = data && data.savedAt ? data.savedAt : 0;
            const cloudTs = mine ? toMs(mine.updatedAt) : 0;
            if (mine && mine.data && cloudTs > localTs) {
              const cloudData = await deserializeProject(mine.data);
              if (cloudData && Array.isArray(cloudData.tracks) && cloudData.tracks.length) {
                data = cloudData;
                restoredFromCloud = true;
                await saveProject(data); // persist the cloud copy locally
                cloudRef.current.lastSavedAt = cloudData.savedAt || 0;
              }
            } else if (data && (!mine || localTs >= cloudTs)) {
              await pushToCloud(data); // local is newer, or cloud lacks it
            }
          } catch (e) {
            // Cloud unreachable — keep working locally.
          }
        }
        if (!data || !Array.isArray(data.tracks) || !data.tracks.length) {
          setLoaded(true);
          return;
        }
        setTracks(data.tracks);
        setLibrary(Array.isArray(data.library) ? data.library : []);
        if (data.master) {
          setMasterVol(data.master.volume ?? 0.8);
          setMasterMuted(!!data.master.muted);
          setLoop(!!data.master.loop);
        }
        setSelectedTrackId(data.tracks[0].id);
        const engine = engineRef.current;
        let dropped = 0;
        for (const t of data.tracks) {
          for (const c of t.clips) {
            if (!c.blob) { dropped += 1; continue; }
            try {
              buffersRef.current.set(c.id, await engine.decodeBlob(c.blob));
            } catch (e) { dropped += 1; }
          }
        }
        for (const b of data.library || []) {
          if (!b.blob) continue;
          try { libBuffersRef.current.set(b.id, await engine.decodeBlob(b.blob)); } catch (e) { /* skip */ }
        }
        if (dropped > 0) {
          setTracks((prev) =>
            prev.map((t) => ({ ...t, clips: t.clips.filter((c) => buffersRef.current.has(c.id)) })),
          );
          setMessage({ type: 'error', text: `Project restored — ${dropped} clip(s) could not be decoded and were removed.` });
        } else {
          setSaveNote(
            restoredFromCloud
              ? 'Project restored from your Tap In cloud.'
              : 'Project restored from this device.',
          );
        }
        setBuffersVersion((v) => v + 1);
      } catch (e) {
        setMessage({ type: 'error', text: 'Could not load the saved project: ' + e.message });
      } finally {
        setLoaded(true);
      }
    })();
  }, [authReady]);

  // ---------- Cloud sync (signed in only; local save always happens first) ----------
  // Pushes the project to the Tap In cloud. Returns true on a confirmed
  // cloud save, false otherwise — the local copy is never touched here, so
  // a failed cloud call can never lose work.
  async function pushToCloud(project) {
    const auth = authRef.current;
    if (!auth.token || !project) return false;
    if (cloudRef.current.inFlight) return false;
    if (project.savedAt && project.savedAt <= cloudRef.current.lastSavedAt) return true;
    cloudRef.current.inFlight = true;
    try {
      const data = await serializeProject(project);
      const updatedAt = new Date(project.savedAt || Date.now()).toISOString();
      await saveProjectToCloud(auth.token, CLOUD_PROJECT_NAME, data, updatedAt);
      cloudRef.current.lastSavedAt = project.savedAt || Date.now();
      return true;
    } catch (e) {
      return false; // backend down / 401 — local copy is safe, keep working
    } finally {
      cloudRef.current.inFlight = false;
    }
  }

  function signOut() {
    clearStoredToken();
    authRef.current = { token: null, username: null };
    cloudRef.current.lastSavedAt = 0;
    setUser(null);
    setMessage({ type: 'ok', text: 'Signed out of Tap In — your projects stay saved on this device.' });
  }

  // ---------- Autosave (debounced) ----------
  useEffect(() => {
    if (!loaded) return;
    const t = setTimeout(() => {
      const project = {
        version: 1,
        savedAt: Date.now(),
        master: { volume: masterVol, muted: masterMuted, loop },
        tracks,
        library,
      };
      saveProject(project)
        .then(async () => {
          setSaveNote('Autosaved ' + new Date().toLocaleTimeString());
          if (authRef.current.token) {
            const synced = await pushToCloud(project);
            if (synced) setSaveNote('Autosaved + synced to cloud ' + new Date().toLocaleTimeString());
          }
        })
        .catch(() => {});
    }, 1500);
    return () => clearTimeout(t);
  }, [tracks, library, masterVol, masterMuted, loop, loaded]);

  // ---------- Master volume/mute live ----------
  useEffect(() => { engineRef.current.setMasterVolume(masterVol); }, [masterVol]);
  useEffect(() => { engineRef.current.setMasterMute(masterMuted); }, [masterMuted]);

  // ---------- Playhead + clock ----------
  useEffect(() => {
    if (!isPlaying) return;
    let raf = 0;
    const tick = () => {
      const pos = engineRef.current.getPosition();
      if (playheadRef.current) playheadRef.current.style.left = `${pos * PX_PER_SEC}px`;
      if (timeRef.current) timeRef.current.textContent = fmtTimeFull(pos);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [isPlaying]);

  useEffect(() => {
    if (!isPlaying) {
      if (playheadRef.current) playheadRef.current.style.left = `${position * PX_PER_SEC}px`;
      if (timeRef.current) timeRef.current.textContent = fmtTimeFull(position);
    }
  }, [position, isPlaying]);

  // ---------- Recording elapsed clock ----------
  useEffect(() => {
    if (!recording) return;
    const t = setInterval(() => setRecElapsed((Date.now() - recording.startedAt) / 1000), 250);
    return () => clearInterval(t);
  }, [recording]);

  // ---------- Clip drag (move) ----------
  useEffect(() => {
    if (!drag) return;
    const move = (e) => {
      const dx = (e.clientX - drag.startX) / PX_PER_SEC;
      const ns = Math.max(0, Math.round((drag.origStart + dx) * 10) / 10);
      setTracks((prev) =>
        prev.map((t) =>
          t.id === drag.trackId
            ? { ...t, clips: t.clips.map((c) => (c.id === drag.clipId ? { ...c, start: ns } : c)) }
            : t,
        ),
      );
    };
    const up = () => setDrag(null);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
  }, [drag]);

  // ---------- Spacebar = play/pause ----------
  useEffect(() => {
    const h = (e) => {
      const tag = document.activeElement && document.activeElement.tagName;
      if (e.code === 'Space' && !/INPUT|TEXTAREA|SELECT/.test(tag || '')) {
        e.preventDefault();
        if (playRef.current) playRef.current();
      }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, []);

  // ---------- Track helpers ----------
  function updateTrack(id, patch) {
    const next = tracks.map((t) => (t.id === id ? { ...t, ...patch } : t));
    setTracks(next);
    const tr = next.find((t) => t.id === id);
    if (tr) {
      engineRef.current.updateTrack(id, {
        volume: tr.volume,
        pan: tr.pan,
        audible: isAudible(tr, next),
      });
    }
  }

  function addTrack() {
    const t = newTrack(tracks.length + 1);
    setTracks((prev) => [...prev, t]);
    setSelectedTrackId(t.id);
  }

  function deleteTrack(id) {
    if (tracks.length <= 1) {
      setMessage({ type: 'error', text: 'Keep at least one track.' });
      return;
    }
    if (isPlaying) {
      engineRef.current.pause();
      setIsPlaying(false);
    }
    const t = tracks.find((x) => x.id === id);
    if (t) t.clips.forEach((c) => buffersRef.current.delete(c.id));
    engineRef.current.removeTrack(id);
    setTracks((prev) => prev.filter((x) => x.id !== id));
    if (selectedTrackId === id) {
      const rest = tracks.filter((x) => x.id !== id);
      setSelectedTrackId(rest.length ? rest[0].id : null);
    }
  }

  function addClipToTrack(trackId, { name, buffer, blob, start }) {
    const clipId = uid();
    buffersRef.current.set(clipId, buffer);
    setTracks((prev) =>
      prev.map((t) => {
        if (t.id !== trackId) return t;
        const s =
          start != null
            ? start
            : t.clips.length
              ? Math.max(...t.clips.map((c) => c.start + c.duration))
              : 0;
        const clip = {
          id: clipId,
          name,
          start: Math.round(s * 10) / 10,
          duration: buffer.duration,
          color: t.color,
          blob,
        };
        return { ...t, clips: [...t.clips, clip] };
      }),
    );
    return clipId;
  }

  function deleteClip(trackId, clipId) {
    if (isPlaying) {
      engineRef.current.pause();
      setIsPlaying(false);
    }
    buffersRef.current.delete(clipId);
    setTracks((prev) =>
      prev.map((t) => (t.id === trackId ? { ...t, clips: t.clips.filter((c) => c.id !== clipId) } : t)),
    );
  }

  // ---------- Transport ----------
  function handlePlay() {
    const engine = engineRef.current;
    engine.stopPreview();
    setPreviewId(null);
    if (isPlaying) {
      const pos = engine.pause();
      setPosition(pos);
      setIsPlaying(false);
      return;
    }
    const from = position >= projectEnd - 0.05 ? 0 : position;
    engine.play(tracks, buffersRef.current, from, {
      loop,
      projectEnd,
      onEnded: () => {
        setIsPlaying(false);
        setPosition(0);
      },
    });
    setIsPlaying(true);
    setPosition(from);
  }
  playRef.current = handlePlay;

  function handleStop() {
    engineRef.current.stop();
    setIsPlaying(false);
    setPosition(0);
  }

  function seekTo(t) {
    const clamped = Math.max(0, Math.min(projectEnd, t));
    if (isPlaying) {
      engineRef.current.play(tracks, buffersRef.current, clamped, {
        loop,
        projectEnd,
        onEnded: () => {
          setIsPlaying(false);
          setPosition(0);
        },
      });
    }
    setPosition(clamped);
  }

  function seekRuler(e) {
    const rect = innerRef.current.getBoundingClientRect();
    seekTo((e.clientX - rect.left) / PX_PER_SEC);
  }

  // ---------- Import ----------
  async function importFiles(fileList, targetTrackId, atTime) {
    const files = Array.from(fileList || []).filter(
      (f) => /audio\//.test(f.type) || /\.(mp3|wav|ogg|m4a|flac|aac|webm|opus)$/i.test(f.name),
    );
    if (!files.length) {
      setMessage({ type: 'error', text: 'No audio files there — drop an MP3 or WAV.' });
      return;
    }
    const engine = engineRef.current;
    for (const file of files) {
      try {
        const buffer = await engine.decodeFile(file);
        const name = file.name.replace(/\.[^.]+$/, '');
        const libItem = { id: uid(), name, duration: buffer.duration, favorite: false, blob: file };
        libBuffersRef.current.set(libItem.id, buffer);
        setLibrary((prev) => [libItem, ...prev]);
        addClipToTrack(targetTrackId || (selectedTrack && selectedTrack.id), {
          name,
          buffer,
          blob: file,
          start: atTime,
        });
      } catch (err) {
        setMessage({ type: 'error', text: `Could not open ${file.name} — try an MP3 or WAV file.` });
      }
    }
  }

  function handleDrop(e) {
    e.preventDefault();
    const inner = innerRef.current;
    const lanes = lanesRef.current;
    let atTime = null;
    let targetTrackId = null;
    if (inner && lanes) {
      const rect = inner.getBoundingClientRect();
      atTime = Math.max(0, (e.clientX - rect.left) / PX_PER_SEC);
      const lanesRect = lanes.getBoundingClientRect();
      const idx = Math.max(0, Math.min(tracks.length - 1, Math.floor((e.clientY - lanesRect.top) / 84)));
      targetTrackId = tracks[idx] ? tracks[idx].id : null;
    }
    importFiles(e.dataTransfer.files, targetTrackId, atTime);
  }

  // ---------- Recording ----------
  async function toggleRecord(trackId) {
    if (recording) {
      await stopRecording();
      return;
    }
    try {
      const startPos = isPlaying ? engineRef.current.getPosition() : position;
      const rec = await startRecording((level) => {
        if (meterFillRef.current) meterFillRef.current.style.width = `${Math.round(level * 100)}%`;
      });
      recordRef.current = rec;
      setRecElapsed(0);
      setRecording({ trackId, startPos, startedAt: Date.now() });
      setMessage(null);
    } catch (err) {
      setMessage({
        type: 'error',
        text: 'Microphone unavailable — allow mic access in your browser and try again. (' + (err && err.message ? err.message : 'no mic') + ')',
      });
    }
  }

  async function stopRecording() {
    const rec = recordRef.current;
    const recState = recording;
    if (!rec || !recState) return;
    setRecording(null);
    recordRef.current = null;
    try {
      const { blob } = await rec.stop();
      const buffer = await engineRef.current.decodeBlob(blob);
      if (buffer.duration < 0.1) {
        setMessage({ type: 'error', text: 'That take was too short — nothing saved.' });
        return;
      }
      const track = tracks.find((t) => t.id === recState.trackId);
      const takeNum = (track ? track.clips.filter((c) => c.name.startsWith('Take')).length : 0) + 1;
      addClipToTrack(recState.trackId, {
        name: `Take ${takeNum}`,
        buffer,
        blob,
        start: recState.startPos,
      });
      setMessage({ type: 'ok', text: `Take ${takeNum} saved to ${track ? track.name : 'track'}.` });
    } catch (e) {
      setMessage({ type: 'error', text: 'Could not save that take: ' + e.message });
    }
  }

  // ---------- Save / export ----------
  async function saveNow() {
    try {
      const project = {
        version: 1,
        savedAt: Date.now(),
        master: { volume: masterVol, muted: masterMuted, loop },
        tracks,
        library,
      };
      await saveProject(project);
      setSaveNote('Saved ' + new Date().toLocaleTimeString());
      if (authRef.current.token) {
        const synced = await pushToCloud(project);
        setMessage({
          type: 'ok',
          text: synced
            ? 'Project saved on this device and synced to your Tap In cloud.'
            : 'Project saved on this device. (Cloud sync failed — your local copy is safe.)',
        });
      } else {
        setMessage({ type: 'ok', text: 'Project saved on this device.' });
      }
    } catch (e) {
      setMessage({ type: 'error', text: 'Save failed: ' + e.message });
    }
  }

  async function exportMix() {
    if (exporting) return;
    const hasAudio = tracks.some((t) => t.clips.length > 0);
    if (!hasAudio) {
      setMessage({ type: 'error', text: 'Nothing to export yet — record or import some audio first.' });
      return;
    }
    setExporting(true);
    try {
      const engine = engineRef.current;
      engine.ensure();
      const rendered = await engine.renderMixdown(tracks, buffersRef.current, projectEnd);
      const wav = encodeWAV(rendered);
      const url = URL.createObjectURL(wav);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'bangas-only-mixdown.wav';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 8000);
      setMessage({ type: 'ok', text: 'Mixdown exported as WAV — check your downloads.' });
    } catch (e) {
      setMessage({ type: 'error', text: 'Export failed: ' + e.message });
    } finally {
      setExporting(false);
    }
  }

  // ---------- Beat library ----------
  function togglePreview(beat) {
    const engine = engineRef.current;
    if (previewId === beat.id) {
      engine.stopPreview();
      setPreviewId(null);
      return;
    }
    const buffer = libBuffersRef.current.get(beat.id);
    if (!buffer) return;
    engine.preview(buffer);
    setPreviewId(beat.id);
  }

  function addBeatToTrack(beat) {
    const buffer = libBuffersRef.current.get(beat.id);
    if (!buffer || !selectedTrack) return;
    addClipToTrack(selectedTrack.id, { name: beat.name, buffer, blob: beat.blob, start: null });
    setMessage({ type: 'ok', text: `${beat.name} added to ${selectedTrack.name}.` });
  }

  const filteredBeats = library.filter((b) =>
    b.name.toLowerCase().includes(search.trim().toLowerCase()),
  );

  const rulerTicks = [];
  for (let s = 0; s <= Math.ceil(projectEnd); s++) {
    rulerTicks.push(
      <div key={s} className="ruler-tick" style={{ left: s * PX_PER_SEC }}>
        {s % 5 === 0 ? fmtTime(s) : ''}
      </div>,
    );
  }

  return (
    <div className="app">
      <header className="app-header">
        <div className="brand">
          <h1>
            Bangas<span>-Only</span>
          </h1>
          <p>Create Nothing But Bangas</p>
        </div>
        <div className="header-actions">
          <button className="btn" onClick={() => fileInputRef.current && fileInputRef.current.click()}>
            <Upload size={15} /> Import audio
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="audio/*,.mp3,.wav,.ogg,.m4a,.flac,.aac,.webm,.opus"
            multiple
            style={{ display: 'none' }}
            onChange={(e) => {
              importFiles(e.target.files, null, null);
              e.target.value = '';
            }}
          />
          <button className="btn" onClick={saveNow}>
            <Save size={15} /> Save
          </button>
          <button className="btn btn-gold" onClick={exportMix} disabled={exporting}>
            <Download size={15} /> {exporting ? 'Rendering…' : 'Export mixdown'}
          </button>
          <div className="master-box">
            {masterMuted ? <VolumeX size={15} /> : <Volume2 size={15} />}
            <input
              type="range"
              min="0"
              max="1"
              step="0.01"
              value={masterVol}
              onChange={(e) => setMasterVol(parseFloat(e.target.value))}
              aria-label="Master volume"
            />
            <button
              className={`icon-btn ${masterMuted ? 'on-mute' : ''}`}
              onClick={() => setMasterMuted((m) => !m)}
              title={masterMuted ? 'Unmute master' : 'Mute master'}
            >
              {masterMuted ? <VolumeX size={14} /> : <Volume2 size={14} />}
            </button>
          </div>
        </div>
      </header>

      <div className="trifecta-bar">
        <nav className="trifecta-links" aria-label="Trifecta apps">
          <a href={TAPIN_WEB_BASE} target="_blank" rel="noreferrer">Tap In</a>
          <a href={MERCH_URL} target="_blank" rel="noreferrer">Dolo45 Merch</a>
        </nav>
        <div className="auth-box">
          {user ? (
            <>
              <span className="auth-status">Signed in as {user}</span>
              <button className="btn" onClick={signOut}>Sign out</button>
            </>
          ) : (
            <a className="btn btn-gold" href={CONNECT_URL}>Sign in with Tap In</a>
          )}
        </div>
      </div>

      <div className="transport">
        <button
          className="transport-btn primary"
          onClick={handlePlay}
          title={isPlaying ? 'Pause (Space)' : 'Play (Space)'}
        >
          {isPlaying ? <Pause size={22} /> : <Play size={22} />}
        </button>
        <button className="transport-btn" onClick={handleStop} title="Stop">
          <Square size={18} />
        </button>
        <button
          className={`loop-toggle ${loop ? 'active' : ''}`}
          onClick={() => setLoop((l) => !l)}
          title="Loop the whole project"
        >
          <Repeat size={15} /> Loop
        </button>
        <div className="time-display">
          <span ref={timeRef}>0:00.0</span>
        </div>
        {recording && (
          <span className="transport-label" style={{ color: '#e05252', fontWeight: 700 }}>
            ● REC {fmtTimeFull(recElapsed)}
          </span>
        )}
        <span className="transport-label">Space = play / pause · Click the ruler to seek · Drag clips to move them</span>
        <span className="save-note">{saveNote}</span>
      </div>

      {message && (
        <div className={`message ${message.type}`}>
          <span>{message.text}</span>
          <button onClick={() => setMessage(null)} aria-label="Dismiss">
            <X size={15} />
          </button>
        </div>
      )}

      <div className="studio">
        <div className="studio-toolbar">
          <button className="btn" onClick={addTrack}>
            <Plus size={15} /> Add track
          </button>
          <span className="hint">
            Drop beats or stems anywhere on the timeline, or hit the mic on a track to record vocals.
          </span>
        </div>

        <div
          className="timeline-shell"
          onDragOver={(e) => e.preventDefault()}
          onDrop={handleDrop}
        >
          <div className="track-headers">
            <div className="ruler-spacer" />
            {tracks.map((t) => (
              <TrackCard
                key={t.id}
                track={t}
                selected={selectedTrackId === t.id || (!selectedTrackId && tracks[0] === t)}
                onSelect={() => setSelectedTrackId(t.id)}
                onUpdate={(patch) => updateTrack(t.id, patch)}
                onDelete={() => deleteTrack(t.id)}
                onRecord={() => toggleRecord(t.id)}
                isRecording={recording && recording.trackId === t.id}
                meterRef={recording && recording.trackId === t.id ? meterFillRef : null}
              />
            ))}
          </div>

          <div className="timeline-scroll">
            <div
              className="timeline-inner"
              ref={innerRef}
              style={{ width: projectEnd * PX_PER_SEC }}
            >
              <div className="ruler" onPointerDown={seekRuler}>
                {rulerTicks}
              </div>
              <div className="lanes" ref={lanesRef}>
                {tracks.map((t) => (
                  <div
                    key={t.id}
                    className={`lane ${selectedTrack && selectedTrack.id === t.id ? 'selected' : ''}`}
                    onPointerDown={() => setSelectedTrackId(t.id)}
                  >
                    {t.clips.length === 0 && (
                      <div style={{ position: 'absolute', left: 10, top: 30, fontSize: 12, color: 'var(--muted)' }}>
                        Drop audio here or record
                      </div>
                    )}
                    {t.clips.map((clip) => {
                      const buffer = buffersRef.current.get(clip.id);
                      return (
                        <div
                          key={`${clip.id}-${buffersVersion}`}
                          className="clip"
                          style={{
                            left: clip.start * PX_PER_SEC,
                            width: Math.max(28, clip.duration * PX_PER_SEC),
                            background: clip.color,
                          }}
                          onPointerDown={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            setSelectedTrackId(t.id);
                            setDrag({ clipId: clip.id, trackId: t.id, startX: e.clientX, origStart: clip.start });
                          }}
                          title={`${clip.name} · ${fmtTime(clip.duration)} · drag to move`}
                        >
                          <div className="clip-name">
                            <span>{clip.name}</span>
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                deleteClip(t.id, clip.id);
                              }}
                              title="Delete clip"
                            >
                              ×
                            </button>
                          </div>
                          {buffer ? (
                            <Waveform buffer={buffer} color="rgba(0,0,0,0.55)" height={44} />
                          ) : (
                            <div style={{ flex: 1 }} />
                          )}
                        </div>
                      );
                    })}
                  </div>
                ))}
                <div className="playhead" ref={playheadRef} style={{ left: 0 }} />
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="panels">
        <section className="panel">
          <h2>
            <Music size={16} /> Mixer
            <span className="sub">live faders — they work while it plays</span>
          </h2>
          <div className="mixer">
            {tracks.map((t) => (
              <MixerStrip
                key={t.id}
                name={t.name}
                color={t.color}
                volume={t.volume}
                pan={t.pan}
                mute={t.mute}
                solo={t.solo}
                onVolume={(v) => updateTrack(t.id, { volume: v })}
                onPan={(p) => updateTrack(t.id, { pan: p })}
                onMute={() => updateTrack(t.id, { mute: !t.mute })}
                onSolo={() => updateTrack(t.id, { solo: !t.solo })}
              />
            ))}
            <div className="strip master">
              <div className="strip-name">MASTER</div>
              <input
                type="range"
                className="fader"
                min="0"
                max="1"
                step="0.01"
                value={masterVol}
                onChange={(e) => setMasterVol(parseFloat(e.target.value))}
                aria-label="Master volume"
              />
              <div className="level">{Math.round(masterVol * 100)}%</div>
              <div className="ms-row">
                <button
                  className={`icon-btn ${masterMuted ? 'on-mute' : ''}`}
                  onClick={() => setMasterMuted((m) => !m)}
                  title={masterMuted ? 'Unmute master' : 'Mute master'}
                >
                  {masterMuted ? <VolumeX size={14} /> : <Volume2 size={14} />}
                </button>
              </div>
            </div>
          </div>
        </section>

        <section className="panel">
          <h2>
            <Music size={16} /> Beat Library
            <span className="sub">every beat you import lives here</span>
          </h2>
          <div className="library-search">
            <Search size={15} color="#9a958a" />
            <input
              type="text"
              placeholder="Search beats…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          {library.length === 0 ? (
            <p className="empty-note">
              No beats yet. Import an MP3 or WAV up top, or drop a beat file right onto the
              timeline — it will show up here and you can add it to any track.
            </p>
          ) : filteredBeats.length === 0 ? (
            <p className="empty-note">Nothing matches “{search}”.</p>
          ) : (
            <div className="beat-list">
              {filteredBeats.map((b) => (
                <div key={b.id} className="beat-row">
                  <button
                    className="icon-btn"
                    onClick={() => togglePreview(b)}
                    title={previewId === b.id ? 'Stop preview' : 'Preview beat'}
                  >
                    {previewId === b.id ? <Square size={13} /> : <Play size={13} />}
                  </button>
                  <div className="beat-info">
                    <div className="beat-name">{b.name}</div>
                    <div className="beat-meta">{fmtTime(b.duration)}</div>
                  </div>
                  <button
                    className={`star-btn ${b.favorite ? 'fav' : ''}`}
                    onClick={() =>
                      setLibrary((prev) =>
                        prev.map((x) => (x.id === b.id ? { ...x, favorite: !x.favorite } : x)),
                      )
                    }
                    title={b.favorite ? 'Unfavorite' : 'Favorite'}
                  >
                    <Star size={16} fill={b.favorite ? '#d4af37' : 'none'} />
                  </button>
                  <button className="btn" onClick={() => addBeatToTrack(b)}>
                    Add to track
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

function TrackCard({ track, selected, onSelect, onUpdate, onDelete, onRecord, isRecording, meterRef }) {
  return (
    <div className={`track-card ${selected ? 'selected' : ''}`} onClick={onSelect}>
      <div className="row">
        <span className="color-dot" style={{ background: track.color }} />
        <input
          type="text"
          value={track.name}
          onChange={(e) => onUpdate({ name: e.target.value })}
          onClick={(e) => e.stopPropagation()}
          aria-label="Track name"
        />
        <button
          className={`icon-btn ${isRecording ? 'on-rec' : ''}`}
          onClick={(e) => {
            e.stopPropagation();
            onRecord();
          }}
          title={isRecording ? 'Stop recording' : 'Record vocals on this track'}
        >
          <Mic size={14} />
        </button>
        <button
          className="icon-btn danger"
          onClick={(e) => {
            e.stopPropagation();
            onDelete();
          }}
          title="Delete track"
        >
          <Trash2 size={14} />
        </button>
      </div>
      <div className="row">
        <button
          className={`icon-btn ${track.mute ? 'on-mute' : ''}`}
          onClick={(e) => {
            e.stopPropagation();
            onUpdate({ mute: !track.mute });
          }}
          title="Mute"
        >
          M
        </button>
        <button
          className={`icon-btn ${track.solo ? 'on-solo' : ''}`}
          onClick={(e) => {
            e.stopPropagation();
            onUpdate({ solo: !track.solo });
          }}
          title="Solo"
        >
          S
        </button>
        <div className="mini-slider" style={{ flex: 1 }}>
          <span>VOL</span>
          <input
            type="range"
            min="0"
            max="1"
            step="0.01"
            value={track.volume}
            onChange={(e) => onUpdate({ volume: parseFloat(e.target.value) })}
            aria-label="Track volume"
          />
        </div>
      </div>
      <div className="row">
        <div className="mini-slider" style={{ flex: 1 }}>
          <span>L</span>
          <input
            type="range"
            min="-1"
            max="1"
            step="0.01"
            value={track.pan}
            onChange={(e) => onUpdate({ pan: parseFloat(e.target.value) })}
            aria-label="Track pan"
          />
          <span>R</span>
        </div>
      </div>
      {isRecording && (
        <div className="rec-meter">
          <div ref={meterRef} />
        </div>
      )}
    </div>
  );
}

function MixerStrip({ name, color, volume, pan, mute, solo, onVolume, onPan, onMute, onSolo }) {
  return (
    <div className="strip">
      <div className="strip-name" style={{ color }}>
        {name}
      </div>
      <input
        type="range"
        className="fader"
        min="0"
        max="1"
        step="0.01"
        value={volume}
        onChange={(e) => onVolume(parseFloat(e.target.value))}
        aria-label={`${name} volume`}
      />
      <div className="level">{Math.round(volume * 100)}%</div>
      <div className="pan-row">
        <span>L</span>
        <input
          type="range"
          min="-1"
          max="1"
          step="0.01"
          value={pan}
          onChange={(e) => onPan(parseFloat(e.target.value))}
          aria-label={`${name} pan`}
        />
        <span>R</span>
      </div>
      <div className="ms-row">
        <button className={`icon-btn ${mute ? 'on-mute' : ''}`} onClick={onMute} title="Mute">
          M
        </button>
        <button className={`icon-btn ${solo ? 'on-solo' : ''}`} onClick={onSolo} title="Solo">
          S
        </button>
      </div>
    </div>
  );
}
