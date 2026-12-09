// Project persistence in IndexedDB. Audio blobs are stored alongside
// track/clip metadata so a project survives reload.
//
// Multi-song layout (Step 4): each song lives under its own key
// `song:<name>`, the `songs` key holds the index (array of names), and
// `current` is the last-opened song pointer for backward compatibility.
// The single project saved before multi-song support becomes song #1
// automatically ("Bangas Only Project") — no migration script, no data
// loss: the first listSongs() call seeds the index from `current`.

const DB_NAME = 'bangas-only';
const STORE = 'projects';
const SONGS_KEY = 'songs';
const CURRENT_KEY = 'current';

export const DEFAULT_SONG_NAME = 'Bangas Only Project';

function songKey(name) {
  return `song:${name}`;
}

function normalizeName(name) {
  return (name || '').trim() || DEFAULT_SONG_NAME;
}

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txGet(db, key) {
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE, 'readonly').objectStore(STORE).get(key);
    req.onsuccess = () => resolve(req.result === undefined ? null : req.result);
    req.onerror = () => reject(req.error);
  });
}

function txPut(db, key, value) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function txDelete(db, key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// Save a song under its own key AND move the `current` pointer to it.
// `data.name` decides the song name (defaults to "Bangas Only Project").
export async function saveProject(data) {
  const db = await openDB();
  const name = normalizeName(data && data.name);
  const stamped = { ...data, name };
  await txPut(db, CURRENT_KEY, stamped);
  await txPut(db, songKey(name), stamped);
  let index = await txGet(db, SONGS_KEY);
  if (!Array.isArray(index)) index = [];
  if (!index.includes(name)) {
    await txPut(db, SONGS_KEY, [...index, name]);
  }
}

// Load the last-opened song (the `current` pointer). Unchanged behavior
// for callers that only ever had one project.
export async function loadProject() {
  const db = await openDB();
  return txGet(db, CURRENT_KEY);
}

export async function loadSong(name) {
  const db = await openDB();
  return txGet(db, songKey(normalizeName(name)));
}

// List song names. Seeds the index from `current` on first call so the
// pre-multi-song project shows up as song #1 with nothing lost.
export async function listSongs() {
  const db = await openDB();
  let index = await txGet(db, SONGS_KEY);
  if (!Array.isArray(index) || !index.length) {
    const current = await txGet(db, CURRENT_KEY);
    if (current) {
      const name = normalizeName(current.name);
      index = [name];
      await txPut(db, songKey(name), { ...current, name });
      await txPut(db, SONGS_KEY, index);
    } else {
      index = [];
    }
  }
  return index;
}

export async function deleteSong(name) {
  const db = await openDB();
  const target = normalizeName(name);
  await txDelete(db, songKey(target));
  let index = await txGet(db, SONGS_KEY);
  if (!Array.isArray(index)) index = [];
  const remaining = index.filter((n) => n !== target);
  await txPut(db, SONGS_KEY, remaining);
  // If the deleted song was the last-opened one, point `current` at the
  // next song (or clear it when none are left).
  const current = await txGet(db, CURRENT_KEY);
  if (current && normalizeName(current.name) === target) {
    if (remaining.length) {
      const next = await txGet(db, songKey(remaining[0]));
      if (next) await txPut(db, CURRENT_KEY, next);
      else await txDelete(db, CURRENT_KEY);
    } else {
      await txDelete(db, CURRENT_KEY);
    }
  }
  return remaining;
}

export async function renameSong(oldName, newName) {
  const db = await openDB();
  const from = normalizeName(oldName);
  const to = normalizeName(newName);
  if (from === to) return false;
  const data = await txGet(db, songKey(from));
  if (!data) return false;
  const renamed = { ...data, name: to, savedAt: Date.now() };
  await txPut(db, songKey(to), renamed);
  await txDelete(db, songKey(from));
  let index = await txGet(db, SONGS_KEY);
  if (!Array.isArray(index)) index = [];
  await txPut(
    db,
    SONGS_KEY,
    index.map((n) => (n === from ? to : n)),
  );
  const current = await txGet(db, CURRENT_KEY);
  if (current && normalizeName(current.name) === from) {
    await txPut(db, CURRENT_KEY, renamed);
  }
  return true;
}
