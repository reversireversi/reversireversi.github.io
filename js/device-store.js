// Small IndexedDB key-value store for large data kept on this device only
// (the opened book and its Umigame numbers). Nothing here is ever uploaded.
// Every call resolves to undefined/false instead of throwing when storage is unavailable
// (private browsing, storage blocked or full).

const DB_NAME = 'reversi-trainer';
const STORE = 'files';
let dbPromise = null;

function open() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }).catch((err) => { dbPromise = null; throw err; });
  }
  return dbPromise;
}

function run(mode, fn) {
  return open().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  }));
}

export async function dbGet(key) {
  try { return await run('readonly', (s) => s.get(key)); } catch { return undefined; }
}

// Like dbGet, but tells a missing entry ({ ok: true, value: undefined }) apart from a database
// that could not be read ({ ok: false }).
export async function dbRead(key) {
  try { return { ok: true, value: await run('readonly', (s) => s.get(key)) }; } catch { return { ok: false }; }
}

// Saves a value that changes often without queueing a write for every change: while a write is
// running, only the newest value waits for the next one. onFail() is called when a write fails
// (the value saved before stays as it was). idle() resolves when everything is written.
export function dbWriter(key, onFail) {
  let pending, busy = null;
  const flush = async () => {
    while (pending !== undefined) {
      const v = pending;
      pending = undefined;
      if (!(await dbPut(key, v))) onFail();
    }
    busy = null;
  };
  return {
    write(v) { pending = v; if (!busy) busy = flush(); },
    idle() { return busy || Promise.resolve(); },
  };
}

export async function dbPut(key, value) {
  try { await run('readwrite', (s) => s.put(value, key)); return true; } catch { return false; }
}

export async function dbDelete(key) {
  try { await run('readwrite', (s) => s.delete(key)); return true; } catch { return false; }
}

// Ask the browser not to clear this data when space runs low (granted more readily to
// apps added to the home screen). Harmless if refused.
export async function askPersist() {
  try { return navigator.storage && navigator.storage.persist ? await navigator.storage.persist() : false; } catch { return false; }
}
