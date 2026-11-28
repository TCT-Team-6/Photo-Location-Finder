import type { Request, RequestHandler } from "express";

/**
 * In-memory fixed-window limiter for unauthenticated guest endpoints.
 * Guests have no account, so this protects paid analysis providers from unbounded use.
 */
export function guestRateLimit(bucket: string, limit: number, windowMs: number, now: () => number = Date.now): RequestHandler {
  const hits = new Map<string, { count: number; resetAt: number }>();
  return (req, res, next) => {
    const key = `${bucket}:${clientKey(req)}`;
    const time = now();
    const entry = hits.get(key);
    if (!entry || entry.resetAt <= time) {
      hits.set(key, { count: 1, resetAt: time + windowMs });
      if (hits.size > 10_000) {
        for (const [k, v] of hits) if (v.resetAt <= time) hits.delete(k);
      }
      next();
      return;
    }
    if (entry.count >= limit) {
      res.setHeader("Retry-After", String(Math.ceil((entry.resetAt - time) / 1000)));
      res.status(429).json({ error: "Guest limit reached for now. Try again later, or sign in to keep working." });
      return;
    }
    entry.count++;
    next();
  };
}

function clientKey(req: Request): string {
  const forwarded = req.headers["x-forwarded-for"];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim();
  return first || req.socket.remoteAddress || "unknown";
}
