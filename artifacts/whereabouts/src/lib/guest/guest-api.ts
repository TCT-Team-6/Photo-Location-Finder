import type { GuestCase, GuestInvestigation, GuestLead, GuestState, GuestStorage } from './guest-store';
import { emptyGuestState } from './guest-store';

/**
 * Answers the app's normal API requests from on-device guest storage, so every screen works
 * unchanged. Only computation (analysis, validation, the AI Guide) goes to the server's
 * stateless guest endpoints; records never reach the database.
 */
export type GuestServerFetch = (path: string, init: RequestInit) => Promise<Response>;
export type GuestApiOptions = {
  storage: GuestStorage;
  server: GuestServerFetch;
  onBlobAdded?: (path: string, blob: Blob) => void;
  onBlobRemoved?: (path: string) => void;
  now?: () => Date;
  makeId?: () => string;
};
export type GuestApi = {
  /** Returns null when the request is not part of the app API and should go to the network. */
  handle(method: string, url: URL, init?: RequestInit): Promise<Response | null>;
  state(): GuestState;
  objectPathForInvestigation(id: string): string | undefined;
};

export const GUEST_UPLOAD_PREFIX = '/__guest-upload/';
const UPLOAD_PATH = /^\/objects\/uploads\/[a-f0-9-]+$/;

class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

function json(status: number, body?: unknown): Response {
  if (status === 204 || body === undefined) return new Response(null, { status });
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

async function readJson(init?: RequestInit): Promise<Record<string, unknown>> {
  const body = init?.body;
  if (body == null) return {};
  try {
    const text = typeof body === 'string' ? body : await new Response(body as BodyInit).text();
    const parsed = text ? JSON.parse(text) : {};
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
  } catch {
    throw new HttpError(400, 'Invalid request.');
  }
}

async function serverJson<T>(server: GuestServerFetch, path: string, body: unknown): Promise<T> {
  const response = await server(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await response.json().catch(() => ({})) as { error?: string };
  if (!response.ok) throw new HttpError(response.status, data.error || 'This could not be completed right now. Please try again.');
  return data as T;
}

function defaultTitle(originalName: string): string {
  const readable = originalName.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
  return (readable || 'Untitled investigation').slice(0, 120);
}

function publicInvestigation(item: GuestInvestigation) {
  const { objectPath: _objectPath, clientRequestId: _clientRequestId, ...rest } = item;
  return rest;
}

function publicCase(item: GuestCase) {
  const leads = [...item.leads].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return {
    ...item.data, id: item.id, createdAt: item.createdAt, updatedAt: item.updatedAt,
    leads: leads.map((lead) => ({ ...lead.data, id: lead.id, reviewStatus: lead.reviewStatus, createdAt: lead.createdAt })),
  };
}

function photoPath(value: unknown): string | undefined {
  const path = value && typeof value === 'object' ? (value as { objectPath?: unknown }).objectPath : undefined;
  return typeof path === 'string' ? path : undefined;
}

/** Packs analysis metadata and media into one body: 4-byte JSON length, JSON, then bytes. */
export async function packAnalysisBody(meta: Record<string, unknown>, media: Blob): Promise<Blob> {
  const metaBytes = new TextEncoder().encode(JSON.stringify(meta));
  const header = new Uint8Array(4);
  new DataView(header.buffer).setUint32(0, metaBytes.length);
  return new Blob([header, metaBytes, media], { type: 'application/octet-stream' });
}

export async function createGuestApi(options: GuestApiOptions): Promise<GuestApi> {
  const { storage, server } = options;
  const now = () => (options.now?.() ?? new Date()).toISOString();
  const makeId = options.makeId ?? (() => crypto.randomUUID());
  let state = (await storage.loadState()) ?? emptyGuestState(makeId());
  await storage.saveState(state);

  // Uploads never attached to a record (for example an abandoned form) are removed on start.
  const referenced = () => new Set([
    ...state.investigations.map((item) => item.objectPath),
    ...state.cases.flatMap((item) => [photoPath(item.data.headshot), ...item.leads.map((lead) => photoPath(lead.data.photo))]),
  ].filter(Boolean) as string[]);
  const inUse = referenced();
  for (const path of await storage.listBlobPaths()) if (!inUse.has(path)) await storage.deleteBlob(path);

  // Serialize writes so concurrent requests cannot overwrite each other's changes.
  let queue: Promise<unknown> = Promise.resolve();
  const commit = <T>(change: (draft: GuestState) => T | Promise<T>): Promise<T> => {
    const run = queue.then(async () => {
      const draft = structuredClone(state);
      const result = await change(draft);
      await storage.saveState(draft);
      state = draft;
      return result;
    });
    queue = run.catch(() => undefined);
    return run;
  };
  const removeBlob = async (path: string | undefined) => {
    if (!path) return;
    await storage.deleteBlob(path);
    options.onBlobRemoved?.(path);
  };
  const requireBlob = async (path: string | undefined, message: string) => {
    if (!path || !UPLOAD_PATH.test(path) || !(await storage.getBlob(path))) throw new HttpError(400, message);
  };
  const findInvestigation = (id: string) => {
    const item = state.investigations.find((entry) => entry.id === id);
    if (!item) throw new HttpError(404, 'Investigation not found.');
    return item;
  };
  const findCase = (id: string) => {
    const item = state.cases.find((entry) => entry.id === id);
    if (!item) throw new HttpError(404, 'Case not found.');
    return item;
  };

  async function analyze(meta: Record<string, unknown>, objectPath: string) {
    const media = await storage.getBlob(objectPath);
    if (!media) throw new HttpError(404, 'This file is no longer saved on this device. Please upload it again.');
    const response = await server('/api/guest/analyze', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: await packAnalysisBody(meta, media) });
    const data = await response.json().catch(() => ({})) as { error?: string; patch?: Partial<GuestInvestigation> };
    if (!response.ok || !data.patch) throw new HttpError(response.status >= 400 ? response.status : 502, data.error || "We couldn't analyze this file. It is still saved on this device; please try again.");
    return data.patch;
  }

  async function route(method: string, url: URL, init?: RequestInit): Promise<Response | null> {
    const path = url.pathname;
    if (method === 'PUT' && path.startsWith(GUEST_UPLOAD_PREFIX)) {
      const id = path.slice(GUEST_UPLOAD_PREFIX.length);
      const objectPath = `/objects/uploads/${id}`;
      if (!UPLOAD_PATH.test(objectPath) || !(init?.body instanceof Blob)) throw new HttpError(400, 'Invalid upload.');
      await storage.putBlob(objectPath, init.body);
      options.onBlobAdded?.(objectPath, init.body);
      return new Response(null, { status: 200 });
    }
    if (!path.startsWith('/api/') || path.startsWith('/api/guest/') || path === '/api/healthz' || path.startsWith('/api/__clerk')) return null;
    const parts = path.slice('/api/'.length).split('/').map(decodeURIComponent);

    if (path === '/api/storage/uploads/request-url' && method === 'POST') {
      const id = makeId();
      return json(200, { uploadURL: `${GUEST_UPLOAD_PREFIX}${id}`, objectPath: `/objects/uploads/${id}` });
    }
    if (parts[0] === 'storage' && parts[1] === 'objects' && method === 'GET') {
      const blob = await storage.getBlob(`/${parts.slice(1).join('/')}`);
      return blob ? new Response(blob, { status: 200, headers: { 'Content-Type': blob.type || 'application/octet-stream' } }) : json(404, { error: 'Photo not found.' });
    }
    if (path === '/api/locator-health' && method === 'GET') {
      const response = await server('/api/guest/locator-health', { method: 'GET' });
      return json(response.status, await response.json().catch(() => ({ video_enabled: false })));
    }

    if (parts[0] === 'investigations') {
      const [, id, sub] = parts;
      if (!id && method === 'GET') {
        const search = url.searchParams.get('query')?.trim().toLocaleLowerCase();
        const rows = [...state.investigations]
          .filter((item) => !search || [item.title, item.originalName, item.context, item.summary].some((value) => value?.toLocaleLowerCase().includes(search)))
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 100);
        return json(200, rows.map(publicInvestigation));
      }
      if (id === 'summary' && !sub && method === 'GET') {
        const sorted = [...state.investigations].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        const today = options.now?.() ?? new Date();
        const monthStart = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1)).toISOString();
        return json(200, { total: sorted.length, thisMonth: sorted.filter((item) => item.createdAt >= monthStart).length, latest: sorted[0] ? publicInvestigation(sorted[0]) : null });
      }
      if (!id && method === 'POST') {
        const body = await readJson(init);
        const objectPath = String(body.objectPath ?? '');
        const clientRequestId = String(body.clientRequestId ?? '');
        if (!clientRequestId || state.investigations.some((item) => item.clientRequestId === clientRequestId)) {
          throw new HttpError(409, 'This upload was already submitted. Upload the photo again to run a new analysis.');
        }
        await requireBlob(objectPath, 'This photo upload expired. Please upload it again.');
        const desk = String(body.desk ?? 'original') as GuestInvestigation['desk'];
        const originalName = String(body.originalName ?? 'upload');
        const contentType = String(body.contentType ?? '');
        const patch = await analyze({
          desk, originalName, contentType,
          ...(typeof body.context === 'string' && body.context.trim() ? { context: body.context.trim() } : {}),
          ...(typeof body.journalismQuestion === 'string' && body.journalismQuestion.trim() ? { journalismQuestion: body.journalismQuestion.trim() } : {}),
          ...(typeof body.apiKey === 'string' && body.apiKey.trim() ? { apiKey: body.apiKey.trim() } : {}),
        }, objectPath);
        const shotAt = typeof body.shotAt === 'string' && body.shotAt ? new Date(body.shotAt).toISOString().slice(0, 10) : null;
        const created = await commit((draft) => {
          const time = now();
          const record: GuestInvestigation = {
            id: makeId(), clientRequestId, objectPath, desk, originalName, contentType,
            title: (typeof body.title === 'string' && body.title.trim()) || defaultTitle(originalName),
            context: typeof body.context === 'string' && body.context.trim() ? body.context.trim() : null,
            shotAt, summary: '', candidates: [], clues: [], analysis: null, status: 'done', analysisError: null,
            ...patch, createdAt: time, updatedAt: time,
          } as GuestInvestigation;
          draft.investigations.push(record);
          return record;
        });
        return json(201, publicInvestigation(created));
      }
      if (!id) return json(405, { error: 'Not available in guest mode.' });
      const existing = findInvestigation(id);
      if (!sub && method === 'GET') return json(200, publicInvestigation(existing));
      if (!sub && method === 'PATCH') {
        const body = await readJson(init);
        const change: Partial<GuestInvestigation> = {};
        if (typeof body.title === 'string') {
          if (!body.title.trim() || body.title.length > 120) throw new HttpError(400, 'Invalid investigation details.');
          change.title = body.title;
        }
        if ('context' in body) {
          if (body.context !== null && (typeof body.context !== 'string' || body.context.length > 3000)) throw new HttpError(400, 'Invalid investigation details.');
          change.context = body.context as string | null;
        }
        if (!Object.keys(change).length) throw new HttpError(400, 'Invalid investigation details.');
        const updated = await commit((draft) => {
          const item = draft.investigations.find((entry) => entry.id === id)!;
          Object.assign(item, change, { updatedAt: now() });
          return item;
        });
        return json(200, publicInvestigation(updated));
      }
      if (!sub && method === 'DELETE') {
        await commit((draft) => { draft.investigations = draft.investigations.filter((entry) => entry.id !== id); });
        await removeBlob(existing.objectPath);
        return json(204);
      }
      if (sub === 'photo' && method === 'GET') {
        const blob = await storage.getBlob(existing.objectPath);
        return blob ? new Response(blob, { status: 200, headers: { 'Content-Type': blob.type || existing.contentType } }) : json(404, { error: 'Photo not found.' });
      }
      if ((sub === 'refresh-candidates' || sub === 'retry-analysis') && method === 'POST') {
        const body = sub === 'refresh-candidates' ? await readJson(init) : {};
        const excludePlaces = sub === 'refresh-candidates'
          ? [...new Set([...existing.candidates.map((candidate) => candidate.place), ...(Array.isArray(body.excludePlaces) ? body.excludePlaces.map(String) : [])])].slice(0, 60)
          : undefined;
        if (sub === 'retry-analysis' && existing.status !== 'failed') {
          if (existing.status === 'analyzing') return json(200, publicInvestigation(existing));
          throw new HttpError(409, 'This file already has a completed report.');
        }
        const patch = await analyze({ desk: existing.desk, originalName: existing.originalName, contentType: existing.contentType, ...(excludePlaces ? { excludePlaces } : {}) }, existing.objectPath);
        const updated = await commit((draft) => {
          const item = draft.investigations.find((entry) => entry.id === id);
          if (!item) throw new HttpError(404, 'Investigation not found.');
          Object.assign(item, patch, { updatedAt: now() });
          return item;
        });
        return json(200, publicInvestigation(updated));
      }
      return json(405, { error: 'Not available in guest mode.' });
    }

    if (parts[0] === 'cases') {
      const [, id, sub, leadId] = parts;
      if (!id && method === 'GET') {
        return json(200, [...state.cases].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(publicCase));
      }
      if (!id && method === 'POST') {
        const input = await readJson(init);
        const { data } = await serverJson<{ data: Record<string, unknown> }>(server, '/api/guest/cases/prepare', { input });
        const replay = state.cases.find((item) => item.clientRequestId === data.clientRequestId);
        if (replay) return json(201, publicCase(replay));
        if (data.headshot) await requireBlob(photoPath(data.headshot), 'This photo upload is expired or already used. Select the photo again.');
        const created = await commit((draft) => {
          const time = now();
          const record: GuestCase = { id: makeId(), clientRequestId: String(data.clientRequestId), data, createdAt: time, updatedAt: time, leads: [] };
          draft.cases.push(record);
          return record;
        });
        return json(201, publicCase(created));
      }
      if (!id) return json(405, { error: 'Not available in guest mode.' });
      const existing = findCase(id);
      if (!sub && method === 'GET') return json(200, publicCase(existing));
      if (!sub && method === 'PUT') {
        const input = await readJson(init);
        const { data } = await serverJson<{ data: Record<string, unknown> }>(server, '/api/guest/cases/prepare', { input, previous: existing.data });
        const previousPath = photoPath(existing.data.headshot);
        const nextPath = photoPath(data.headshot);
        if (nextPath && nextPath !== previousPath) await requireBlob(nextPath, 'This photo upload is expired or already used. Select the photo again.');
        const updated = await commit((draft) => {
          const item = draft.cases.find((entry) => entry.id === id);
          if (!item) throw new HttpError(404, 'Case not found.');
          item.data = data;
          item.updatedAt = now();
          return item;
        });
        if (previousPath && previousPath !== nextPath) await removeBlob(previousPath);
        return json(200, publicCase(updated));
      }
      if (!sub && method === 'DELETE') {
        await commit((draft) => { draft.cases = draft.cases.filter((entry) => entry.id !== id); });
        await removeBlob(photoPath(existing.data.headshot));
        for (const lead of existing.leads) await removeBlob(photoPath(lead.data.photo));
        return json(204);
      }
      if (sub === 'review' && method === 'PATCH') {
        const input = await readJson(init);
        const { review } = await serverJson<{ review: unknown }>(server, '/api/guest/cases/review', { input, current: existing.data });
        const updated = await commit((draft) => {
          const item = draft.cases.find((entry) => entry.id === id)!;
          item.data = { ...item.data, review };
          item.updatedAt = now();
          return item;
        });
        return json(200, publicCase(updated));
      }
      if (sub === 'leads' && !leadId && method === 'POST') {
        const input = await readJson(init);
        const { data } = await serverJson<{ data: Record<string, unknown> }>(server, '/api/guest/leads/prepare', { input });
        if (!existing.leads.some((lead) => lead.clientRequestId === data.clientRequestId)) {
          if (data.photo) await requireBlob(photoPath(data.photo), 'This photo upload is expired or already used. Select the photo again.');
          await commit((draft) => {
            const item = draft.cases.find((entry) => entry.id === id)!;
            const time = now();
            const lead: GuestLead = { id: makeId(), clientRequestId: String(data.clientRequestId), data, reviewStatus: 'needs-verification', createdAt: time };
            item.leads.push(lead);
            item.updatedAt = time;
          });
        }
        return json(201, publicCase(findCase(id)));
      }
      if (sub === 'leads' && leadId && (method === 'PATCH' || method === 'DELETE')) {
        const lead = existing.leads.find((entry) => entry.id === leadId);
        if (!lead) throw new HttpError(404, 'Lead not found.');
        if (method === 'PATCH') {
          const input = await readJson(init);
          const { reviewStatus } = await serverJson<{ reviewStatus: string }>(server, '/api/guest/leads/review', { input });
          const updated = await commit((draft) => {
            const item = draft.cases.find((entry) => entry.id === id)!;
            item.leads.find((entry) => entry.id === leadId)!.reviewStatus = reviewStatus;
            item.updatedAt = now();
            return item;
          });
          return json(200, publicCase(updated));
        }
        await commit((draft) => {
          const item = draft.cases.find((entry) => entry.id === id)!;
          item.leads = item.leads.filter((entry) => entry.id !== leadId);
          item.updatedAt = now();
        });
        await removeBlob(photoPath(lead.data.photo));
        return json(204);
      }
      return json(405, { error: 'Not available in guest mode.' });
    }

    if (parts[0] === 'guide' && method === 'POST' && ['intake', 'note', 'plan'].includes(parts[1] ?? '')) {
      const body = await readJson(init);
      const item = findCase(String(body.caseId ?? ''));
      if (parts[1] === 'plan') {
        return json(200, await serverJson(server, '/api/guest/guide/plan', { data: item.data, leads: item.leads.map((lead) => ({ data: lead.data })) }));
      }
      const result = await serverJson<{ guide: unknown; data: Record<string, unknown> }>(server, `/api/guest/guide/${parts[1]}`, {
        data: item.data, text: body.text, revision: body.revision, owner: state.owner,
      });
      await commit((draft) => {
        const target = draft.cases.find((entry) => entry.id === item.id);
        if (!target) throw new HttpError(404, 'Case not found.');
        if (target.updatedAt !== item.updatedAt) throw new HttpError(409, 'This case changed while the AI was replying. Reload before retrying; no changes were overwritten.');
        target.data = result.data;
        target.updatedAt = now();
      });
      return json(200, result.guide);
    }

    return json(404, { error: 'This feature is not available in guest mode. Sign in to use it.' });
  }

  return {
    async handle(method, url, init) {
      try { return await route(method.toUpperCase(), url, init); }
      catch (error) {
        if (error instanceof HttpError) return json(error.status, { error: error.message });
        console.error('Guest request failed', method, url.pathname, error);
        const quota = error instanceof DOMException && error.name === 'QuotaExceededError';
        return json(quota ? 507 : 500, { error: quota ? 'This browser is out of storage space for guest data. Delete old investigations or sign in to keep working.' : 'Guest data could not be saved on this device. Please try again.' });
      }
    },
    state: () => state,
    objectPathForInvestigation: (id) => state.investigations.find((item) => item.id === id)?.objectPath,
  };
}
