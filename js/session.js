// Keeps a copy of the open workspaces (and their FCS files) in this browser's IndexedDB so a refresh or a
// closed tab does not lose the analysis (as in Thistle Notebook). The data stays on this device; .tflow files
// remain the way to keep and share work. Files are stored once each and shared by later saves.
const DB = 'thistle-flow-session', VER = 1;
let dbp = null;

function db() {
  return dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open(DB, VER);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
      if (!d.objectStoreNames.contains('files')) d.createObjectStore('files');
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => { dbp = null; rej(r.error); };
  });
}
const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const done = t => new Promise((res, rej) => { t.oncomplete = res; t.onerror = () => rej(t.error); t.onabort = () => rej(t.error || new Error('storage aborted')); });

export const sessionSupported = () => { try { return typeof indexedDB !== 'undefined' && !!indexedDB; } catch { return false; } };

export function openSessionChannel() {
  try { return typeof BroadcastChannel === 'function' ? new BroadcastChannel(DB) : null; }
  catch { return null; } // A browser can expose the API but deny messaging for this page.
}

// meta: { workspaces: [{ data, files: [{ key, name, sampleKeys }], dirty }], active, savedAt, appVersion }
// sources holds every file referenced by meta. Check what is already stored in this transaction because
// another browser tab may have removed a file since this tab last kept its workspace.
export async function writeSession(meta, sources) {
  const t = (await db()).transaction(['kv', 'files'], 'readwrite');
  const fs = t.objectStore('files');
  const keys = new Set(await req(fs.getAllKeys()));
  for (const [k, v] of sources) if (!keys.has(k)) fs.put(v, k);
  for (const k of keys) if (!sources.has(k)) fs.delete(k);
  t.objectStore('kv').put(meta, 'session');
  return done(t);
}

// Returns { meta, files: Map key -> Uint8Array } or null when nothing is kept.
export async function readSession() {
  const t = (await db()).transaction(['kv', 'files']);
  const meta = await req(t.objectStore('kv').get('session'));
  if (!meta?.workspaces?.length) return null;
  const fs = t.objectStore('files');
  const keys = new Set(meta.workspaces.flatMap(w => w.files.map(f => f.key)));
  const entries = await Promise.all([...keys].map(async k => [k, await req(fs.get(k))]));
  return { meta, files: new Map(entries.filter(([, bytes]) => bytes)) };
}

export async function clearSession() {
  const t = (await db()).transaction(['kv', 'files'], 'readwrite');
  t.objectStore('kv').clear(); t.objectStore('files').clear();
  return done(t);
}
