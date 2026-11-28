import type { Investigation } from '@workspace/api-client-react';

/** A saved investigation plus the on-device media it was made from. */
export type GuestInvestigation = Investigation & { objectPath: string; clientRequestId: string };
export type GuestLead = { id: string; clientRequestId: string; data: Record<string, unknown>; reviewStatus: string; createdAt: string };
export type GuestCase = { id: string; clientRequestId: string; data: Record<string, unknown>; createdAt: string; updatedAt: string; leads: GuestLead[] };
export type GuestState = { version: 1; owner: string; investigations: GuestInvestigation[]; cases: GuestCase[] };

/** Where guest records live. Everything stays in this browser; nothing is sent to the database. */
export interface GuestStorage {
  loadState(): Promise<GuestState | null>;
  saveState(state: GuestState): Promise<void>;
  putBlob(path: string, blob: Blob): Promise<void>;
  getBlob(path: string): Promise<Blob | undefined>;
  deleteBlob(path: string): Promise<void>;
  listBlobPaths(): Promise<string[]>;
  clear(): Promise<void>;
}

export function emptyGuestState(owner: string = crypto.randomUUID()): GuestState {
  return { version: 1, owner, investigations: [], cases: [] };
}

const DB_NAME = 'whereabouts-guest';
const RECORDS = 'records';
const BLOBS = 'blobs';
const STATE_KEY = 'state';

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Browser storage request failed.'));
  });
}

function openDatabase(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') return Promise.reject(new Error('This browser cannot store guest data. Sign in to save your work.'));
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB_NAME, 1);
    open.onupgradeneeded = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains(RECORDS)) db.createObjectStore(RECORDS);
      if (!db.objectStoreNames.contains(BLOBS)) db.createObjectStore(BLOBS);
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error ?? new Error('Browser storage is unavailable. Private browsing can block it; sign in to save your work.'));
  });
}

/** IndexedDB-backed storage: holds hundreds of megabytes, including the photos themselves. */
export function indexedDbGuestStorage(): GuestStorage {
  let dbPromise: Promise<IDBDatabase> | null = null;
  const db = () => (dbPromise ??= openDatabase());
  const store = async (name: string, mode: IDBTransactionMode) => (await db()).transaction(name, mode).objectStore(name);
  const write = async (name: string, fn: (s: IDBObjectStore) => IDBRequest) => {
    const tx = (await db()).transaction(name, 'readwrite');
    fn(tx.objectStore(name));
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Browser storage is full or unavailable.'));
      tx.onabort = () => reject(tx.error ?? new Error('Browser storage is full or unavailable.'));
    });
  };
  return {
    loadState: async () => (await request((await store(RECORDS, 'readonly')).get(STATE_KEY))) as GuestState | undefined ?? null,
    saveState: (state) => write(RECORDS, (s) => s.put(state, STATE_KEY)),
    putBlob: (path, blob) => write(BLOBS, (s) => s.put(blob, path)),
    getBlob: async (path) => (await request((await store(BLOBS, 'readonly')).get(path))) as Blob | undefined,
    deleteBlob: (path) => write(BLOBS, (s) => s.delete(path)),
    listBlobPaths: async () => (await request((await store(BLOBS, 'readonly')).getAllKeys())).map(String),
    clear: async () => { await write(RECORDS, (s) => s.clear()); await write(BLOBS, (s) => s.clear()); },
  };
}

/** Non-persistent storage for tests. */
export function memoryGuestStorage(): GuestStorage & { blobs: Map<string, Blob> } {
  let state: GuestState | null = null;
  const blobs = new Map<string, Blob>();
  return {
    blobs,
    loadState: async () => (state ? structuredClone(state) : null),
    saveState: async (next) => { state = structuredClone(next); },
    putBlob: async (path, blob) => { blobs.set(path, blob); },
    getBlob: async (path) => blobs.get(path),
    deleteBlob: async (path) => { blobs.delete(path); },
    listBlobPaths: async () => [...blobs.keys()],
    clear: async () => { state = null; blobs.clear(); },
  };
}
