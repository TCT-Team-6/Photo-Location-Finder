---
name: Guest mode storage decision
description: Why guest data lives in browser IndexedDB and how guest requests reach the server
---
Guest ("Start as guest") data is stored only on the device in IndexedDB, never in the server database. The user originally asked for cookies, then chose on-device browser storage after hearing cookies hold ~4KB each.
**Why:** user decision (2026-11-28); cookies cannot hold cases and photos.
**How to apply:** keep guest server routes stateless and rate-limited; new API features need a matching guest handler. Guest server calls must keep default credentials or the dev proxy rejects them.

Moving guest work into an account is an explicit user action (shared computers), keyed by the guest record's request ID so retries don't duplicate. Moving is not an analysis, so returning the already-moved record is allowed despite the fresh-analysis rule.
