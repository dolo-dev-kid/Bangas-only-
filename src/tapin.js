// Tap In auth + cloud project sync for Bangas-Only.
//
// Shared "trifecta" contract with the Tap In backend — do not rename or
// reshape the endpoints, keys, or payload fields below:
//   GET  /api/auth/me        Authorization: Bearer <jwt> -> {"username": "<name>"} or 401
//   POST /api/daw/projects   Bearer auth, {"name", "data", "updatedAt"} -> {"ok": true, ...}
//   GET  /api/daw/projects   Bearer auth -> {"projects": [{"name", "data", "updatedAt"}, ...]}
//   DELETE /api/daw/projects/:name  Bearer auth -> {"ok": true, "name": ...} or 404
// The token arrives in the URL fragment from the Tap In authorize page and
// is stored in localStorage under "tapin_token".
//
// Cloud calls go through fetchWithTimeout: a ~15s AbortController timeout
// with one retry on network/abort failures. Render's free tier cold-starts
// can hang a plain fetch forever; a timed-out autosave push must fail
// fast and leave the local copy untouched.
//
// The cloud only ever carries JSON, while a DAW project holds audio Blobs
// (recorded takes + imported beats). serializeProject() converts Blobs to
// base64 data URLs for the wire; deserializeProject() restores them to Blobs
// on the way back. The serialized form is the same project shape the DAW
// already stores in IndexedDB — only the Blobs are encoded.

export const TAPIN_API_BASE = 'https://tap-in-backend-12hv.onrender.com';
export const TAPIN_WEB_BASE = 'https://tap-in-cakt.onrender.com';
export const MERCH_URL = 'https://dolo45-merch.onrender.com';
export const TOKEN_KEY = 'tapin_token';
export const CLOUD_PROJECT_NAME = 'Bangas Only Project';

export const CONNECT_URL =
  'https://tap-in-cakt.onrender.com/connect?app=bangas-only&redirect_uri=https://bangas-only.onrender.com';

// ---------- Token handling ----------

// If the URL fragment carries #token=<jwt> (redirect back from Tap In's
// authorize page), save it and strip the fragment from the address bar.
// Returns the token, or null when no fragment token is present.
export function extractTokenFromHash() {
  if (typeof window === 'undefined' || !window.location.hash) return null;
  const params = new URLSearchParams(window.location.hash.slice(1));
  const token = params.get('token');
  if (!token) return null;
  try {
    localStorage.setItem(TOKEN_KEY, token);
  } catch (e) {
    // Storage unavailable (private mode, etc.) — token still usable this session.
  }
  window.history.replaceState(null, '', window.location.pathname + window.location.search);
  return token;
}

export function getStoredToken() {
  try {
    return localStorage.getItem(TOKEN_KEY) || null;
  } catch (e) {
    return null;
  }
}

export function clearStoredToken() {
  try {
    localStorage.removeItem(TOKEN_KEY);
  } catch (e) {
    /* ignore */
  }
}

// ---------- Tap In API ----------

const CLOUD_TIMEOUT_MS = 15000;

// fetch with a timeout and one retry on network/abort failures only.
// HTTP responses (including 401/404/500) are returned, never retried.
async function fetchWithTimeout(url, options = {}, timeoutMs = CLOUD_TIMEOUT_MS, retries = 1) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } catch (e) {
      lastErr = e;
      if (attempt === retries) throw e;
      // One retry: Render free-tier cold starts can drop the first call.
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

// Validate a token. Returns the username on success, false when the
// token is rejected (401/403 — session expired), null when the backend
// is unreachable. Never logs the token.
export async function validateToken(token) {
  try {
    const res = await fetchWithTimeout(`${TAPIN_API_BASE}/api/auth/me`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.status === 401 || res.status === 403) return false;
    if (!res.ok) return null;
    const body = await res.json();
    return body && typeof body.username === 'string' && body.username ? body.username : null;
  } catch (e) {
    return null;
  }
}

export async function fetchCloudProjects(token) {
  const res = await fetchWithTimeout(`${TAPIN_API_BASE}/api/daw/projects`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    const err = new Error(`Cloud fetch failed: HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  const body = await res.json();
  return Array.isArray(body && body.projects) ? body.projects : [];
}

// Save (upsert) one project to the cloud. `data` is the serialized
// JSON-safe project, `updatedAt` an ISO string. Returns the parsed body.
// Throws on any non-2xx response or network failure — callers must keep
// working locally and never lose the local copy on a cloud failure.
export async function saveProjectToCloud(token, name, data, updatedAt) {
  const res = await fetchWithTimeout(`${TAPIN_API_BASE}/api/daw/projects`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ name, data, updatedAt }),
  });
  if (!res.ok) {
    const err = new Error(`Cloud save failed: HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

// Delete one project from the cloud by name. Throws on any non-2xx
// response (404 when the cloud has no copy — the local delete stands).
export async function deleteCloudProject(token, name) {
  const res = await fetchWithTimeout(
    `${TAPIN_API_BASE}/api/daw/projects/${encodeURIComponent(name)}`,
    {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    },
  );
  if (!res.ok) {
    const err = new Error(`Cloud delete failed: HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

// ---------- Blob <-> base64 serialization ----------

function blobToDataURL(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error('Could not read audio blob'));
    reader.readAsDataURL(blob);
  });
}

async function encodeBlob(blob) {
  if (!blob) return null;
  const dataUrl = await blobToDataURL(blob);
  return { __blob: true, type: blob.type || '', dataUrl };
}

async function decodeBlob(entry) {
  if (!entry || !entry.__blob || typeof entry.dataUrl !== 'string') return null;
  const res = await fetch(entry.dataUrl);
  const blob = await res.blob();
  return entry.type ? new Blob([blob], { type: entry.type }) : blob;
}

// Convert a DAW project (with Blob fields) into a JSON-safe object for the
// cloud. Shape is otherwise identical to what IndexedDB stores.
export async function serializeProject(project) {
  if (!project) return project;
  const tracks = [];
  for (const t of project.tracks || []) {
    const clips = [];
    for (const c of t.clips || []) {
      clips.push({ ...c, blob: c.blob ? await encodeBlob(c.blob) : null });
    }
    tracks.push({ ...t, clips });
  }
  const library = [];
  for (const b of project.library || []) {
    library.push({ ...b, blob: b.blob ? await encodeBlob(b.blob) : null });
  }
  return { ...project, tracks, library };
}

// Restore Blobs from a serialized cloud project. Clips/library entries whose
// audio cannot be decoded come back with blob: null (the load path drops
// undecodable clips, same as it does for local projects).
export async function deserializeProject(data) {
  if (!data) return data;
  const tracks = [];
  for (const t of data.tracks || []) {
    const clips = [];
    for (const c of t.clips || []) {
      let blob = null;
      if (c.blob) {
        try {
          blob = await decodeBlob(c.blob);
        } catch (e) {
          blob = null;
        }
      }
      clips.push({ ...c, blob });
    }
    tracks.push({ ...t, clips });
  }
  const library = [];
  for (const b of data.library || []) {
    let blob = null;
    if (b.blob) {
      try {
        blob = await decodeBlob(b.blob);
      } catch (e) {
        blob = null;
      }
    }
    library.push({ ...b, blob });
  }
  return { ...data, tracks, library };
}

// Compare timestamps for merge: cloud updatedAt may be an ISO string or ms.
export function toMs(ts) {
  if (ts == null) return 0;
  if (typeof ts === 'number') return ts;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : 0;
}
