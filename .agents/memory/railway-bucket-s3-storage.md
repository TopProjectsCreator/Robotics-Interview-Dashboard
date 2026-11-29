---
name: Railway bucket is a usable S3 storage backend
description: Railway buckets are S3-compatible; use the paid bucket via aws4fetch instead of quota-blocked Supabase Storage.
---

The `app-uploads` Railway bucket is a real, paid S3-compatible store and can replace Supabase Storage entirely. Supabase being over quota does not mean storage is unavailable.

**Why:** on 2026-11-29 both Supabase projects returned `exceed_egress_quota`, so `POST /api/storage/uploads` 503'd, while the Railway project already had an `app-uploads` bucket with 0 objects that no code path used. A tiny PUT/GET/DELETE/LIST via `aws4fetch` against its credentials succeeded immediately and with no code changes.

**How to apply:** discover it with `railway bucket info --bucket app-uploads --json` and `railway bucket credentials --bucket app-uploads --json` (keys: endpoint, region, bucketName, urlStyle, accessKeyId, secretAccessKey — never print the last two). For this project endpoint=`https://t3.storageapi.dev`, region=`auto`, urlStyle=`virtual-host`, and the actual bucket name is suffixed (e.g. `app-uploads-yttul8j7-brnc`), so the object URL is `https://<bucketName>.t3.storageapi.dev/<key>`. Configure `STORAGE_S3_ENDPOINT`, `STORAGE_S3_BUCKET`, `STORAGE_S3_ACCESS_KEY_ID`, `STORAGE_S3_SECRET_ACCESS_KEY`, plus optional `STORAGE_S3_REGION` and `STORAGE_S3_URL_STYLE`. Verify connectivity with a one-off script before refactoring anything.
