import assert from "node:assert/strict";
import { once } from "node:events";
import { after, mock, test } from "node:test";
import express from "express";
import { caseLeadsTable, investigationsTable, pendingPhotoUploadsTable, privateCasesTable } from "@workspace/db/schema";

const existingId = "00000000-0000-4000-8000-0000000000aa";
const requestId = "00000000-0000-4000-8000-000000000001";
let existingRows: unknown[] = [];
let inserts = 0;
const now = new Date("2026-11-01T00:00:00Z");
const chain = (rows: unknown[]) => ({ limit: async () => rows, then: (resolve: (v: unknown[]) => void) => resolve(rows) });
const database: any = {
  select: () => ({ from: () => ({ where: () => chain(existingRows) }) }),
  insert: () => { inserts++; return { values: () => ({ onConflictDoNothing: () => ({ returning: async () => [] }) }) }; },
  delete: () => ({ where: async () => undefined }),
};
mock.module("@workspace/db", { namedExports: { db: database, investigationsTable, pendingPhotoUploadsTable, privateCasesTable, caseLeadsTable } });
mock.module("../middlewares/requireUser.js", {
  namedExports: { requireUser: (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (!req.headers["x-test-user"]) { res.status(401).json({ error: "Unauthorized" }); return; }
    res.locals.userId = req.headers["x-test-user"];
    next();
  } },
});
mock.module("../lib/objectStorage.js", { namedExports: { ObjectStorageService: class {} } });
mock.module("../lib/case-photo-claim.js", { namedExports: { claimCasePhoto: async () => undefined, PhotoClaimError: class extends Error {} } });

const { default: router } = await import("./imports.js");
const app = express();
app.use(express.json());
app.use((req, _res, next) => { (req as any).log = { error() {}, warn() {} }; next(); });
app.use(router);
const server = app.listen(0);
await once(server, "listening");
after(() => { server.close(); server.closeAllConnections(); });
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const post = (path: string, body: unknown, user: string | null = "owner") =>
  fetch(`${base}/imports/${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...(user ? { "x-test-user": user } : {}) }, body: JSON.stringify(body) });

const report = {
  objectPath: "/objects/uploads/abc-123", clientRequestId: requestId, originalName: "pier.png", contentType: "image/png",
  desk: "original", title: "Pier", summary: "Saved summary", candidates: [], clues: [], analysis: null, createdAt: now.toISOString(),
};

test("moving guest work requires a signed-in account", async () => {
  assert.equal((await post("investigation", report, null)).status, 401);
  assert.equal((await post("case", {}, null)).status, 401);
});

test("malformed saved reports and cases are rejected", async () => {
  assert.equal((await post("investigation", { ...report, desk: "unknown" })).status, 400);
  const guestCase = { case: { clientRequestId: requestId, firstName: "Ana", responderRole: "other", privacyAcknowledged: true }, leads: [], createdAt: now.toISOString() };
  assert.equal((await post("case", { ...guestCase, guide: { not: "a guide" } })).status, 400);
});

test("a retried move returns the saved report without creating a duplicate or re-analyzing", async () => {
  existingRows = [{
    id: existingId, userId: "owner", title: "Pier", desk: "original", originalName: "pier.png", contentType: "image/png",
    objectPath: "/objects/uploads/abc-123", clientRequestId: requestId, context: null, shotAt: null, summary: "Saved summary",
    candidates: [], clues: [], analysis: null, status: "done", analysisError: null, createdAt: now, updatedAt: now,
  }];
  inserts = 0;
  const response = await post("investigation", report);
  assert.equal(response.status, 201);
  assert.equal(((await response.json()) as { id: string }).id, existingId);
  assert.equal(inserts, 0);
  existingRows = [];
});
