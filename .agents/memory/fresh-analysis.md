---
name: Fresh analysis rule
description: User forbids reusing backend responses; every upload and retry must run a new analysis
---
Never reuse responses from the backend. If the user uploads the same image twice, each upload gets its own fresh analysis, and retries do too. No server-side replay by request ID and no caching by image content.

**Why:** The user said, "If the user uploads the same image twice, do not reuse the first response, NEVER reuse responses from the backend."

**How to apply:**
- The client creates a new request ID for every create attempt.
- When a request ID is reused, the server returns 409. It never returns the earlier saved report.
- Locator requests send no-cache headers and a unique `X-Request-ID`.
- Accepted trade-off: a retry after a lost response can produce a second report.
- The external Image Locator (Render) exposes no cache control. Identical results there could come from deterministic model output or that service's own internals, which this repo can't see.
