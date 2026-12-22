import type { VarEvent } from '../types/telemetry';

const DB_NAME = 'ppv3d_var_db_v1';
const DB_VERSION = 2;
const EVENTS_STORE = 'events';
const VIDEOS_STORE = 'videos';
const MAX_EVENTS = 25;

let memoryEvents: VarEvent[] = [];
const memoryVideos = new Map<string, Blob>();

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(EVENTS_STORE)) {
          db.createObjectStore(EVENTS_STORE, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(VIDEOS_STORE)) {
          db.createObjectStore(VIDEOS_STORE, { keyPath: 'id' });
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
  if (!db) return [...memoryEvents];
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(EVENTS_STORE, 'readonly');
      const req = tx.objectStore(EVENTS_STORE).getAll();
      req.onsuccess = () => {
        const list = Array.isArray(req.result) ? (req.result as VarEvent[]) : [];
        list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        resolve(list.slice(0, MAX_EVENTS));
      };
      req.onerror = () => resolve([...memoryEvents]);
    } catch {
      resolve([...memoryEvents]);
    }
  });
}

export async function saveVarEvents(events: readonly VarEvent[]): Promise<void> {
  const trimmed = events.slice(0, MAX_EVENTS);
  memoryEvents = [...trimmed];
  const db = await openDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(EVENTS_STORE, 'readwrite');
      const store = tx.objectStore(EVENTS_STORE);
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

export async function saveVarEventWithVideo(
  event: VarEvent,
  videoBlob?: Blob | null,
): Promise<void> {
  const stamped: VarEvent = {
    ...event,
    hasVideoBlob: Boolean(videoBlob || event.hasVideoBlob),
  };

  memoryEvents = [stamped, ...memoryEvents.filter((e) => e.id !== stamped.id)].slice(0, MAX_EVENTS);
  if (videoBlob) {
    memoryVideos.set(stamped.id, videoBlob);
  }

  const db = await openDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction([EVENTS_STORE, VIDEOS_STORE], 'readwrite');
      tx.objectStore(EVENTS_STORE).put(stamped);
      if (videoBlob) {
        tx.objectStore(VIDEOS_STORE).put({
          id: stamped.id,
          blob: videoBlob,
          createdAt: stamped.createdAt,
        });
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function loadVarVideoBlob(eventId: string): Promise<Blob | null> {
  const mem = memoryVideos.get(eventId);
  if (mem) return mem;

  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(VIDEOS_STORE, 'readonly');
      const req = tx.objectStore(VIDEOS_STORE).get(eventId);
      req.onsuccess = () => {
        const rec = req.result as { blob?: Blob } | undefined;
        resolve(rec?.blob instanceof Blob ? rec.blob : null);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function deleteVarEventAndVideo(eventId: string): Promise<void> {
  memoryEvents = memoryEvents.filter((e) => e.id !== eventId);
  memoryVideos.delete(eventId);

  const db = await openDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction([EVENTS_STORE, VIDEOS_STORE], 'readwrite');
      tx.objectStore(EVENTS_STORE).delete(eventId);
      tx.objectStore(VIDEOS_STORE).delete(eventId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function clearVarEventsStore(): Promise<void> {
  memoryEvents = [];
  memoryVideos.clear();

  const db = await openDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction([EVENTS_STORE, VIDEOS_STORE], 'readwrite');
      tx.objectStore(EVENTS_STORE).clear();
      tx.objectStore(VIDEOS_STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}
