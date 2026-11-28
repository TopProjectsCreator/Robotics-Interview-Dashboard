---
name: Assistant feature catalog must be embedded for production
description: The runtime Docker image copies only openapi.yaml's package.json; parse the spec at build time and embed the generated tool catalog.
---

`Dockerfile` copies `lib/api-spec/package.json` early and only the two `dist` folders plus `node_modules` into the runtime stage. A tool catalog that parses `lib/api-spec/openapi.yaml` at request time works in dev tests and returns zero tools in production.

**Why:** the production image has no OpenAPI YAML file, so runtime file parsing silently produced an empty catalog — all generated tools would have disappeared after deploy with no error.

**How to apply:** keep an embedded generated module (`assistantFeatureCatalog.generated.ts`) built from the spec, use it at runtime, and add a test that re-parses the spec and asserts the embedded names/methods/paths match. Use explicit `.ts` extensions in imports of generated modules because the Node test runner does not apply the repo's relative-import resolver hooks to every test file.
