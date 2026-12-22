import type { VarEvent } from '../types/telemetry';

const DB_NAME = 'ppv3d_var_db_v1';
const STORE_NAME = 'events';
const MAX_EVENTS = 20;

let memoryFallback: VarEvent[] = [];

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function loadVarEvents(): Promise<VarEvent[]> {
  const db = await openDb();
  if (!db) return [...memoryFallback];
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => {
        const list = Array.isArray(req.result) ? (req.result as VarEvent[]) : [];
        list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        resolve(list.slice(0, MAX_EVENTS));
      };
      req.onerror = () => resolve([...memoryFallback]);
    } catch {
      resolve([...memoryFallback]);
    }
  });
}

export async function saveVarEvents(events: readonly VarEvent[]): Promise<void> {
  const trimmed = events.slice(0, MAX_EVENTS);
  memoryFallback = [...trimmed];
  const db = await openDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.clear();
      for (const ev of trimmed) {
        store.put(ev);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function clearVarEventsStore(): Promise<void> {
  memoryFallback = [];
  const db = await openDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}
