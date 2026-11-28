---
name: Private storage env staleness
description: What "PRIVATE_OBJECT_DIR not set" means when App Storage is already provisioned.
---
If uploads fail with "PRIVATE_OBJECT_DIR not set" but App Storage secrets exist, the API server process was started without them; restart the API workflow rather than reprovisioning or editing storage config.
**Why:** The bucket and its secrets were intact; only the running process lacked the variables. Reprovisioning risks orphaning existing uploads.
**How to apply:** Check the process environment (count only, never print values) and the idempotent storage setup result before changing anything. The GCS bucket name in the private dir path differs from the bucket ID label; that is expected.
