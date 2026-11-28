import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGuestApi, type GuestServerFetch } from './guest/guest-api';
import { memoryGuestStorage } from './guest/guest-store';

const origin = 'https://app.example';
let counter = 0;
const makeId = () => `00000000-0000-4000-8000-${String(++counter).padStart(12, '0')}`;

function fakeServer(log: string[] = []): GuestServerFetch {
  return async (path, init) => {
    log.push(path);
    if (path === '/api/guest/analyze') return Response.json({ patch: { summary: `Run ${log.length}`, candidates: [{ place: 'Pier' }], clues: [], status: 'done' } });
    if (path === '/api/guest/cases/prepare' || path === '/api/guest/leads/prepare') {
      const { input } = JSON.parse(String(init.body));
      return Response.json({ data: input });
    }
    if (path === '/api/guest/leads/review') return Response.json(JSON.parse(String(init.body)).input);
    return Response.json({ error: 'unexpected' }, { status: 500 });
  };
}
const call = (api: Awaited<ReturnType<typeof createGuestApi>>, method: string, path: string, body?: unknown) =>
  api.handle(method, new URL(path, origin), body === undefined ? undefined : { body: body instanceof Blob ? body : JSON.stringify(body) });

async function upload(api: Awaited<ReturnType<typeof createGuestApi>>) {
  const { uploadURL, objectPath } = await (await call(api, 'POST', '/api/storage/uploads/request-url', {}))!.json();
  assert.match(objectPath, /^\/objects\/uploads\//);
  assert.equal((await call(api, 'PUT', uploadURL, new Blob(['img'], { type: 'image/png' })))!.status, 200);
  return objectPath as string;
}

test('guest investigations persist across reloads and each submit runs a new analysis', async () => {
  const storage = memoryGuestStorage();
  const log: string[] = [];
  const api = await createGuestApi({ storage, server: fakeServer(log), makeId });
  const objectPath = await upload(api);
  const body = { objectPath, clientRequestId: makeId(), desk: 'original', originalName: 'pier_photo.png', contentType: 'image/png' };
  const created = await call(api, 'POST', '/api/investigations', body);
  assert.equal(created!.status, 201);
  const record = await created!.json();
  assert.equal(record.title, 'pier photo');
  assert.equal(record.status, 'done');
  assert.equal('objectPath' in record, false);

  // Reusing the same request ID is refused rather than returning the earlier result.
  assert.equal((await call(api, 'POST', '/api/investigations', body))!.status, 409);

  assert.equal((await call(api, 'POST', `/api/investigations/${record.id}/refresh-candidates`, {}))!.status, 200);
  assert.equal(log.filter((path) => path === '/api/guest/analyze').length, 2);

  const reloaded = await createGuestApi({ storage, server: fakeServer(), makeId });
  const list = await (await call(reloaded, 'GET', '/api/investigations?query=pier'))!.json();
  assert.equal(list.length, 1);
  const summary = await (await call(reloaded, 'GET', '/api/investigations/summary'))!.json();
  assert.equal(summary.total, 1);
  assert.equal((await call(reloaded, 'GET', `/api/investigations/${record.id}/photo`))!.status, 200);

  assert.equal((await call(reloaded, 'DELETE', `/api/investigations/${record.id}`))!.status, 204);
  assert.equal(storage.blobs.size, 0);
});

test('guest cases and leads are stored on the device with the server shape', async () => {
  const storage = memoryGuestStorage();
  const api = await createGuestApi({ storage, server: fakeServer(), makeId });
  const created = await (await call(api, 'POST', '/api/cases', { clientRequestId: makeId(), firstName: 'Ana' }))!.json();
  assert.equal(created.firstName, 'Ana');
  assert.deepEqual(created.leads, []);
  const photo = await upload(api);
  const withLead = await (await call(api, 'POST', `/api/cases/${created.id}/leads`, { clientRequestId: makeId(), title: 'Sighting', photo: { objectPath: photo } }))!.json();
  assert.equal(withLead.leads[0].reviewStatus, 'needs-verification');
  const reviewed = await (await call(api, 'PATCH', `/api/cases/${created.id}/leads/${withLead.leads[0].id}`, { reviewStatus: 'verified' }))!.json();
  assert.equal(reviewed.leads[0].reviewStatus, 'verified');

  const reloaded = await createGuestApi({ storage, server: fakeServer(), makeId });
  const cases = await (await call(reloaded, 'GET', '/api/cases'))!.json();
  assert.equal(cases[0].leads.length, 1);
  assert.equal(storage.blobs.size, 1);
  assert.equal((await call(reloaded, 'DELETE', `/api/cases/${created.id}`))!.status, 204);
  assert.equal(storage.blobs.size, 0);
});

test('unreferenced uploads are cleaned up and non-API requests pass through', async () => {
  const storage = memoryGuestStorage();
  const api = await createGuestApi({ storage, server: fakeServer(), makeId });
  await upload(api);
  assert.equal(storage.blobs.size, 1);
  await createGuestApi({ storage, server: fakeServer(), makeId });
  assert.equal(storage.blobs.size, 0);
  assert.equal(await call(api, 'GET', '/api/healthz'), null);
  assert.equal(await call(api, 'GET', '/assets/logo.svg'), null);
  assert.equal((await call(api, 'GET', '/api/investigations/missing'))!.status, 404);
});
