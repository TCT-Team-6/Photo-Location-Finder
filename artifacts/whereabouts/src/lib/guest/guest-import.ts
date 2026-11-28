import type { GuestCaseImport, GuestInvestigationImport } from '@workspace/api-client-react';
import type { GuestCase, GuestInvestigation, GuestState, GuestStorage } from './guest-store';

/**
 * Moves what a guest saved on this device into the signed-in account, one item at a time.
 * Each item leaves the device only after the account has saved it, so an interrupted move
 * can simply be started again; the server recognizes items it already saved.
 */
export type GuestImportDeps = {
  storage: GuestStorage;
  /** Uploads a saved file to the account's private storage and returns its new object path. */
  upload: (blob: Blob, name: string, contentType: string) => Promise<string>;
  importInvestigation: (body: GuestInvestigationImport) => Promise<unknown>;
  importCase: (body: GuestCaseImport) => Promise<unknown>;
  onProgress?: (done: number, total: number) => void;
};
export type GuestImportResult = { moved: number; failed: { label: string; error: string }[] };

export function countGuestItems(state: GuestState | null): number {
  return state ? state.investigations.length + state.cases.length : 0;
}

type Photo = { objectPath: string; originalName: string; contentType: string };
const asPhoto = (value: unknown): Photo | null =>
  value && typeof value === 'object' && typeof (value as Photo).objectPath === 'string' ? value as Photo : null;

function errorText(error: unknown): string {
  const data = error && typeof error === 'object' ? (error as { data?: { error?: unknown } }).data : undefined;
  if (data && typeof data.error === 'string') return data.error;
  return error instanceof Error && error.message ? error.message : 'This item could not be moved. It is still saved on this device.';
}

export async function moveGuestDataToAccount(deps: GuestImportDeps): Promise<GuestImportResult> {
  const { storage } = deps;
  let state = await storage.loadState();
  const result: GuestImportResult = { moved: 0, failed: [] };
  if (!state) return result;
  const total = countGuestItems(state);
  let done = 0;
  const step = () => deps.onProgress?.(++done, total);

  const uploadPhoto = async (photo: Photo): Promise<Photo> => {
    const blob = await storage.getBlob(photo.objectPath);
    if (!blob) throw new Error(`The photo "${photo.originalName}" is no longer saved on this device.`);
    return { ...photo, objectPath: await deps.upload(blob, photo.originalName, photo.contentType) };
  };
  const forget = async (change: (draft: GuestState) => void, paths: string[]) => {
    const next = structuredClone(state!);
    change(next);
    await storage.saveState(next);
    state = next;
    for (const path of paths) await storage.deleteBlob(path);
  };

  for (const item of [...state.investigations] as GuestInvestigation[]) {
    try {
      const objectPath = (await uploadPhoto({ objectPath: item.objectPath, originalName: item.originalName, contentType: item.contentType })).objectPath;
      await deps.importInvestigation({
        objectPath, clientRequestId: item.clientRequestId, originalName: item.originalName,
        contentType: item.contentType, desk: item.desk, title: item.title, context: item.context,
        shotAt: item.shotAt, summary: item.summary, candidates: item.candidates, clues: item.clues,
        analysis: item.analysis ?? null, createdAt: item.createdAt,
      } as GuestInvestigationImport);
      await forget((draft) => { draft.investigations = draft.investigations.filter((entry) => entry.id !== item.id); }, [item.objectPath]);
      result.moved++;
    } catch (error) {
      result.failed.push({ label: item.title || item.originalName, error: errorText(error) });
    }
    step();
  }

  for (const item of [...state.cases] as GuestCase[]) {
    const name = [item.data.firstName, item.data.lastName].filter(Boolean).join(' ') || 'Case';
    try {
      const { review, guide, ...core } = item.data as Record<string, unknown>;
      const headshot = asPhoto(core.headshot);
      const caseInput = { ...core, ...(headshot ? { headshot: await uploadPhoto(headshot) } : {}) };
      const leads = [];
      for (const lead of item.leads) {
        const photo = asPhoto(lead.data.photo);
        leads.push({
          lead: { ...lead.data, ...(photo ? { photo: await uploadPhoto(photo) } : {}) },
          reviewStatus: lead.reviewStatus, createdAt: lead.createdAt,
        });
      }
      await deps.importCase({
        case: caseInput, leads, createdAt: item.createdAt,
        ...(review ? { review } : {}), ...(guide ? { guide } : {}),
      } as GuestCaseImport);
      const paths = [headshot?.objectPath, ...item.leads.map((lead) => asPhoto(lead.data.photo)?.objectPath)].filter(Boolean) as string[];
      await forget((draft) => { draft.cases = draft.cases.filter((entry) => entry.id !== item.id); }, paths);
      result.moved++;
    } catch (error) {
      result.failed.push({ label: name, error: errorText(error) });
    }
    step();
  }
  return result;
}
