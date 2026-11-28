import express, { Router, type IRouter, type Request, type Response } from "express";
import OpenAI from "openai";
import { z } from "zod";
import { GuideIntakeResponse, GuidePlanResponse, ReviewCaseLeadBody, SaveCaseReviewBody } from "@workspace/api-zod";
import type { LocationCandidate, PrivateCaseData } from "@workspace/db";
import { analyzeImageLocation, LocatorError, locatorHealth } from "../lib/imageLocationAnalysis";
import { analyzeDeskImage } from "../lib/deskImageAnalysis";
import { searchLocationPhotoReferences } from "../lib/locationPhotoSearch";
import { isVideo, mediaValidationError } from "../lib/locatorMedia";
import { videoReport } from "../lib/videoAnalysisWorker";
import { caseLeadInput, privateCaseInput } from "../lib/case-validation";
import { buildCaseReview } from "../lib/case-review";
import { extractGuideFacts } from "../lib/guide-ai";
import { advanceGuide, groundActions, mapGuideToCase, readGuide, responderSummary, safetyGate, syncGuideForm, type GroundingSource, type GuideAction } from "../lib/guide";
import { guestRateLimit } from "../lib/guestRateLimit";

/**
 * Stateless endpoints for guest mode. Guests keep every record in their own browser;
 * these routes only compute results from what the browser sends and never touch the database.
 */
const router: IRouter = Router();
const HOUR = 60 * 60 * 1000;
router.use("/guest", (_req, res, next) => { res.setHeader("Cache-Control", "private, no-store"); next(); });
router.use("/guest", express.json({ limit: "2mb" }));

class GuestError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
function action(fn: (req: Request, res: Response) => Promise<void>) {
  return async (req: Request, res: Response): Promise<void> => {
    try { await fn(req, res); }
    catch (error) {
      if (error instanceof GuestError) { res.status(error.status).json({ error: error.message }); return; }
      req.log.error({ message: error instanceof Error ? error.message : "Unknown error" }, "Guest operation failed");
      res.status(502).json({ error: "This could not be completed right now. Your saved guest data is unchanged; please try again." });
    }
  };
}

router.get("/guest/locator-health", action(async (_req, res) => {
  res.json(await locatorHealth());
}));

const analyzeMeta = z.object({
  desk: z.enum(["original", "recreation", "fake-news"]),
  originalName: z.string().min(1).max(255),
  contentType: z.string().min(1).max(100),
  context: z.string().max(3000).optional(),
  journalismQuestion: z.string().max(1000).optional(),
  apiKey: z.string().max(400).optional(),
  /** Present only when refreshing leads: places already shown that must not repeat. */
  excludePlaces: z.array(z.string().max(300)).max(60).optional(),
});

function isProviderQuotaError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const value = error as { status?: unknown; code?: unknown; message?: unknown };
  const message = typeof value.message === "string" ? value.message : "";
  return value.status === 429 &&
    (value.code === "insufficient_quota" || /no credits remaining|insufficient quota/i.test(message));
}

async function withPhotoReferences(candidates: LocationCandidate[], visionFallback: boolean, apiKey: string | undefined, req: Request) {
  const client = apiKey ? new OpenAI({ apiKey }) : null;
  return Promise.all(candidates.map(async (candidate): Promise<LocationCandidate> => {
    if (visionFallback) return { ...candidate, photoReferences: [] };
    if (!client) return { ...candidate, photoReferences: [], photoSearchStatus: "unavailable" };
    try {
      const photoReferences = await searchLocationPhotoReferences(client, candidate);
      return { ...candidate, photoReferences, photoSearchStatus: photoReferences.length ? "found" : "no_results" };
    } catch {
      req.log.warn("Guest location photo search failed");
      return { ...candidate, photoReferences: [], photoSearchStatus: "unavailable" };
    }
  }));
}

/**
 * Body: 4-byte big-endian JSON length, JSON metadata, then the raw media bytes.
 * Returns `{ patch }`: the report fields the browser merges into its stored investigation.
 */
router.post("/guest/analyze",
  guestRateLimit("analyze", 30, HOUR),
  express.raw({ type: () => true, limit: "61mb" }),
  action(async (req, res) => {
    const body = req.body;
    if (!Buffer.isBuffer(body) || body.length < 5) throw new GuestError(400, "Choose a photo or video to analyze.");
    const metaLength = body.readUInt32BE(0);
    if (metaLength < 2 || metaLength > 64 * 1024 || body.length <= 4 + metaLength) throw new GuestError(400, "Invalid analysis request.");
    let rawMeta: unknown;
    try { rawMeta = JSON.parse(body.subarray(4, 4 + metaLength).toString("utf8")); } catch { throw new GuestError(400, "Invalid analysis request."); }
    const parsed = analyzeMeta.safeParse(rawMeta);
    if (!parsed.success) throw new GuestError(400, "Invalid photo or investigation details.");
    const meta = parsed.data;
    const media = body.subarray(4 + metaLength);
    const mediaError = mediaValidationError(meta.originalName, meta.contentType, media.length);
    if (mediaError) throw new GuestError(400, mediaError);
    const video = isVideo(meta.contentType);
    if (meta.desk !== "original" && (video || !["image/jpeg", "image/png", "image/webp", "image/gif"].includes(meta.contentType))) {
      throw new GuestError(400, "Recreation and Journalism image analysis currently supports JPEG, PNG, WebP, or non-animated GIF files.");
    }
    if (video && !(await locatorHealth()).video_enabled) throw new GuestError(503, "Video analysis is turned off on the location service right now");
    const apiKey = meta.apiKey?.trim() || process.env.OPENAI_API_KEY;
    const refreshing = meta.excludePlaces !== undefined;

    try {
      if (video) {
        const report = videoReport(await analyzeImageLocation(media, meta.contentType, meta.originalName), meta.excludePlaces);
        res.json({ patch: { ...report, status: "done", analysisError: null } });
        return;
      }
      if (meta.desk === "fake-news") {
        if (refreshing) throw new GuestError(400, "Journalism reviews do not have location leads to refresh.");
        if (!apiKey) throw new GuestError(400, "Journalism review requires an OpenAI connection.");
        const analysis = await analyzeDeskImage(new OpenAI({ apiKey }), media, meta.contentType, meta.desk, meta.journalismQuestion);
        res.json({ patch: { summary: analysis.summary, clues: analysis.clues, candidates: analysis.candidates, analysis: null, status: "done", analysisError: null } });
        return;
      }
      const analysis = await analyzeImageLocation(media, meta.contentType, meta.originalName);
      const visionFallback = analysis.analysis.source === "Replit AI vision fallback";
      const metadata = meta.desk === "recreation" ? { ...analysis.analysis, media_type: "image" as const } : analysis.analysis;
      if (!refreshing) {
        const candidates = await withPhotoReferences(analysis.candidates, visionFallback, apiKey, req);
        res.json({ patch: { summary: analysis.summary, clues: analysis.clues, candidates, analysis: metadata, status: "done", analysisError: null } });
        return;
      }
      const excluded = new Set(meta.excludePlaces!.map((place) => place.toLocaleLowerCase()));
      const fresh = analysis.candidates.filter((candidate) => !excluded.has(candidate.place.toLocaleLowerCase()));
      if (!fresh.length) throw new GuestError(409, "The analyzer did not return different locations. Try again later.");
      const candidates = await withPhotoReferences(fresh, visionFallback, apiKey, req);
      res.json({ patch: {
        candidates,
        summary: `The Image Locator service refreshed the leads. ${candidates[0]!.place} is the strongest new location lead.`,
        analysis: metadata,
        ...(meta.desk === "recreation" ? { clues: analysis.clues } : {}),
      } });
    } catch (error) {
      if (error instanceof GuestError) throw error;
      if (error instanceof LocatorError) throw new GuestError(error.status === 503 ? 503 : 422, error.message);
      if (error instanceof Error && error.message.startsWith("The analyzer did not return different locations")) throw new GuestError(409, error.message);
      const quota = isProviderQuotaError(error);
      req.log.error({ message: error instanceof Error ? error.message : "Unknown error", quota }, "Guest analysis failed");
      throw new GuestError(quota ? 429 : 502, quota
        ? "Image analysis is unavailable because the analysis provider has no remaining credits."
        : "We couldn't analyze this file. It is still saved on this device; please try again.");
    }
  }));

const caseData = z.record(z.string(), z.unknown()).transform((value) => value as unknown as PrivateCaseData);

function firstIssue(error: z.ZodError, fallback: string) {
  return error.issues[0]?.message || fallback;
}

router.post("/guest/cases/prepare", guestRateLimit("cases", 600, HOUR), action(async (req, res) => {
  const input = z.object({ input: z.unknown(), previous: caseData.optional() }).safeParse(req.body);
  if (!input.success) throw new GuestError(400, "Check the case details and privacy acknowledgement.");
  const parsed = privateCaseInput.safeParse(input.data.input);
  if (!parsed.success) throw new GuestError(400, firstIssue(parsed.error, "Check the case details and privacy acknowledgement."));
  const data = { ...parsed.data, firstName: parsed.data.firstName.trim() } as PrivateCaseData;
  const old = input.data.previous;
  res.json({ data: old ? syncGuideForm(old, { ...data, clientRequestId: old.clientRequestId, review: old.review }) : data });
}));

router.post("/guest/cases/review", guestRateLimit("cases", 600, HOUR), action(async (req, res) => {
  const input = z.object({ input: SaveCaseReviewBody, current: caseData }).safeParse(req.body);
  if (!input.success) throw new GuestError(400, "Enter observations and follow-up notes of at most 10,000 characters each, with a valid review revision.");
  const review = buildCaseReview(input.data.current.review, input.data.input);
  if (!review) throw new GuestError(409, "A newer review was saved in another tab. Your draft is unchanged. Load the latest saved review before merging your changes.");
  res.json({ review });
}));

router.post("/guest/leads/prepare", guestRateLimit("cases", 600, HOUR), action(async (req, res) => {
  const parsed = caseLeadInput.safeParse(req.body?.input);
  if (!parsed.success) throw new GuestError(400, firstIssue(parsed.error, "Check the source, photo, dates, and permission."));
  res.json({ data: { ...parsed.data, title: parsed.data.title.trim(), source: parsed.data.source.trim() } });
}));

router.post("/guest/leads/review", action(async (req, res) => {
  const parsed = ReviewCaseLeadBody.safeParse(req.body?.input);
  if (!parsed.success) throw new GuestError(400, "Choose a valid review status.");
  res.json(parsed.data);
}));

const busy = new Set<string>();
router.post("/guest/guide/intake", guestRateLimit("guide", 120, HOUR), action(async (req, res) => {
  const input = z.object({ data: caseData, text: z.string().min(1).max(6000), revision: z.number().int().min(0), owner: z.string().uuid() }).safeParse(req.body);
  if (!input.success || !input.data.text.trim()) throw new GuestError(400, "Enter a message and a valid case revision.");
  const { data, text, revision, owner } = input.data;
  const previous = readGuide(data.guide);
  if ((previous?.revision ?? 0) !== revision) throw new GuestError(409, "This case changed. Reload the saved case before retrying.");
  if ((previous?.log.length ?? 0) >= 90) throw new GuestError(400, "The guide conversation is full. Continue in the regular case form.");
  if (busy.has(owner)) throw new GuestError(429, "An AI reply is already being prepared. Please wait.");
  busy.add(owner);
  try {
    const facts = await extractGuideFacts(text, previous);
    const next = advanceGuide(previous, facts, text, new Date().toISOString());
    res.json({ guide: GuideIntakeResponse.parse(next), data: mapGuideToCase(data, next) });
  } catch (error) {
    const provider = error as { status?: number; code?: string };
    if (provider.status === 429 && ["credit_balance_exhausted", "insufficient_quota"].includes(provider.code ?? "")) {
      throw new GuestError(503, "The AI provider has no available credits for live intake. Your saved case has not been changed. Use the regular form or a fictional sample while the app owner restores provider credits. If someone may be in danger, call 911 now.");
    }
    if (error instanceof GuestError) throw error;
    req.log.error("Guest guide operation failed; no private message content logged.");
    throw new GuestError(503, "The AI Guide is unavailable. Your saved case is unchanged. Retry or use the regular form. If someone may be in danger, call 911 now.");
  } finally { busy.delete(owner); }
}));

router.post("/guest/guide/note", guestRateLimit("guide", 120, HOUR), action(async (req, res) => {
  const input = z.object({ data: caseData, text: z.string().min(1).max(6000), revision: z.number().int().min(0) }).safeParse(req.body);
  if (!input.success || !input.data.text.trim()) throw new GuestError(400, "Enter an optional detail.");
  const state = readGuide(input.data.data.guide);
  if (!state) throw new GuestError(400, "Start the guide intake first.");
  if (state.revision !== input.data.revision) throw new GuestError(409, "This case changed. Reload before retrying.");
  if (state.gate !== "allowed") throw new GuestError(403, "Optional guide notes require a safety concern.");
  if (state.log.length >= 90) throw new GuestError(400, "The guide conversation is full. Continue in the regular case form.");
  state.log.push({ role: "note", text: input.data.text, at: new Date().toISOString() });
  state.revision++;
  res.json({ guide: GuideIntakeResponse.parse(state), data: { ...input.data.data, guide: state } });
}));

router.post("/guest/guide/plan", guestRateLimit("guide", 120, HOUR), action(async (req, res) => {
  const input = z.object({ data: caseData, leads: z.array(z.object({ data: z.record(z.string(), z.unknown()) })).max(500) }).safeParse(req.body);
  if (!input.success) throw new GuestError(400, "Choose a saved case.");
  const { data } = input.data;
  const leads = input.data.leads as unknown as Parameters<typeof responderSummary>[2];
  const state = readGuide(data.guide);
  if (!state || state.gate !== "allowed" || safetyGate(state.facts) !== "allowed") {
    throw new GuestError(403, "A genuine safety concern is required. This guide never provides live location results.");
  }
  const sources: GroundingSource[] = [
    { id: "safetyReason", label: state.facts.safetyReason!, confidence: null, reason: "This safety concern was reported by you, not independently verified. Contact emergency services if there may be danger." },
  ];
  if (data.lastKnownArea) sources.push({ id: "lastSeenPlace", label: data.lastKnownArea, confidence: null, reason: "This is your reported last-seen area, not an AI location finding. Give the report to an authorized responder." });
  const source = sources[0]!;
  const place = sources[1] ?? source;
  const proposals: GuideAction[] = [
    ...(state.emergency ? [{ kind: "call_911" as const, sourceId: source.id, sourceLabel: source.label, confidence: null, reason: source.reason }] : []),
    { kind: "share_report", sourceId: place.id, sourceLabel: place.label, confidence: null, reason: place.reason },
    { kind: "print_summary", sourceId: source.id, sourceLabel: source.label, confidence: null, reason: source.reason },
  ];
  res.json(GuidePlanResponse.parse({ summary: responderSummary(data, state, leads), actions: groundActions(proposals, sources) }));
}));

export default router;
