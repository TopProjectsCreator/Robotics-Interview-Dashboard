---
name: Dashboard build memory
description: Production Vite build memory behavior in the shared workspace runner
---

The dashboard's production bundle build can need substantially more memory than its dev server, typecheck, or unit tests. A default-sized build has aborted at the 2 GiB V8 heap during transformation while the API and dashboard workflows were active. With an 8 GiB cgroup and about 2.8 GiB available, an earlier run completed with `NODE_OPTIONS=--max-old-space-size=2560` while those workflows remained active; a prior run completed using a 3 GiB heap after stopping them. In a later run, both the default heap and 2.5 GiB failed near the heap ceiling even with minification disabled, while a 3 GiB heap with `--minify false` completed. Adding a second HTML entry for a browser fixture can also push the build over that limit.

**Why:** The large dashboard bundle has a high heap floor, while the shared runner also hosts a development server, API service, language servers, and browser processes.

**How to apply:** Before a production build, account for current container usage and active language servers/workflows, not just the configured Node heap. A cap at or below 2.5 GiB may be insufficient; check actual headroom and use a larger heap only when the container limit supports it. Disabling minification can help, but does not replace adequate heap headroom. For isolated browser tests, prefer serving the fixture through Vite's dev server and the relevant API middleware rather than adding another input to the full production build. Avoid repeated retries after confirmed heap exhaustion.