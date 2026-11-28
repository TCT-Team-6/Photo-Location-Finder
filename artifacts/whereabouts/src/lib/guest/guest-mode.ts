import { createGuestApi, type GuestApi } from './guest-api';
import { indexedDbGuestStorage, type GuestStorage } from './guest-store';

/** Remembers that this browser chose guest mode, so a reload resumes the guest session. */
const FLAG = 'whereabouts-guest-session';

export function guestSessionFlag(): boolean {
  try { return localStorage.getItem(FLAG) === '1'; } catch { return false; }
}
function setGuestSessionFlag(on: boolean) {
  try { if (on) localStorage.setItem(FLAG, '1'); else localStorage.removeItem(FLAG); } catch { /* storage unavailable */ }
}

let active: { api: GuestApi; nativeFetch: typeof fetch; urls: Map<string, string> } | null = null;
const storage: GuestStorage = indexedDbGuestStorage();
/** On-device guest storage, also read after sign-in to offer moving guest work into the account. */
export function guestStorage(): GuestStorage { return storage; }

export function isGuestActive(): boolean {
  return active !== null;
}

/** Sync URL for media saved on this device, or undefined when not in guest mode. */
export function guestMediaUrl(objectPath: string): string | undefined {
  return active?.urls.get(objectPath);
}
export function guestInvestigationMediaUrl(id: string): string | undefined {
  const path = active?.api.objectPathForInvestigation(id);
  return path ? guestMediaUrl(path) : undefined;
}

/**
 * Routes the app's API traffic to on-device storage. The app keeps calling its normal API;
 * this layer answers from the browser and forwards only analysis work to the guest endpoints.
 */
export async function startGuestSession(): Promise<void> {
  if (active) return;
  const nativeFetch = window.fetch.bind(window);
  const urls = new Map<string, string>();
  const api = await createGuestApi({
    storage,
    // Keep default credentials: hosting proxies may need their own cookies. Guest routes ignore account sessions.
    server: (path, init) => nativeFetch(path, init),
    onBlobAdded: (path, blob) => { const old = urls.get(path); if (old) URL.revokeObjectURL(old); urls.set(path, URL.createObjectURL(blob)); },
    onBlobRemoved: (path) => { const old = urls.get(path); if (old) URL.revokeObjectURL(old); urls.delete(path); },
  });
  for (const path of await storage.listBlobPaths()) {
    const blob = await storage.getBlob(path);
    if (blob) urls.set(path, URL.createObjectURL(blob));
  }
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = typeof Request !== 'undefined' && input instanceof Request ? input : null;
    const url = new URL(request ? request.url : String(input), window.location.href);
    if (url.origin === window.location.origin) {
      const method = init?.method ?? request?.method ?? 'GET';
      const body = init?.body ?? (request && !['GET', 'HEAD'].includes(request.method) ? await request.clone().blob() : undefined);
      const handled = await api.handle(method, url, { ...init, body });
      if (handled) return handled;
    }
    return nativeFetch(input, init);
  };
  active = { api, nativeFetch, urls };
  setGuestSessionFlag(true);
  // Ask the browser not to evict guest data under storage pressure.
  void navigator.storage?.persist?.().catch(() => undefined);
}

/** Leaves guest mode. Guest records stay on this device unless `deleteData` is set. */
export async function endGuestSession({ deleteData = false } = {}): Promise<void> {
  if (active) {
    window.fetch = active.nativeFetch;
    for (const url of active.urls.values()) URL.revokeObjectURL(url);
    active = null;
  }
  setGuestSessionFlag(false);
  if (deleteData) await storage.clear();
}
