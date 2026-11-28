import assert from 'node:assert/strict';
import { test } from 'node:test';
import { moveGuestDataToAccount } from './guest/guest-import';
import { emptyGuestState, memoryGuestStorage, type GuestState } from './guest/guest-store';

const at = '2026-11-01T00:00:00.000Z';
function seeded() {
  const storage = memoryGuestStorage();
  const state: GuestState = emptyGuestState('00000000-0000-4000-8000-000000000000');
  state.investigations.push({
    id: 'inv-1', clientRequestId: 'req-inv-1', objectPath: '/objects/uploads/a1', title: 'Pier', desk: 'original',
    originalName: 'pier.png', contentType: 'image/png', context: null, shotAt: null, summary: 'Saved', candidates: [], clues: [],
    analysis: null, status: 'done', analysisError: null, createdAt: at, updatedAt: at,
  } as never);
  state.cases.push({
    id: 'case-1', clientRequestId: 'req-case-1', createdAt: at, updatedAt: at,
    data: { clientRequestId: 'req-case-1', firstName: 'Ana', headshot: { objectPath: '/objects/uploads/h1', originalName: 'h.png', contentType: 'image/png' }, review: { observations: 'o', nextSteps: 'n', revision: 1, updatedAt: at } },
    leads: [{ id: 'lead-1', clientRequestId: 'req-lead-1', reviewStatus: 'relevant', createdAt: at, data: { title: 'Sighting', photo: { objectPath: '/objects/uploads/l1', originalName: 'l.png', contentType: 'image/png' } } }],
  });
  return { storage, state };
}

test('moves every guest item with its saved report, review and photos, then clears the device', async () => {
  const { storage, state } = seeded();
  await storage.saveState(state);
  for (const path of ['/objects/uploads/a1', '/objects/uploads/h1', '/objects/uploads/l1']) await storage.putBlob(path, new Blob(['x']));
  const uploads: string[] = [];
  const bodies: any[] = [];
  const result = await moveGuestDataToAccount({
    storage,
    upload: async (_blob, name) => { uploads.push(name); return `/objects/uploads/account-${uploads.length}`; },
    importInvestigation: async (body) => { bodies.push(body); },
    importCase: async (body) => { bodies.push(body); },
  });
  assert.deepEqual(result, { moved: 2, failed: [] });
  assert.equal(bodies[0].summary, 'Saved');
  assert.equal(bodies[0].objectPath, '/objects/uploads/account-1');
  assert.equal(bodies[1].case.headshot.objectPath, '/objects/uploads/account-2');
  assert.equal(bodies[1].case.review, undefined);
  assert.equal(bodies[1].review.observations, 'o');
  assert.equal(bodies[1].leads[0].reviewStatus, 'relevant');
  assert.equal(bodies[1].leads[0].lead.photo.objectPath, '/objects/uploads/account-3');
  const after = await storage.loadState();
  assert.equal(after!.investigations.length + after!.cases.length, 0);
  assert.equal(storage.blobs.size, 0);
});

test('a failed item stays on the device for another try while the rest move', async () => {
  const { storage, state } = seeded();
  await storage.saveState(state);
  for (const path of ['/objects/uploads/a1', '/objects/uploads/h1', '/objects/uploads/l1']) await storage.putBlob(path, new Blob(['x']));
  const result = await moveGuestDataToAccount({
    storage,
    upload: async () => '/objects/uploads/account',
    importInvestigation: async () => { throw Object.assign(new Error('x'), { data: { error: 'Upload expired.' } }); },
    importCase: async () => undefined,
  });
  assert.equal(result.moved, 1);
  assert.deepEqual(result.failed, [{ label: 'Pier', error: 'Upload expired.' }]);
  const after = await storage.loadState();
  assert.equal(after!.investigations.length, 1);
  assert.equal(after!.cases.length, 0);
  assert.deepEqual([...storage.blobs.keys()], ['/objects/uploads/a1']);
});
