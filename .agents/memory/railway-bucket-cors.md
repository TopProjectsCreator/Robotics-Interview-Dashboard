---
name: S3 bucket CORS for direct browser uploads
description: Presigned browser PUTs need bucket CORS; absence shows as preflight 200 with no Access-Control-Allow-Origin.
---

A presigned S3 PUT works from Node but a browser upload additionally needs bucket CORS. A preflight can return 200 with no `Access-Control-Allow-Origin`, which is the tell that CORS is missing, not that the signature is wrong.

**Why:** chat's same-origin `POST /api/storage/uploads` is unaffected, but the chunked upload and `mintUpload` flows PUT directly from the browser. On 2026-11-29 `GET /?cors` on the Railway bucket returned `404 NoSuchCORSConfiguration`, and `OPTIONS` with an `Origin` header returned no ACAO until CORS was configured.

**How to apply:** set it with an S3 `PUT /?cors` carrying `<CORSConfiguration><CORSRule>` with `<AllowedOrigin>` entries for the prod domain and local origins (`http://localhost:5173`, `http://localhost:8080`), `<AllowedMethod>PUT/GET/HEAD`, `<AllowedHeader>*</AllowedHeader>`, `<ExposeHeader>ETag`, and `<MaxAgeSeconds>3600`. Allow a short propagation delay before rechecking: `OPTIONS <bucket-url>/<key>` with `Origin` and `Access-Control-Request-Method: PUT` should echo `access-control-allow-origin` and `access-control-allow-methods`.
