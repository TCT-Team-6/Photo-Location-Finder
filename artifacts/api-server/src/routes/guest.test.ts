import assert from "node:assert/strict";
import { once } from "node:events";
import { after, mock, test } from "node:test";
import express from "express";

let analyzerCalls = 0;
let nextCandidates = [{ place: "Harbour Pier", region: "BC", country: "Canada", confidence: 0.7, rationale: "Sign", clues: [], mapsUrl: "https://maps.example/a" }];
class LocatorError extends Error { constructor(public status: number, message: string) { super(message); } }
mock.module("../lib/imageLocationAnalysis.js", {
  namedExports: {
    LocatorError,
    locatorHealth: async () => ({ video_enabled: false }),
    analyzeImageLocation: async () => {
      analyzerCalls++;
      return { summary: "Strongest lead", clues: [{ label: "Sign" }], candidates: nextCandidates, analysis: { source: "Replit AI vision fallback" } };
    },
  },
});
mock.module("../lib/videoAnalysisWorker.js", { namedExports: { videoReport: () => ({}) } });
mock.module("../lib/deskImageAnalysis.js", { namedExports: { analyzeDeskImage: async () => ({}) } });
mock.module("../lib/locationPhotoSearch.js", { namedExports: { searchLocationPhotoReferences: async () => [] } });
mock.module("../lib/guide-ai.js", { namedExports: { extractGuideFacts: async () => { throw new Error("not used"); } } });

const { default: router } = await import("./guest.js");
const app = express();
app.use((req, _res, next) => { (req as any).log = { error() {}, warn() {} }; next(); });
app.use(router);
const server = app.listen(0);
await once(server, "listening");
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
after(() => server.close());

function pack(meta: object, media: Buffer) {
  const json = Buffer.from(JSON.stringify(meta));
  const header = Buffer.alloc(4);
  header.writeUInt32BE(json.length);
  return Buffer.concat([header, json, media]);
}
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);

test("guest analysis runs a fresh analysis every time and returns a patch", async () => {
  const before = analyzerCalls;
  for (let i = 0; i < 2; i++) {
    const response = await fetch(`${base}/guest/analyze`, { method: "POST", body: pack({ desk: "original", originalName: "pier.png", contentType: "image/png" }, png) });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    const body = await response.json() as { patch: { status: string; candidates: { place: string }[] } };
    assert.equal(body.patch.status, "done");
    assert.equal(body.patch.candidates[0]!.place, "Harbour Pier");
  }
  assert.equal(analyzerCalls, before + 2);
});

test("guest refresh excludes places already shown", async () => {
  const response = await fetch(`${base}/guest/analyze`, { method: "POST", body: pack({ desk: "original", originalName: "pier.png", contentType: "image/png", excludePlaces: ["harbour pier"] }, png) });
  assert.equal(response.status, 409);
});

test("guest analysis rejects malformed bodies", async () => {
  assert.equal((await fetch(`${base}/guest/analyze`, { method: "POST", body: Buffer.from([0, 0]) })).status, 400);
  assert.equal((await fetch(`${base}/guest/analyze`, { method: "POST", body: pack({ desk: "nope" }, png) })).status, 400);
});

test("guest case validation uses the same rules as signed-in cases", async () => {
  const bad = await fetch(`${base}/guest/cases/prepare`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ input: { firstName: "" } }) });
  assert.equal(bad.status, 400);
});

test("guest lead review accepts only valid statuses", async () => {
  const post = (reviewStatus: string) => fetch(`${base}/guest/leads/review`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ input: { reviewStatus } }) });
  assert.equal((await post("not-a-status")).status, 400);
});
