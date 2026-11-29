---
name: S3 backend as a Supabase-Storage-shaped shim
description: Keep objectStorage call sites unchanged by making the S3 client return the same Supabase Storage result shapes.
---

When swapping the object backend, implement the new client with the same surface as the slice of Supabase Storage the caller already uses, rather than rewriting every upload/download route.

**Why:** `objectStorage.ts` has ~20 call sites using `storage.from(bucket).upload/download/remove/list/createSignedUrl/createSignedUploadUrl` plus bucket setup. `s3StorageClient.ts` returns those same `{ error }` / `{ data, error }` shapes, so only `storageClientFor()` and the instance-order helper changed. Both "primary" and "secondary" resolve to the one bucket, so `/objects/secondary/...` paths keep resolving and failover is skipped to avoid duplicate attempts.

**How to apply:** bucket `createBucket`/`getBucket`/`updateBucket` are no-ops because Railway provisions the bucket. Presign with `client.sign(url, { method, aws: { signQuery: true } })` after setting `X-Amz-Expires` on the URL; query signing uses `UNSIGNED-PAYLOAD`, which lets the browser send arbitrary content types. Parse S3 `ListObjectsV2` XML yourself with a small tag helper; provide `id: key` so the existing `listUploads` filter keeps working. Keep the Supabase branch intact for environments without S3 env vars — the quota-fallback tests then still pass unchanged.
