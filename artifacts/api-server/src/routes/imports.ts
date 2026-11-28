import { randomUUID } from "node:crypto";
import { Router, type IRouter, type Request, type Response } from "express";
import { and, desc, eq, gte } from "drizzle-orm";
import { GetMissingPersonCaseResponse, ImportGuestCaseBody, ImportGuestInvestigationBody, ImportGuestInvestigationResponse } from "@workspace/api-zod";
import { caseLeadsTable, db, investigationsTable, pendingPhotoUploadsTable, privateCasesTable, type InvestigationAnalysis, type LocationCandidate, type PrivateCaseData, type VisualClue } from "@workspace/db";
import { requireUser } from "../middlewares/requireUser";
import { ObjectStorageService } from "../lib/objectStorage";
import { imageTypes, isVideo, mediaValidationError } from "../lib/locatorMedia";
import { caseLeadInput, privateCaseInput } from "../lib/case-validation";
import { claimCasePhoto, PhotoClaimError } from "../lib/case-photo-claim";
import { readGuide } from "../lib/guide";

/**
 * Moves records a guest saved on their device into the signed-in account.
 * Nothing is re-analyzed: saved reports are kept exactly as the guest last saw them.
 * Each move is keyed by the guest record's request ID, so a retried move returns the
 * already-saved record instead of creating a duplicate.
 */
const router: IRouter = Router();
const storage = new ObjectStorageService();

class ImportError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

router.use("/imports", requireUser, (_req, res, next) => {
  res.setHeader("Cache-Control", "private, no-store");
  next();
});

function action(handler: (req: Request, res: Response) => Promise<void>) {
  return async (req: Request, res: Response): Promise<void> => {
    try { await handler(req, res); }
    catch (error) {
      if (error instanceof ImportError || error instanceof PhotoClaimError) { res.status(error.status).json({ error: error.message }); return; }
      req.log.error({ message: error instanceof Error ? error.message : "Unknown error" }, "Guest import failed");
      res.status(500).json({ error: "This item could not be moved to your account. It is still saved on this device; please try again." });
    }
  };
}

router.post("/imports/investigation", action(async (req, res) => {
  const parsed = ImportGuestInvestigationBody.safeParse(req.body);
  if (!parsed.success) throw new ImportError(400, "This saved report could not be read. It is still on this device.");
  const input = parsed.data;
  const userId: string = res.locals.userId;
  if (!(imageTypes.has(input.contentType) || isVideo(input.contentType))) throw new ImportError(400, "Unsupported photo upload.");

  const [existing] = await db.select().from(investigationsTable)
    .where(and(eq(investigationsTable.userId, userId), eq(investigationsTable.clientRequestId, input.clientRequestId))).limit(1);
  if (existing) { res.status(201).json(ImportGuestInvestigationResponse.parse(existing)); return; }

  const [pending] = await db.select().from(pendingPhotoUploadsTable)
    .where(and(eq(pendingPhotoUploadsTable.objectPath, input.objectPath), eq(pendingPhotoUploadsTable.userId, userId), gte(pendingPhotoUploadsTable.expiresAt, new Date()))).limit(1);
  if (!pending || pending.contentType !== input.contentType) throw new ImportError(400, "The photo upload expired. Try moving this item again.");
  const file = await storage.getObjectEntityFile(input.objectPath);
  const [metadata] = await file.getMetadata();
  const mediaError = mediaValidationError(input.originalName, input.contentType, Number(metadata.size));
  if (metadata.contentType !== input.contentType || mediaError) throw new ImportError(400, mediaError || "The uploaded file did not match its saved details.");
  await storage.trySetObjectEntityAclPolicy(input.objectPath, { owner: userId, visibility: "private" });

  const createdAt = new Date(input.createdAt);
  const [inserted] = await db.insert(investigationsTable).values({
    userId, title: input.title.trim() || input.originalName, desk: input.desk,
    originalName: input.originalName, contentType: input.contentType, objectPath: input.objectPath,
    clientRequestId: input.clientRequestId, context: input.context?.trim() || null,
    shotAt: input.shotAt ? new Date(input.shotAt).toISOString().slice(0, 10) : null,
    summary: input.summary, candidates: input.candidates as LocationCandidate[], clues: input.clues as VisualClue[],
    analysis: (input.analysis ?? null) as InvestigationAnalysis | null,
    status: "done", analysisError: null, createdAt, updatedAt: createdAt,
  }).onConflictDoNothing({ target: [investigationsTable.userId, investigationsTable.clientRequestId] }).returning();
  const saved = inserted ?? (await db.select().from(investigationsTable)
    .where(and(eq(investigationsTable.userId, userId), eq(investigationsTable.clientRequestId, input.clientRequestId))).limit(1))[0];
  if (!saved) throw new ImportError(409, "This item is already being moved. Try again.");
  await db.delete(pendingPhotoUploadsTable).where(and(eq(pendingPhotoUploadsTable.objectPath, input.objectPath), eq(pendingPhotoUploadsTable.userId, userId)));
  res.status(201).json(ImportGuestInvestigationResponse.parse(saved));
}));

async function caseResponse(id: string) {
  const [item] = await db.select().from(privateCasesTable).where(eq(privateCasesTable.id, id)).limit(1);
  const leads = await db.select().from(caseLeadsTable).where(eq(caseLeadsTable.caseId, id)).orderBy(desc(caseLeadsTable.createdAt));
  return GetMissingPersonCaseResponse.parse({
    ...item!.data, id: item!.id, createdAt: item!.createdAt, updatedAt: item!.updatedAt,
    leads: leads.map((lead) => ({ ...lead.data, id: lead.id, reviewStatus: lead.reviewStatus, createdAt: lead.createdAt })),
  });
}

router.post("/imports/case", action(async (req, res) => {
  const parsed = ImportGuestCaseBody.safeParse(req.body);
  if (!parsed.success) throw new ImportError(400, "This saved case could not be read. It is still on this device.");
  const core = privateCaseInput.safeParse(parsed.data.case);
  if (!core.success) throw new ImportError(400, core.error.issues[0]?.message || "Check the case details.");
  const leads = parsed.data.leads.map((entry) => {
    const lead = caseLeadInput.safeParse(entry.lead);
    if (!lead.success) throw new ImportError(400, lead.error.issues[0]?.message || "A saved lead could not be read.");
    return { ...entry, lead: { ...lead.data, title: lead.data.title.trim(), source: lead.data.source.trim() } };
  });
  const guide = parsed.data.guide === undefined ? undefined : readGuide(parsed.data.guide);
  if (parsed.data.guide !== undefined && !guide) throw new ImportError(400, "The saved guide conversation could not be read.");
  const data = {
    ...core.data, firstName: core.data.firstName.trim(),
    ...(parsed.data.review ? { review: parsed.data.review } : {}),
    ...(guide ? { guide } : {}),
  } as PrivateCaseData;
  const userId: string = res.locals.userId;
  const createdAt = new Date(parsed.data.createdAt);

  const id = await db.transaction(async (tx) => {
    const [created] = await tx.insert(privateCasesTable)
      .values({ id: randomUUID(), userId, clientRequestId: data.clientRequestId, data, createdAt, updatedAt: new Date() })
      .onConflictDoNothing().returning();
    if (!created) {
      const [existing] = await tx.select().from(privateCasesTable)
        .where(and(eq(privateCasesTable.userId, userId), eq(privateCasesTable.clientRequestId, data.clientRequestId)));
      return existing!.id;
    }
    if (data.headshot) await claimCasePhoto(tx, data.headshot, created.id, userId);
    for (const entry of leads) {
      if (entry.lead.photo) await claimCasePhoto(tx, entry.lead.photo, created.id, userId);
      await tx.insert(caseLeadsTable).values({
        caseId: created.id, clientRequestId: entry.lead.clientRequestId, data: entry.lead,
        reviewStatus: entry.reviewStatus, createdAt: new Date(entry.createdAt),
      });
    }
    return created.id;
  });
  res.status(201).json(await caseResponse(id));
}));

export default router;
