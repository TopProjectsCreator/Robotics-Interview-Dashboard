---
name: OCR screenshots when model has no image input
description: Model can't view images; extract text with tesseract.js (already in node_modules) or rapidocr-onnxruntime; fetch GitHub issue images via gh.
---

This model **cannot read image input** (`read` on a PNG returns "this model does not support image input"). To analyze screenshots in issues, **extract text via OCR**. 

**Why:** issue #27's block pages couldn't be viewed; OCR recovered exactly what mattered (Securly block page, `securly://`, "Blocked by Category", `URL:`, the **reason/category**, hidden "Show more"). OCR output must be treated as transcription, not certain (confidence scores; **hidden UI like "Show more" contents aren't in pixels**). **Symptom:** image read fails; need text from screenshots.

**How to apply:** 
- **Fetch GitHub issue images**: `gh issue view N --json body -q .body | grep -oE 'https://github.com/user-attachments/assets/[0-9a-f-]+'` (gh body uses `user-attachments`, NOT `private-user-images` JWT URLs which are flaky/expire); download with `-H "Authorization: token $(gh auth token)"`. 
- **OCR**: **`tesseract.js` 6.0.1 is already in `node_modules/.pnpm`** (CJS `tesseract.min.js`, `createWorker('eng')`, **no top-level await in CJS**; `.mjs` ESM `import {createWorker}` failed on `.esm.min.js`, use `createRequire`/CJS); downloads `eng.traineddata` (network OK). OR install **`rapidocr-onnxruntime`** in a `uv venv` (**`apt-get`/`sudo apt-get install tesseract-ocr` blocked by Replit shim**; no nix tesseract). Replit forbids `apt-get`/`brew`. 
- `gh` CLI authenticated; `gh auth setup-git` to push/PR — **but user may forbid PR/push + revert** (see securly-anonymous-proxies-diagnosis.md). Memory filing still required.
