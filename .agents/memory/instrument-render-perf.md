---
name: Instrument rendering performance
description: Why page switches froze and how 3D instrument Views must be set up to avoid it
---
Page-switch freezes came from 3D instrument setup on the GPU, not React. Each View built its own softbox environment (cube render + filtering) and compiled physical-material shaders synchronously.

Rule: Views share one app-level environment, and models stay hidden until `compileAsync` finishes, with the PNG fallback showing meanwhile. Do not add a per-View `<Environment>` again.

**Why:** Measured page switches dropped from about 3.3–4.5s to 0.3–2s in software WebGL. The headless test browser lacks `KHR_parallel_shader_compile`, so async compile gains only show on real GPUs.

**How to apply:** Keep-alive or hidden pages would not help. Views unmount when hidden, so their shaders are recompiled anyway. For signed-in profiling, create a temporary Clerk user plus a sign-in token through the backend API, open `/sign-in?__clerk_ticket=…`, then delete the user afterward.
