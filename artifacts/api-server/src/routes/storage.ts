import {
  AbortChunkUploadBody,
  AbortChunkUploadResponse,
  RequestUploadUrlBody,
  RequestUploadUrlResponse,
  UploadPartsRobotPreviewFileResponse,
  UploadCadModelFileResponse,
  CreateChunkUploadUrlBody,
  CreateChunkUploadUrlResponse,
  CompleteChunkUploadBody,
  CompleteChunkUploadResponse,
  GetCadStorageStatusResponse,
} from '@workspace/api-zod';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createReadStream, readFileSync } from 'node:fs';
import express, { Router, type IRouter, type Request, type Response } from 'express';
import { cadPreviewJobsTable, currentInstance, db, chunkedUploadsTable, teamsTable, teamAssessmentSubmissionsTable } from '@workspace/db';
import { materializeChunkedUpload } from '../lib/chunkedUploads';
import { logger } from "../lib/logger";
import { storageInstanceRestricted } from '../lib/objectStorage';
import { and, eq, lt } from 'drizzle-orm';
import { mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

import { requireCompleteCadconvertFaceSummary } from '../lib/cadconvertPreview';
import {
  MAX_STORAGE_UPLOAD_BYTES,
  hasSecondaryStorage,
  getCadStorageStatus,
  ObjectNotFoundError,
  ObjectStorageService,
  recordCadStorageFailover,
  recordCadStorageRecovery,
} from '../lib/objectStorage';
import {
  authenticatedInterviewerId,
  requestTeamId,
  requireAdmin,
  requireSiteOwner,
  requireWorkspaceAccess,
  requireWorkspaceAccessOrCoordinator,
} from "../middlewares/adminAuth";
import { accountById } from "../lib/interviewerAccounts";
import { validatePartsPreviewFile } from "../lib/partsRobotPreview";
import {
  cadFileMatchesKind,
  cadModelMaxBytes,
  resolveCadUploadKind,
} from "../lib/cadModels";
import {
  CHUNKED_UPLOAD_THRESHOLD_BYTES,
  chunkStoragePath,
  deleteChunkParts,
  getChunkUpload,
  getChunkUploadForTeam,
  isChunkUploadId,
  streamChunkedUpload,
} from "../lib/chunkedUploads";
import { isPrivateObjectReferenced } from "../lib/privateObjectReferences";
import { canReadTeamBrandingObject } from "../lib/teamBackgroundVisibility";
import { isTeamAssessmentFileReferenced } from "../lib/teamAssessmentRules";

const router: IRouter = Router();
const objectStorageService = new ObjectStorageService();

// Failover status is operator-only: no ordinary user (including Wolverines
// coordinators) should learn that uploads are being written to secondary storage.
router.get('/storage/cad-status', requireSiteOwner, async (req: Request, res: Response): Promise<void> => {
  const status = getCadStorageStatus();
  if (
    status.usingBackupStorage &&
    await objectStorageService.probePrimaryStorageWrite() &&
    recordCadStorageRecovery(status.lastFailoverAt)
  ) {
    req.log.info(
      { event: 'cad_storage_recovered', storageInstance: 'primary' },
      'Primary storage is healthy again for CAD uploads',
    );
  }
  res.json(GetCadStorageStatusResponse.parse(getCadStorageStatus()));
});

function hasAuthenticatedSession(
  req: Request,
): req is Request & { isAuthenticated: () => boolean } {
  if (
    !('isAuthenticated' in req) ||
    typeof req.isAuthenticated !== 'function'
  ) {
    return false;
  }

  return req.isAuthenticated();
}

/**
 * POST /storage/uploads/request-url
 *
 * Request a signed URL for file upload. Files live in Supabase Storage
 * (private bucket); the client sends JSON metadata (name, size,
 * contentType) — NOT the file — then uploads the file directly to the
 * returned signed URL. Requires auth so public callers cannot mint
 * write-capable URLs.
 */
const SIGNED_UPLOAD_MAX_BYTES = 200 * 1024 * 1024;

/**
 * Supabase quota outages surface as storage errors (currently: the team's
 * egress quota is exceeded, so the storage service is restricted). Tell the
 * browser plainly with a 503 instead of a generic 500 — the UI shows this
 * message, and nothing is lost: uploads and downloads resume at reset.
 */
const STORAGE_PAUSED_MESSAGE =
  'Uploads are busy right now. Nothing was lost — try again in a moment.';
function storageRestricted(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /exceed_egress_quota|spend ?caps?|restricted|quota exceeded|upgrade.*plan/i.test(message);
}

router.post(
  '/storage/uploads/request-url',
  async (req: Request, res: Response) => {
    if (!hasAuthenticatedSession(req)) {
      res.status(401).json({ error: 'Unauthorized' });

      return;
    }

    const parsed = RequestUploadUrlBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Missing or invalid required fields' });
      return;
    }
    if (parsed.data.size > SIGNED_UPLOAD_MAX_BYTES) {
      res.status(413).json({ error: 'File too big (max 200 MB)' });
      return;
    }

    try {
      const { name, size, contentType } = parsed.data;

      const { uploadURL, objectPath } = await objectStorageService.mintUpload();

      res.json(
        RequestUploadUrlResponse.parse({
          uploadURL,
          objectPath,
          metadata: { name, size, contentType },
        }),
      );
    } catch (error) {
      req.log.error({ err: error }, 'Error generating upload URL');
      if (storageRestricted(error)) { res.status(503).json({ error: STORAGE_PAUSED_MESSAGE }); return; }
      res.status(500).json({ error: 'Failed to generate upload URL' });
    }
  },
);

/**
 * POST /storage/uploads
 *
 * Upload a chat attachment through the API server (same-origin), which stores
 * it in Supabase Storage with the service key and returns the object path.
 * Used for ordinary chat files so browsers avoid cross-origin uploads.
 * Large Parasolid files use the authenticated signed-URL route above.
 * Requires auth. Body is raw media/document bytes (max 100 MB).
 */
const PARASOLID_PYTHON_PREVIEW_MAX_BYTES = 50 * 1024 * 1024;
const PARASOLID_XT_PREVIEW_MAX_BYTES = 200 * 1024 * 1024;
const PARASOLID_PREVIEW_MAX_OUTPUT_BYTES = 256 * 1024 * 1024;
const PARASOLID_PREVIEW_TIMEOUT_MS = 6 * 60_000;
const PARASOLID_PROGRESSIVE_PREVIEW_TIMEOUT_MS = 10 * 60_000;
const PARASOLID_PREVIEW_MAX_CONCURRENT = 1;
let activeParasolidPreviews = 0;
const PARASOLID_PREVIEW_WORKER_PATH = fileURLToPath(
  new URL('./parasolidPreviewWorker.py', import.meta.url),
);
const PARASOLID_PREVIEW_CADPROGRESSIVE_PATH = fileURLToPath(
  new URL('./native/cadprogressive', import.meta.url),
);
const PARASOLID_PROGRESSIVE_MAX_OUTPUT_BYTES = 384 * 1024 * 1024;
const PARASOLID_PROGRESSIVE_TTL_MS = 30 * 60_000;
const PARASOLID_PROGRESSIVE_MAX_CACHED_PREVIEWS = 2;
type ProgressiveTile = {
  id: string;
  bytes: number;
  triangles: number;
  center: [number, number, number];
  radius: number;
};
type ProgressivePreviewFiles = {
  root: string;
  expiresAt: number;
  tileIds: Set<string>;
};
const progressivePreviewFiles = new Map<string, ProgressivePreviewFiles>();

function removeProgressivePreview(previewId: string): void {
  const cached = progressivePreviewFiles.get(previewId);
  if (!cached) return;
  progressivePreviewFiles.delete(previewId);
  void rm(cached.root, { recursive: true, force: true }).catch(() => undefined);
}

function pruneProgressivePreviews(): void {
  const now = Date.now();
  for (const [previewId, cached] of progressivePreviewFiles) {
    if (cached.expiresAt <= now) removeProgressivePreview(previewId);
  }
}

const progressivePreviewSweep = setInterval(pruneProgressivePreviews, 60_000);
progressivePreviewSweep.unref();

function parseProgressiveManifest(value: unknown): {
  overviewBytes: number;
  detailBytes: number;
  triangles: number;
  tiles: ProgressiveTile[];
} {
  if (!value || typeof value !== 'object') {
    throw new Error('Progressive converter returned an invalid manifest');
  }
  const manifest = value as Record<string, unknown>;
  const integer = (candidate: unknown) =>
    typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate >= 0;
  if (
    manifest.version !== 1 ||
    !integer(manifest.overviewBytes) ||
    manifest.overviewBytes === 0 ||
    !integer(manifest.detailBytes) ||
    !integer(manifest.triangles) ||
    !Array.isArray(manifest.tiles) ||
    manifest.tiles.length === 0 ||
    manifest.tiles.length > 4096
  ) {
    throw new Error('Progressive converter returned an incomplete manifest');
  }
  const tiles = manifest.tiles.map((candidate): ProgressiveTile => {
    if (!candidate || typeof candidate !== 'object') {
      throw new Error('Progressive converter returned an invalid tile');
    }
    const tile = candidate as Record<string, unknown>;
    if (
      typeof tile.id !== 'string' ||
      !/^g\d+$/.test(tile.id) ||
      !integer(tile.bytes) ||
      tile.bytes === 0 ||
      !integer(tile.triangles) ||
      !Array.isArray(tile.center) ||
      tile.center.length !== 3 ||
      !tile.center.every((coordinate) => typeof coordinate === 'number' && Number.isFinite(coordinate)) ||
      typeof tile.radius !== 'number' ||
      !Number.isFinite(tile.radius) ||
      tile.radius < 0
    ) {
      throw new Error('Progressive converter returned an invalid tile');
    }
    return {
      id: tile.id,
      bytes: tile.bytes as number,
      triangles: tile.triangles as number,
      center: tile.center as [number, number, number],
      radius: tile.radius,
    };
  });
  if (new Set(tiles.map((tile) => tile.id)).size !== tiles.length) {
    throw new Error('Progressive converter returned duplicate tile IDs');
  }
  const detailBytes = tiles.reduce((total, tile) => total + tile.bytes, 0);
  if (detailBytes !== manifest.detailBytes) {
    throw new Error('Progressive converter returned inconsistent detail sizes');
  }
  const triangles = tiles.reduce((total, tile) => total + tile.triangles, 0);
  if (!Number.isSafeInteger(triangles) || triangles !== manifest.triangles) {
    throw new Error('Progressive converter returned inconsistent triangle counts');
  }
  return {
    overviewBytes: manifest.overviewBytes as number,
    detailBytes,
    triangles: manifest.triangles as number,
    tiles,
  };
}
/**
 * Well-known chat attachment content types. Chat accepts every file type, so
 * this is documentation of the formats with dedicated viewers, not an upload
 * allowlist.
 */
export const CHAT_UPLOAD_CONTENT_TYPES = [
  'image/*',
  'video/*',
  'audio/*',
  'application/pdf',
  'application/msword',
  'application/rtf',
  'application/vnd.ms-excel',
  'application/vnd.ms-powerpoint',
  'application/vnd.oasis.opendocument.presentation',
  'application/vnd.oasis.opendocument.spreadsheet',
  'application/vnd.oasis.opendocument.text',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/csv',
  'text/plain',
  'text/tab-separated-values',
  'model/gltf-binary',
  'model/stl',
  'model/obj',
  'model/ply',
  'application/ply',
  'model/3mf',
  'application/3mf',
  'application/vnd.ms-package.3dmanufacturing-3dmodel+xml',
  'model/x-parasolid',
  'model/step',
  'application/step',
  'application/x-step',
  'application/zip',
  'application/x-tar',
  'application/gzip',
  'application/x-gzip',
  'application/x-7z-compressed',
  'application/vnd.rar',
  'application/x-bzip2',
  'application/x-xz',
  'application/zstd',
  'text/calendar',
  'application/ics',
];
/**
 * Chat accepts any file type, including browser-reported vendor types and
 * missing types. Kept as a named guard for existing callers; the upload route
 * normalizes blank types to application/octet-stream instead of rejecting.
 */
export function isAllowedChatUploadType(_contentType: string): boolean {
  return true;
}
// HTML, XML, and script documents can execute when a browser opens the object
// URL directly. Store those bytes as plain text so "any file type" cannot turn
// into a same-origin script path. Every other MIME type is preserved.
const ACTIVE_CHAT_UPLOAD_CONTENT_TYPES = new Set([
  'application/ecmascript',
  'application/javascript',
  'application/xhtml+xml',
  'application/x-javascript',
  'application/xml',
  'text/ecmascript',
  'text/html',
  'text/javascript',
  'text/xml',
]);
export function chatUploadContentType(contentType: string): string {
  const normalized = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!normalized) return 'application/octet-stream';
  return ACTIVE_CHAT_UPLOAD_CONTENT_TYPES.has(normalized) ? 'text/plain' : normalized;
}
function isValidGlb(data: Buffer): boolean {
  return data.length >= 20 &&
    data.toString('ascii', 0, 4) === 'glTF' &&
    data.readUInt32LE(4) === 2 &&
    data.readUInt32LE(8) === data.length;
}
async function isValidGlbFile(filePath: string, fileSize: number): Promise<boolean> {
  if (fileSize < 20) return false;
  const file = await open(filePath, 'r');
  try {
    const header = Buffer.alloc(12);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    return bytesRead === header.length &&
      header.toString('ascii', 0, 4) === 'glTF' &&
      header.readUInt32LE(4) === 2 &&
      header.readUInt32LE(8) === fileSize;
  } finally {
    await file.close();
  }
}
export function isPlainMeshUpload(contentType: string): boolean {
  return isObjUpload(contentType) || isPlyUpload(contentType);
}
export function isObjUpload(contentType: string): boolean {
  return contentType === 'model/obj' || contentType === 'text/model/obj';
}
export function isPlyUpload(contentType: string): boolean {
  return contentType === 'model/ply' || contentType === 'application/ply';
}
export function meshKindFor(contentType: string): 'obj' | 'ply' {
  return isObjUpload(contentType) ? 'obj' : 'ply';
}
export function isThreeMfUpload(contentType: string): boolean {
  return (
    contentType === 'model/3mf' ||
    contentType === 'application/3mf' ||
    contentType === 'application/vnd.ms-package.3dmanufacturing-3dmodel+xml'
  );
}
function isValidStl(data: Buffer): boolean {
  if (data.length >= 84) {
    const triangleCount = data.readUInt32LE(80);
    if (triangleCount > 0 && 84 + triangleCount * 50 === data.length) return true;
  }

  if (data.length < 20) return false;
  const header = data.subarray(0, Math.min(512, data.length)).toString('ascii');
  const ending = data.subarray(Math.max(0, data.length - 128)).toString('ascii');
  return /^\s*solid(?:\s|$)/i.test(header) &&
    /\bendsolid(?:\s|$)[\s\S]*$/i.test(ending.trim()) &&
    data.includes('facet') &&
    data.includes('vertex');
}
/**
 * POST /storage/uploads/chunk-url
 *
 * Signed URL for one part of a chunked upload. The browser PUTs each part
 * straight to Supabase, so large files never pass through this process.
 */
router.post('/storage/uploads/chunk-url', requireAdmin, async (req: Request, res: Response) => {
  const parsed = CreateChunkUploadUrlBody.safeParse(req.body);
  if (!parsed.success || !isChunkUploadId(parsed.data.uploadId)) {
    res.status(400).json({ error: 'A valid uploadId and partIndex are required' });
    return;
  }
  try {
    let storageInstance = parsed.data.storageInstance ?? currentInstance();
    // If that instance is already known to be refusing storage work (over
    // quota), write to the other instance from the start. Minting can still
    // succeed on a restricted project while reads fail, so waiting for a
    // mint error is not enough - the parts would land where nothing can
    // read them back.
    if (storageInstanceRestricted(storageInstance) && hasSecondaryStorage()) {
      storageInstance = storageInstance === 'primary' ? 'secondary' : 'primary';
    }
    let signedUrl: string;
    try {
      signedUrl = await objectStorageService.mintChunkUpload(
        chunkStoragePath(parsed.data.uploadId, parsed.data.partIndex),
        storageInstance,
      );
    } catch (primaryError) {
      if (storageInstance !== 'primary' || !hasSecondaryStorage()) throw primaryError;
      storageInstance = 'secondary';
      signedUrl = await objectStorageService.mintChunkUpload(
        chunkStoragePath(parsed.data.uploadId, parsed.data.partIndex),
        storageInstance,
      );
    }
    if (
      parsed.data.purpose === 'cad' &&
      currentInstance() === 'primary' &&
      storageInstance === 'secondary' &&
      recordCadStorageFailover()
    ) {
      req.log.warn(
        { event: 'cad_storage_failover', storageInstance: 'secondary' },
        'CAD upload is using backup storage',
      );
    }
    res.json(CreateChunkUploadUrlResponse.parse({
      uploadId: parsed.data.uploadId,
      partIndex: parsed.data.partIndex,
      signedUrl,
      storageInstance,
    }));
  } catch (error) {
    req.log.error({ err: error }, 'Error minting chunk upload URL');
    if (storageRestricted(error)) { res.status(503).json({ error: STORAGE_PAUSED_MESSAGE }); return; }
    res.status(500).json({ error: 'Failed to prepare this upload part' });
  }
});

router.post('/storage/uploads/chunk-abort', requireAdmin, async (req: Request, res: Response) => {
  const parsed = AbortChunkUploadBody.safeParse(req.body);
  if (!parsed.success || !isChunkUploadId(parsed.data.uploadId)) {
    res.status(400).json({ error: 'A valid uploadId, part count, and storage instance are required' });
    return;
  }
  try {
    await deleteChunkParts(parsed.data.uploadId, parsed.data.totalParts, parsed.data.storageInstance);
    res.json(AbortChunkUploadResponse.parse({ ok: true }));
  } catch (error) {
    req.log.warn({ err: error, uploadId: parsed.data.uploadId }, 'Could not clean up incomplete chunk upload');
    res.status(500).json({ error: 'Incomplete upload cleanup failed' });
  }
});

/**
 * POST /storage/uploads/chunk-complete
 *
 * Record the manifest once every part is in storage. Returns the object
 * path to reference from chat messages or robot previews.
 */
router.post('/storage/uploads/chunk-complete', requireAdmin, async (req: Request, res: Response) => {
  const accountId = authenticatedInterviewerId(req);
  const account = accountId ? await accountById(accountId) : undefined;
  if (!account) { res.status(401).json({ error: 'Authentication required' }); return; }
  const parsed = CompleteChunkUploadBody.safeParse(req.body);
  if (!parsed.success || !isChunkUploadId(parsed.data.uploadId)) {
    res.status(400).json({ error: 'Upload manifest is incomplete' });
    return;
  }
  const { uploadId, fileName, contentType, sizeBytes, totalParts, partSizeBytes, storageInstance, purpose } = parsed.data;
  if (!fileName?.trim() || !Number.isFinite(totalParts) || totalParts < 1) {
    res.status(400).json({ error: 'Upload manifest is incomplete' });
    return;
  }
  const manifest = {
    fileName: fileName.trim().slice(0, 255),
    contentType: chatUploadContentType(contentType ?? '').slice(0, 100),
    sizeBytes: Number(sizeBytes) || 0,
    totalParts: Number(totalParts),
    partSizeBytes: Number(partSizeBytes) || 0,
    // Remember where the parts actually live so later reads (download,
    // preview conversion) go to the same instance.
    storageInstance: storageInstance ?? currentInstance(),
  };
  try {
    // Manifests carry the uploader's team; a foreign manifest under the same
    // uploadId is never overwritten, so teams cannot hijack each other's
    // uploads.
    const teamId = await requestTeamId(req);
    const existing = await getChunkUpload(uploadId);
    if (existing && !(await getChunkUploadForTeam(uploadId, teamId))) {
      res.status(403).json({ error: 'This upload belongs to another team' });
      return;
    }
    await db.insert(chunkedUploadsTable).values({ uploadId, teamId, ...manifest, createdBy: account.displayName })
      .onConflictDoUpdate({ target: chunkedUploadsTable.uploadId, set: manifest });
    if (purpose === 'cad' && currentInstance() === 'primary') {
      if (storageInstance === 'secondary' && recordCadStorageFailover()) {
        req.log.warn(
          { event: 'cad_storage_failover', storageInstance: 'secondary' },
          'CAD upload is using backup storage',
        );
      } else if (
        storageInstance === 'primary' &&
        recordCadStorageRecovery()
      ) {
        req.log.info(
          { event: 'cad_storage_recovered', storageInstance: 'primary' },
          'Primary storage is healthy again for CAD uploads',
        );
      }
    }
    const pathPrefix = storageInstance === 'secondary' && currentInstance() === 'primary'
      ? '/objects/chunk/secondary/'
      : '/objects/chunk/';
    res.status(201).json(CompleteChunkUploadResponse.parse({ objectPath: `${pathPrefix}${uploadId}` }));
  } catch (error) {
    req.log.error({ err: error }, 'Error finalising chunked upload');
    if (storageRestricted(error)) { res.status(503).json({ error: STORAGE_PAUSED_MESSAGE }); return; }
    res.status(500).json({ error: 'Upload could not be finalised' });
  }
});

router.post(
  '/storage/uploads',
  // Bounded to just over the single-upload threshold. The body parser stops
  // reading once the limit is passed, so an oversized request is refused
  // while it streams instead of after 100 MB has been buffered in this
  // process. Anything larger belongs on the chunked path.
  express.raw({ type: () => true, limit: CHUNKED_UPLOAD_THRESHOLD_BYTES + 1024 * 1024 }),
  requireAdmin,
  async (req: Request, res: Response) => {
    try {
      const data = req.body as Buffer | undefined;
      const contentType = chatUploadContentType(req.get('content-type') ?? '');
      if (!data || !Buffer.isBuffer(data) || data.length === 0) {
        res.status(400).json({ error: 'No attachment data received' });
        return;
      }
      if (contentType === 'model/gltf-binary' && !isValidGlb(data)) {
        res.status(400).json({ error: 'This is not a valid GLB 2.0 model' });
        return;
      }
      if (contentType === 'model/stl' && !isValidStl(data)) {
        res.status(400).json({ error: 'This is not a valid STL model' });
        return;
      }
      // A 3MF is a ZIP archive holding an XML model part. Checking it here means
      // a renamed file is rejected at upload instead of failing in the viewer.
      if (isThreeMfUpload(contentType) && !cadFileMatchesKind('three-mf', data)) {
        res.status(400).json({ error: 'This is not a valid 3MF model' });
        return;
      }
      if (isPlainMeshUpload(contentType) && !cadFileMatchesKind(meshKindFor(contentType), data)) {
        res.status(400).json({ error: `This is not a valid ${contentType.includes('obj') ? 'OBJ' : 'PLY'} model` });
        return;
      }
      if (data.length > CHUNKED_UPLOAD_THRESHOLD_BYTES) {
        const maxMb = Math.floor(CHUNKED_UPLOAD_THRESHOLD_BYTES / (1024 * 1024));
        res.status(413).json({
          error: `File too big for a single upload (max ${maxMb} MB). Send it as a chunked upload instead.`,
        });
        return;
      }
      const objectPath = await objectStorageService.uploadChatImage(data, contentType);
      res.status(201).json({ objectPath });
    } catch (error) {
      req.log.error({ err: error }, 'Error storing uploaded attachment');
      if (storageRestricted(error)) { res.status(503).json({ error: STORAGE_PAUSED_MESSAGE }); return; }
      res.status(500).json({ error: 'Upload failed on the server' });
    }
  },
);

/**
 * POST /storage/parts-robot-previews
 *
 * Store a validated image or supported CAD file for the authenticated Parts
 * workspace. The returned object path remains private and is served only by
 * the admin-gated /storage/objects route.
 */
router.post(
  '/storage/parts-robot-previews',
  requireAdmin,
  // The storage bucket refuses anything over its own file_size_limit, so
  // buffering more than that here only risked the API process. Larger
  // previews go through the chunked upload endpoints.
  express.raw({ type: 'application/octet-stream', limit: MAX_STORAGE_UPLOAD_BYTES + 1024 * 1024 }),
  async (req: Request, res: Response): Promise<void> => {
    const data = req.body as Buffer | undefined;
    if (!data || !Buffer.isBuffer(data)) {
      res.status(400).json({ error: 'No preview file data received' });
      return;
    }
    if (data.length > MAX_STORAGE_UPLOAD_BYTES) {
      res.status(413).json({
        error: `File too big for a single upload (max ${Math.floor(MAX_STORAGE_UPLOAD_BYTES / (1024 * 1024))} MB). Send it as a chunked upload instead.`,
      });
      return;
    }
    const fileName = typeof req.query.fileName === 'string' ? req.query.fileName.trim() : '';
    const contentType = typeof req.query.contentType === 'string'
      ? req.query.contentType.trim().toLowerCase()
      : '';
    const validationError = validatePartsPreviewFile(fileName, contentType, data);
    if (validationError) {
      res.status(
        validationError.includes('upload limit') ? 413 : 400,
      ).json({ error: validationError });
      return;
    }
    try {
      const objectPath = await objectStorageService.uploadChatImage(data, contentType);
      res.status(201).json(UploadPartsRobotPreviewFileResponse.parse({ objectPath }));
    } catch (error) {
      req.log.error({ err: error }, 'Robot preview upload failed');
      if (storageRestricted(error)) { res.status(503).json({ error: STORAGE_PAUSED_MESSAGE }); return; }
      res.status(500).json({ error: 'Unable to store this robot preview.' });
    }
  },
);

/**
 * POST /storage/cad-models
 *
 * Store a CAD file for the CAD workspace. The extension picks the renderer, so
 * both the extension and the bytes are validated before anything is written.
 * Larger CAD files should use the chunked upload endpoints instead so they never
 * pass through this process.
 */
const CAD_UPLOAD_MAX_BYTES = 200 * 1024 * 1024;

router.post(
  '/storage/cad-models',
  requireWorkspaceAccess('cad'),
  // Same reasoning as the other single-request uploads: never buffer more
  // than the storage bucket can actually hold. Bigger CAD files use the
  // chunked endpoints so they never pass through this process at all.
  express.raw({ type: 'application/octet-stream', limit: MAX_STORAGE_UPLOAD_BYTES + 1024 * 1024 }),
  async (req: Request, res: Response): Promise<void> => {
    const data = req.body as Buffer | undefined;
    if (!data || !Buffer.isBuffer(data)) {
      res.status(400).json({ error: 'No CAD file data received' });
      return;
    }
    const fileName = typeof req.query.fileName === 'string' ? req.query.fileName.trim() : '';
    const contentType = typeof req.query.contentType === 'string'
      ? req.query.contentType.trim().toLowerCase()
      : '';
    const resolved = resolveCadUploadKind(fileName, contentType);
    if ('error' in resolved) {
      res.status(400).json({ error: resolved.error });
      return;
    }
    const { kind } = resolved;
    if (data.length === 0) {
      res.status(400).json({ error: 'The CAD file is empty' });
      return;
    }
    if (data.length > MAX_STORAGE_UPLOAD_BYTES) {
      res.status(413).json({
        error: `File too big for a single upload (max ${Math.floor(MAX_STORAGE_UPLOAD_BYTES / (1024 * 1024))} MB). Send it as a chunked upload instead.`,
      });
      return;
    }
    if (data.length > CAD_UPLOAD_MAX_BYTES) {
      res.status(413).json({ error: 'File too big (max 200 MB)' });
      return;
    }
    const maxBytes = cadModelMaxBytes(kind);
    if (maxBytes !== null && data.length > maxBytes) {
      res.status(413).json({
        error: `This file exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MB limit for its type.`,
      });
      return;
    }
    if (!cadFileMatchesKind(kind, data)) {
      res.status(400).json({ error: `This is not a valid ${kind.toUpperCase()} model` });
      return;
    }
    try {
      const uploadInstance = currentInstance();
      const objectPath = await objectStorageService.uploadChatImage(data, resolved.contentType);
      if (uploadInstance === 'primary') {
        if (objectPath.startsWith('/objects/secondary/') && recordCadStorageFailover()) {
          req.log.warn(
            { event: 'cad_storage_failover', storageInstance: 'secondary' },
            'CAD upload is using backup storage',
          );
        } else if (!objectPath.startsWith('/objects/secondary/') && recordCadStorageRecovery()) {
          req.log.info(
            { event: 'cad_storage_recovered', storageInstance: 'primary' },
            'Primary storage is healthy again for CAD uploads',
          );
        }
      }
      res.status(201).json(UploadCadModelFileResponse.parse({
        objectPath,
        contentType: resolved.contentType,
        sizeBytes: data.length,
      }));
    } catch (error) {
      req.log.error({ err: error }, 'CAD model upload failed');
      if (storageRestricted(error)) { res.status(503).json({ error: STORAGE_PAUSED_MESSAGE }); return; }
      res.status(500).json({ error: 'Unable to store this CAD file' });
    }
  },
);

/**
 * POST /storage/cad-preview-from-object
 *
 * Starts a server-side preview build for a CAD file that is ALREADY stored.
 * The old flow downloaded the source into the browser tab and uploaded it
 * back, so a 1 GB model meant 1 GB down plus 1 GB up before any conversion
 * started - which is why big files stalled or failed outright.
 *
 * Conversion is CPU-bound and can take many minutes on a big model, so it
 * runs as a JOB: this returns a job id immediately, the client polls
 * GET /storage/cad-preview-from-object/:jobId, and the preview is served
 * when it is ready. The browser only ever receives the small result.
 */
/**
 * Which storage instance holds a stored object ("secondary" when the path
 * says so, otherwise the current one).
 */
function objectStorageInstanceFor(objectPath: string): 'primary' | 'secondary' | null {
  if (objectPath.startsWith('/objects/secondary/')) return 'secondary';
  if (objectPath.startsWith('/objects/chunk/secondary/')) return 'secondary';
  return null;
}

/**
 * Reads a finished preview manifest back from storage. This is what makes a
 * preview survive an instance restart: the job map is in memory, the
 * preview itself is not.
 */
/** Reads one persisted preview file (overview or tile) back from storage. */
async function readPreviewObject(previewId: string, name: string): Promise<Buffer | null> {
  for (const instance of ['primary', 'secondary'] as const) {
    try {
      const stored = await objectStorageService.readFromPath(`previews/${previewId}/${name}`, instance);
      if (stored) return stored.data;
    } catch {
      // Try the next instance.
    }
  }
  return null;
}

async function readPersistedPreview(
  previewId: string,
): Promise<{ overviewBytes: number; detailBytes: number; triangles: number; tiles: unknown[] } | null> {
  for (const instance of ['primary', 'secondary'] as const) {
    try {
      const stored = await objectStorageService.readFromPath(`previews/${previewId}/manifest.json`, instance);
      if (!stored) continue;
      return JSON.parse(stored.data.toString('utf8')) as {
        overviewBytes: number;
        detailBytes: number;
        triangles: number;
        tiles: unknown[];
      };
    } catch {
      // Try the next instance.
    }
  }
  return null;
}

/** The model is larger than this server can convert; not a failure to hide. */
class PreviewTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PreviewTooLargeError";
    Object.setPrototypeOf(this, PreviewTooLargeError.prototype);
  }
}

type CadPreviewManifest = {
  overviewBytes: number;
  detailBytes: number;
  triangles: number;
  tiles: unknown[];
};
const CAD_PREVIEW_JOB_TTL_MS = 2 * 60 * 60 * 1000;

/**
 * The job lives in the database, not in process memory: a free instance is
 * restarted by the platform from time to time, and converting a very large
 * model takes many minutes. In memory, a restart threw the work away and
 * the conversion could start over forever. On disk the job survives, and
 * resumeStalePreviewJobs picks it back up on the next boot.
 */
async function readCadPreviewJob(jobId: string) {
  const [job] = await db.select().from(cadPreviewJobsTable)
    .where(eq(cadPreviewJobsTable.id, jobId)).limit(1);
  return job ?? null;
}

async function writeCadPreviewJob(
  jobId: string,
  patch: {
    status?: "preparing" | "ready" | "failed";
    previewId?: string | null;
    error?: string | null;
    manifest?: CadPreviewManifest | null;
  },
): Promise<void> {
  await db.update(cadPreviewJobsTable)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(cadPreviewJobsTable.id, jobId));
}

async function pruneCadPreviewJobs(): Promise<void> {
  const cutoff = new Date(Date.now() - CAD_PREVIEW_JOB_TTL_MS);
  await db.delete(cadPreviewJobsTable)
    .where(and(
      lt(cadPreviewJobsTable.updatedAt, cutoff),
      eq(cadPreviewJobsTable.status, "ready"),
    ));
}

router.post(
  '/storage/cad-preview-from-object',
  requireWorkspaceAccessOrCoordinator('cad'),
  async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { objectPath?: unknown; format?: unknown };
    const teamId = await requestTeamId(req);
    const objectPath = typeof body.objectPath === 'string' ? body.objectPath.trim() : '';
    const formatHeader = typeof body.format === 'string' ? body.format.toLowerCase() : '';
    const sourceFormat = formatHeader === 'x_t' || formatHeader === 'x-b'
      ? (formatHeader === 'x_t' ? 'x_t' : 'x_b')
      : null;
    if (!objectPath) {
      res.status(400).json({ error: 'An object path is required' });
      return;
    }
    if (!sourceFormat) {
      res.status(400).json({ error: 'Parasolid format must be x_t or x_b' });
      return;
    }
    await pruneCadPreviewJobs();
    const jobId = randomUUID();
    await db.insert(cadPreviewJobsTable).values({
      id: jobId,
      teamId,
      objectPath,
      format: sourceFormat,
      status: 'preparing',
    }).onConflictDoNothing();

    // Run the conversion in the background: a big model can take many
    // minutes, and the browser should never be stuck on one request.
    void runCadPreviewJob(jobId, objectPath, sourceFormat);
    res.status(202).json({ jobId, status: 'preparing' });
  },
);

/**
 * Converts one stored CAD file into a progressive preview. Runs in the
 * background and records its result on the job row, so a restart
 * mid-conversion loses nothing: the job is picked up again on the next boot.
 */
/**
 * How large a source model this server may convert.
 *
 * The converter needs roughly three times the source size in memory, and the
 * API process needs its own share of the box. Converting a model that cannot
 * fit does not fail politely: the process is killed and the platform restarts
 * the service, turning one big file into a restart loop. So the size is
 * checked first and an oversized model is reported instead of attempted.
 *
 * The limit scales with the machine: a bigger Render instance converts
 * bigger models with no code change.
 */
function maxPreviewSourceBytes(): number {
  const configured = Number(process.env.CAD_PREVIEW_MAX_SOURCE_MB);
  if (Number.isFinite(configured) && configured > 0) {
    return Math.floor(configured * 1024 * 1024);
  }
  const megabyte = 1024 * 1024;
  const available = usableMemoryBytes();
  if (available === null) {
    // No limit could be read: assume a small instance rather than trusting
    // the host's memory, which is what made a 512 MB box look unlimited.
    return 48 * megabyte;
  }
  if (available >= 3 * 1024 * megabyte) return 600 * megabyte;
  if (available >= 1536 * megabyte) return 200 * megabyte;
  // A 512 MB instance: only small models fit alongside the API process.
  return 48 * megabyte;
}

/**
 * The memory this container may actually use.
 *
 * `os.totalmem()` inside a container reports the HOST's memory, not the
 * limit the container is held to, so trusting it made a 512 MB instance look
 * like it had many gigabytes. The cgroup limit is the real number.
 */
function usableMemoryBytes(): number | null {
  for (const path of ["/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"]) {
    try {
      const raw = readFileSync(path, "utf8").trim();
      if (raw === "max") continue;
      const value = Number(raw);
      // A cgroup limit of a huge number means "no limit set".
      if (Number.isFinite(value) && value > 0 && value < Number.MAX_SAFE_INTEGER) {
        return value;
      }
    } catch {
      // No cgroup file at this path; try the next one.
    }
  }
  return null;
}

async function runCadPreviewJob(jobId: string, objectPath: string, sourceFormat: "x_t" | "x_b"): Promise<void> {
    void (async () => {
      let tempRoot: string | null = null;
      try {
        tempRoot = await mkdtemp(join(tmpdir(), 'robotics-cad-preview-'));
        const inputPath = join(tempRoot, sourceFormat === 'x_t' ? 'source.x_t' : 'source.x_b');
        // Paths look like /objects/chunk/<uploadId> or
        // /objects/chunk/secondary/<uploadId> (the instance segment sits
        // between "chunk" and the upload id).
        const chunkParts = objectPath.replace(/^\/objects\//, '').split('/');
        let chunkId: string | null = null;
        if (chunkParts[0] === 'chunk') {
          chunkId = chunkParts[1] === 'secondary' ? (chunkParts[2] ?? null) : (chunkParts[1] ?? null);
        }
        if (chunkId) {
          // Sign the parts on the instance that actually holds them.
          const { getChunkUpload } = await import('../lib/chunkedUploads');
          const manifest = await getChunkUpload(chunkId);
          const partsInstance = manifest?.storageInstance === 'secondary' ? 'secondary' : 'primary';
          await materializeChunkedUpload(
            chunkId,
            inputPath,
            (path) => objectStorageService.signDownloadUrl(path, 900, partsInstance),
          );
        } else {
          await objectStorageService.downloadObjectToFile(objectPath, inputPath);
        }
        const sourceBytes = (await stat(inputPath)).size;
        const limit = maxPreviewSourceBytes();
        if (sourceBytes > limit) {
          throw new PreviewTooLargeError(
            `This model is ${Math.round(sourceBytes / (1024 * 1024))} MB; previews on this server are limited to ${Math.round(limit / (1024 * 1024))} MB. Download the file instead.`,
          );
        }
        const progressiveDir = join(tempRoot, 'progressive');
        const output = await new Promise<string>((resolve, reject) => {
          execFile(
            PARASOLID_PREVIEW_CADPROGRESSIVE_PATH,
            [
              inputPath,
              progressiveDir,
              '--sag',
              '0.01',
              '--angle',
              '8',
              '--overview-sag',
              '0.8',
              '--overview-angle',
              '20',
            ],
            {
              timeout: PARASOLID_PROGRESSIVE_PREVIEW_TIMEOUT_MS,
              maxBuffer: 4 * 1024 * 1024,
              windowsHide: true,
              env: {
                ...process.env,
                RAYON_NUM_THREADS: '2',
                XT_NO_COONS: '1',
              },
            },
            (error, stdout, stderr) => {
              if (error) reject(error);
              else resolve(`${stdout}\n${stderr}`);
            },
          );
        });
        requireCompleteCadconvertFaceSummary(output);
        const rawManifest = JSON.parse(
          await readFile(join(progressiveDir, 'manifest.json'), 'utf8'),
        ) as unknown;
        const manifest = parseProgressiveManifest(rawManifest);
        const totalBytes = manifest.overviewBytes + manifest.detailBytes;
        if (totalBytes > PARASOLID_PROGRESSIVE_MAX_OUTPUT_BYTES) {
          throw new Error('The progressive converter returned an oversized preview');
        }
        const overviewPath = join(progressiveDir, 'overview.glb');
        const overviewStat = await stat(overviewPath);
        if (
          overviewStat.size !== manifest.overviewBytes ||
          !(await isValidGlbFile(overviewPath, overviewStat.size))
        ) {
          throw new Error('The progressive converter returned an invalid overview GLB');
        }
        for (const tile of manifest.tiles) {
          const tilePath = join(progressiveDir, 'tiles', `${tile.id}.glb`);
          const tileStat = await stat(tilePath);
          if (tileStat.size !== tile.bytes || !(await isValidGlbFile(tilePath, tileStat.size))) {
            throw new Error(`The progressive converter returned an invalid tile ${tile.id}`);
          }
        }
        while (progressivePreviewFiles.size >= PARASOLID_PROGRESSIVE_MAX_CACHED_PREVIEWS) {
          const oldestId = progressivePreviewFiles.keys().next().value;
          if (!oldestId) break;
          removeProgressivePreview(oldestId);
        }
        // Deterministic id: the same stored file always maps to the same
        // preview, so a finished preview can be found again after a restart.
        const previewId = createHash('sha1')
          .update(`${objectPath}:${sourceFormat}`)
          .digest('hex')
          .slice(0, 32);
        progressivePreviewFiles.set(previewId, {
          root: tempRoot,
          expiresAt: Date.now() + PARASOLID_PROGRESSIVE_TTL_MS,
          tileIds: new Set(manifest.tiles.map((tile) => tile.id)),
        });
        // Persist the finished preview to storage: the local temp copy dies
        // with the instance, and a 10-minute conversion must not be lost
        // because the free instance restarted.
        try {
          const previewRoot = `previews/${previewId}`;
          const target = objectStorageInstanceFor(objectPath) ?? 'primary';
          await objectStorageService.uploadToPath(
            `${previewRoot}/overview.glb`,
            await readFile(overviewPath),
            'model/gltf-binary',
            target,
          );
          for (const tile of manifest.tiles) {
            await objectStorageService.uploadToPath(
              `${previewRoot}/tiles/${tile.id}.glb`,
              await readFile(join(progressiveDir, 'tiles', `${tile.id}.glb`)),
              'model/gltf-binary',
              target,
            );
          }
          await objectStorageService.uploadToPath(
            `${previewRoot}/manifest.json`,
            Buffer.from(JSON.stringify({
              overviewBytes: manifest.overviewBytes,
              detailBytes: manifest.detailBytes,
              triangles: manifest.triangles,
              tiles: manifest.tiles,
            }), 'utf8'),
            'application/json',
            target,
          );
        } catch (persistError) {
          logger.warn({ err: persistError, jobId }, 'Could not persist the CAD preview to storage');
        }
        tempRoot = null;
        await writeCadPreviewJob(jobId, {
          status: 'ready',
          previewId,
          manifest: {
            overviewBytes: manifest.overviewBytes,
            detailBytes: manifest.detailBytes,
            triangles: manifest.triangles,
            tiles: manifest.tiles,
          },
        });
      } catch (error) {
        logger.error({ err: error, jobId }, 'Stored CAD preview failed');
        if (tempRoot) {
          await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
        }
        await writeCadPreviewJob(jobId, {
          status: 'failed',
          error: error instanceof PreviewTooLargeError
            ? error.message
            : 'Could not build a preview for this CAD file.',
        });
      }
    })();
}

/**
 * Restarts conversions that were interrupted by a restart. A job left
 * "preparing" means the process died mid-conversion, so it is picked back
 * up here; without this a long conversion on a free instance could restart
 * forever and never finish.
 */
export async function resumeStalePreviewJobs(): Promise<void> {
  try {
    const stale = await db.select().from(cadPreviewJobsTable)
      .where(eq(cadPreviewJobsTable.status, 'preparing'))
      .limit(10);
    for (const job of stale) {
      if (job.format !== 'x_t' && job.format !== 'x_b') continue;
      logger.warn({ jobId: job.id }, 'Resuming an interrupted CAD preview job');
      void runCadPreviewJob(job.id, job.objectPath, job.format);
    }
  } catch (error) {
    logger.error({ err: error }, 'Could not resume interrupted CAD preview jobs');
  }
}

/**
 * GET /storage/cad-preview-from-object/:jobId
 *
 * Reports on a preview build. "ready" means the progressive preview is
 * available and can be rendered by the client.
 */
router.get(
  '/storage/cad-preview-from-object/:jobId',
  requireWorkspaceAccessOrCoordinator('cad'),
  async (req: Request, res: Response) => {
    const jobId = typeof req.params.jobId === 'string' ? req.params.jobId : '';
    const job = await readCadPreviewJob(jobId);
    if (!job) {
      // The instance may have restarted mid-conversion. A finished preview
      // was persisted to storage, so look there before giving up.
      const persisted = await readPersistedPreview(jobId);
      if (persisted) {
        res.json({ status: 'ready', previewId: jobId, ...persisted, elapsedMs: 0 });
        return;
      }
      res.status(404).json({ error: 'Preview job not found. Start a new preview.' });
      return;
    }
    res.json({
      status: job.status,
      ...(job.previewId ? { previewId: job.previewId } : {}),
      ...(job.manifest ? job.manifest : {}),
      ...(job.error ? { error: job.error } : {}),
      elapsedMs: Date.now() - job.updatedAt.getTime(),
    });
  },
);

/**
 * POST /storage/parasolid-preview
 *
 * Convert a private Parasolid attachment locally. Large X_T files use the
 * bundled strict-tolerance CAD converter; smaller files and X_B retain the
 * existing local worker. The temporary GLB is returned only to the requester.
 *
 * Gated on CAD workspace access, plus coordinators, because the CAD library can
 * be opened up to other roles in settings and they still need Parasolid
 * previews to work. Coordinators keep access even if CAD is later locked.
 */
router.post(
  '/storage/parasolid-preview',
  requireWorkspaceAccessOrCoordinator('cad'),
  express.raw({ type: 'model/x-parasolid', limit: PARASOLID_XT_PREVIEW_MAX_BYTES }),
  async (req: Request, res: Response) => {
    let data = req.body as Buffer | undefined;
    let retainTempRoot = false;
    const formatHeader = req.get('x-parasolid-format')?.toLowerCase();
    const sourceFormat = formatHeader === 'x-t' || formatHeader === 'x-b' ? formatHeader : null;

    if (!sourceFormat) {
      res.status(400).json({ error: 'Parasolid format must be x_t or x_b' });
      return;
    }
    if (!data || !Buffer.isBuffer(data) || data.length === 0) {
      res.status(400).json({ error: 'No Parasolid model data received' });
      return;
    }
    const inputBytes = data.length;
    const formatLimit = sourceFormat === 'x-t'
      ? PARASOLID_XT_PREVIEW_MAX_BYTES
      : PARASOLID_PYTHON_PREVIEW_MAX_BYTES;
    if (inputBytes > formatLimit) {
      const limitLabel = sourceFormat === 'x-t' ? '200 MB' : '50 MB';
      res.status(413).json({
        error: `Inline ${sourceFormat === 'x-t' ? 'X_T' : 'X_B'} previews are limited to ${limitLabel}; download the CAD file instead`,
      });
      return;
    }
    if (activeParasolidPreviews >= PARASOLID_PREVIEW_MAX_CONCURRENT) {
      res.status(429).json({ error: 'The local CAD preview converter is busy; try again shortly' });
      return;
    }

    activeParasolidPreviews += 1;
    let tempRoot: string | null = null;
    try {
      tempRoot = await mkdtemp(join(tmpdir(), 'robotics-parasolid-preview-'));
      const inputPath = join(tempRoot, sourceFormat === 'x-t' ? 'source.x_t' : 'source.x_b');
      const outputPath = join(tempRoot, 'preview');
      await writeFile(inputPath, data, { mode: 0o600 });
      data = undefined;
      req.body = undefined;

      const useCadconvert = sourceFormat === 'x-t' &&
        inputBytes > PARASOLID_PYTHON_PREVIEW_MAX_BYTES;
      let glbPath: string;
      let partial = false;
      if (useCadconvert) {
        pruneProgressivePreviews();
        const progressiveDir = join(tempRoot, 'progressive');
        const output = await new Promise<string>((resolve, reject) => {
          execFile(
            PARASOLID_PREVIEW_CADPROGRESSIVE_PATH,
            [
              inputPath,
              progressiveDir,
              '--sag',
              '0.01',
              '--angle',
              '8',
              '--overview-sag',
              '0.8',
              '--overview-angle',
              '20',
            ],
            {
              timeout: PARASOLID_PROGRESSIVE_PREVIEW_TIMEOUT_MS,
              maxBuffer: 4 * 1024 * 1024,
              windowsHide: true,
              env: {
                ...process.env,
                RAYON_NUM_THREADS: '2',
                XT_NO_COONS: '1',
              },
            },
            (error, stdout, stderr) => {
              if (error) reject(error);
              else resolve(`${stdout}\n${stderr}`);
            },
          );
        });
        requireCompleteCadconvertFaceSummary(output);
        const rawManifest = JSON.parse(
          await readFile(join(progressiveDir, 'manifest.json'), 'utf8'),
        ) as unknown;
        const manifest = parseProgressiveManifest(rawManifest);
        const totalBytes = manifest.overviewBytes + manifest.detailBytes;
        if (totalBytes > PARASOLID_PROGRESSIVE_MAX_OUTPUT_BYTES) {
          throw new Error('The progressive converter returned an oversized preview');
        }
        const overviewPath = join(progressiveDir, 'overview.glb');
        const overviewStat = await stat(overviewPath);
        if (
          overviewStat.size !== manifest.overviewBytes ||
          !(await isValidGlbFile(overviewPath, overviewStat.size))
        ) {
          throw new Error('The progressive converter returned an invalid overview GLB');
        }
        for (const tile of manifest.tiles) {
          const tilePath = join(progressiveDir, 'tiles', `${tile.id}.glb`);
          const tileStat = await stat(tilePath);
          if (
            tileStat.size !== tile.bytes ||
            !(await isValidGlbFile(tilePath, tileStat.size))
          ) {
            throw new Error(`The progressive converter returned an invalid tile ${tile.id}`);
          }
        }

        while (progressivePreviewFiles.size >= PARASOLID_PROGRESSIVE_MAX_CACHED_PREVIEWS) {
          const oldestId = progressivePreviewFiles.keys().next().value;
          if (!oldestId) break;
          removeProgressivePreview(oldestId);
        }
        const previewId = randomUUID();
        progressivePreviewFiles.set(previewId, {
          root: tempRoot,
          expiresAt: Date.now() + PARASOLID_PROGRESSIVE_TTL_MS,
          tileIds: new Set(manifest.tiles.map((tile) => tile.id)),
        });
        retainTempRoot = true;
        res
          .status(200)
          .setHeader('Cache-Control', 'private, no-store')
          .json({
            previewId,
            overviewBytes: manifest.overviewBytes,
            detailBytes: manifest.detailBytes,
            triangles: manifest.triangles,
            tiles: manifest.tiles,
          });
        return;
      } else {
        glbPath = join(tempRoot, 'preview.glb');
        await new Promise<void>((resolve, reject) => {
          execFile(
            'python',
            [PARASOLID_PREVIEW_WORKER_PATH, inputPath, outputPath],
            {
              timeout: PARASOLID_PREVIEW_TIMEOUT_MS,
              maxBuffer: 256 * 1024,
              windowsHide: true,
            },
            (error) => error ? reject(error) : resolve(),
          );
        });
        const previewReport = JSON.parse(
          await readFile(join(outputPath, 'preview-report.json'), 'utf8'),
        ) as { partial?: unknown };
        partial = previewReport.partial === true;
        glbPath = join(outputPath, 'preview.glb');
      }

      const glbStat = await stat(glbPath);
      if (
        glbStat.size > PARASOLID_PREVIEW_MAX_OUTPUT_BYTES ||
        !(await isValidGlbFile(glbPath, glbStat.size))
      ) {
        throw new Error('The local converter returned an invalid or oversized preview');
      }

      res
        .status(200)
        .setHeader('Content-Type', 'model/gltf-binary')
        .setHeader('Content-Length', String(glbStat.size))
        .setHeader('Cache-Control', 'private, no-store')
        .setHeader('X-Parasolid-Preview-Partial', partial ? 'true' : 'false');
      await pipeline(createReadStream(glbPath), res);
    } catch (error) {
      req.log.warn({ err: error, sourceFormat }, 'Parasolid preview conversion failed');
      if (res.headersSent) return;
      const workerError = error as NodeJS.ErrnoException & { killed?: boolean };
      const timedOut = workerError.killed || workerError.code === 'ETIMEDOUT';
      const unavailable = workerError.code === 'ENOENT';
      res.status(unavailable ? 503 : timedOut ? 504 : 422).json({
        error: unavailable
          ? 'The local Parasolid preview converter is unavailable. Download the CAD file instead.'
          : timedOut
            ? 'Parasolid preview conversion took too long. Download the CAD file instead.'
            : 'This Parasolid model could not be converted for inline preview. Download it to open in CAD.',
      });
    } finally {
      activeParasolidPreviews -= 1;
      if (tempRoot) {
        if (!retainTempRoot) {
          await rm(tempRoot, { recursive: true, force: true }).catch((error) => {
            req.log.warn({ err: error }, 'Could not remove temporary Parasolid preview files');
          });
        }
      }
    }
  },
);

router.get(
  '/storage/parasolid-preview/:previewId/overview',
  requireAdmin,
  async (req: Request, res: Response) => {
    pruneProgressivePreviews();
    const previewId = Array.isArray(req.params.previewId)
      ? req.params.previewId[0]
      : req.params.previewId;
    const cached = progressivePreviewFiles.get(previewId);
    if (!cached) {
      // The instance restarted and the local copy is gone; the persisted
      // copy in storage is the same preview, so serve that instead of
      // failing the preview.
      const stored = await readPreviewObject(previewId, 'overview.glb');
      if (!stored) {
        res.status(404).json({ error: 'This progressive CAD preview has expired' });
        return;
      }
      res
        .status(200)
        .setHeader('Content-Type', 'model/gltf-binary')
        .setHeader('Content-Length', String(stored.length))
        .setHeader('Cache-Control', 'private, max-age=3600');
      res.end(stored);
      return;
    }
    cached.expiresAt = Date.now() + PARASOLID_PROGRESSIVE_TTL_MS;
    const overviewPath = join(cached.root, 'progressive', 'overview.glb');
    try {
      const overviewStat = await stat(overviewPath);
      res
        .status(200)
        .setHeader('Content-Type', 'model/gltf-binary')
        .setHeader('Content-Length', String(overviewStat.size))
        .setHeader('Cache-Control', 'private, no-store');
      await pipeline(createReadStream(overviewPath), res);
    } catch (error) {
      req.log.warn({ err: error, previewId }, 'Could not serve progressive CAD overview');
      if (!res.headersSent) res.status(404).json({ error: 'Preview overview not found' });
    }
  },
);

router.get(
  '/storage/parasolid-preview/:previewId/tiles/:tileId',
  requireAdmin,
  async (req: Request, res: Response) => {
    pruneProgressivePreviews();
    const previewId = Array.isArray(req.params.previewId)
      ? req.params.previewId[0]
      : req.params.previewId;
    const tileId = Array.isArray(req.params.tileId)
      ? req.params.tileId[0]
      : req.params.tileId;
    const cached = progressivePreviewFiles.get(previewId);
    if (!cached || !cached.tileIds.has(tileId) || !/^g\d+$/.test(tileId)) {
      // The local copy is gone (instance restarted); the persisted copy in
      // storage is the same tile.
      const stored = await readPreviewObject(previewId, `tiles/${tileId}.glb`);
      if (stored) {
        res
          .status(200)
          .setHeader('Content-Type', 'model/gltf-binary')
          .setHeader('Content-Length', String(stored.length))
          .setHeader('Cache-Control', 'private, max-age=3600');
        res.end(stored);
        return;
      }
      res.status(404).json({ error: 'This progressive CAD detail tile was not found' });
      return;
    }
    cached.expiresAt = Date.now() + PARASOLID_PROGRESSIVE_TTL_MS;
    const tilePath = join(cached.root, 'progressive', 'tiles', `${tileId}.glb`);
    try {
      const tileStat = await stat(tilePath);
      res
        .status(200)
        .setHeader('Content-Type', 'model/gltf-binary')
        .setHeader('Content-Length', String(tileStat.size))
        .setHeader('Cache-Control', 'private, no-store');
      await pipeline(createReadStream(tilePath), res);
    } catch (error) {
      req.log.warn({ err: error, previewId, tileId }, 'Could not serve progressive CAD tile');
      if (!res.headersSent) res.status(404).json({ error: 'Preview detail tile not found' });
    }
  },
);

/**
 * Whether the requesting account may read or delete an object under a
 * team-scoped prefix. `team-branding/<teamId>/…` is the team's logo and app
 * background; `generated/cad/<teamId>/…` holds CAD files produced by the
 * assistant. Paths outside those prefixes are public to the team.
 */
async function teamScopedObjectAllowed(
  wildcardPath: string,
  teamId: string,
  interviewerId?: string,
  role?: string,
): Promise<boolean> {
  const parts = wildcardPath.replace(/^secondary\//, "").split("/");
  if (parts[0] === "team-assessments") {
    if (parts.length !== 5 || parts[1] !== teamId || !/^[a-f0-9-]{36}$/i.test(parts[4] ?? "")) return false;
    return parts[2] === interviewerId || role === "coordinator" || role === "admin";
  }
  if (parts[0] === "team-branding") {
    return parts.length === 3 && parts[1] === teamId;
  }
  if (parts[0] === "generated" && parts[1] === "cad") {
    return parts.length === 4 && parts[2] === teamId;
  }
  // Board-card uploads are readable only through the board-authorized asset
  // route, which also checks direct and invite-only conversation membership.
  if (parts[0] === "board-assets") return false;
  return true;
}

async function teamBrandingObjectAllowed(
  wildcardPath: string,
  teamId: string,
  interviewerId: string | undefined,
  canManageBranding: boolean,
): Promise<boolean> {
  if (!interviewerId) return false;
  const [team] = await db.select({
    logoPath: teamsTable.logoPath,
    backgroundPath: teamsTable.backgroundPath,
    backgroundAudience: teamsTable.backgroundAudience,
    backgroundMemberIds: teamsTable.backgroundMemberIds,
  }).from(teamsTable).where(eq(teamsTable.id, teamId)).limit(1);
  return canReadTeamBrandingObject({
    requestedPath: wildcardPath,
    logoPath: team?.logoPath,
    backgroundPath: team?.backgroundPath,
    backgroundAudience: team?.backgroundAudience,
    backgroundMemberIds: team?.backgroundMemberIds,
    interviewerId,
    canManageBranding,
  });
}

/**
 * GET /storage/objects/*
 *
 * Serve files from Supabase Storage. Admin-only; browsers send the session
 * cookie automatically (including <img> loads), so private roster files and
 * profile photos stay inside the coordinator workspace.
 */
router.get('/storage/objects/*path', requireAdmin, async (req: Request, res: Response) => {
  try {
    const raw = req.params.path;
    const wildcardPath = Array.isArray(raw) ? raw.join('/') : raw;
    const objectPath = `/objects/${wildcardPath}`;
    const teamId = await requestTeamId(req);

    if (wildcardPath.replace(/^secondary\//, "").startsWith("team-branding/")) {
      const role = (req as Request & { interviewerRole?: string }).interviewerRole;
      const customPermissions = (req as Request & { customRolePermissions?: string[] }).customRolePermissions ?? [];
      const canManageBranding = role === "coordinator" || role === "admin" || customPermissions.includes("team.branding.manage");
      if (!(await teamBrandingObjectAllowed(
        wildcardPath,
        teamId,
        authenticatedInterviewerId(req),
        canManageBranding,
      ))) {
        res.status(404).json({ error: 'Object not found' });
        return;
      }
    }

    if (!(await teamScopedObjectAllowed(
      wildcardPath,
      teamId,
      authenticatedInterviewerId(req),
      (req as Request & { interviewerRole?: string }).interviewerRole,
    ))) {
      res.status(404).json({ error: 'Object not found' });
      return;
    }

    if (wildcardPath.startsWith('chunk/')) {
      const chunkParts = wildcardPath.slice('chunk/'.length).split('/');
      const storageInstance = chunkParts[0] === 'secondary' ? 'secondary' : currentInstance();
      const uploadId = chunkParts[0] === 'secondary' ? chunkParts[1] : chunkParts[0];
      if (!uploadId || chunkParts.length !== (chunkParts[0] === 'secondary' ? 2 : 1)) {
        res.status(404).json({ error: 'Object not found' });
        return;
      }
      // Team-scoped: foreign manifests read as missing, so one team can
      // neither download nor probe another team's uploads.
      const manifest = await getChunkUploadForTeam(uploadId, await requestTeamId(req));
      if (!manifest) {
        res.status(404).json({ error: 'Object not found' });
        return;
      }
      res.status(200);
      res.setHeader('Content-Type', manifest.contentType || 'application/octet-stream');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (manifest.sizeBytes) res.setHeader('Content-Length', String(manifest.sizeBytes));
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.setHeader('Content-Disposition', `inline; filename="${manifest.fileName.replace(/"/g, '')}"`);
      await streamChunkedUpload(
        uploadId,
        res as unknown as Parameters<typeof streamChunkedUpload>[1],
        (path) => objectStorageService.signDownloadUrl(path, 900, storageInstance),
      );
      return;
    }

    // Every object path is a write-once UUID, so bytes for a path never
    // change: clients may cache for a year without revalidating, and the
    // ETag below is only a safety net. (Assembled chunk manifests are the
    // exception — keep them on a short cache.)
    const immutable = !wildcardPath.startsWith('chunk/');
    const etag = `W/"${createHash('sha1').update(objectPath).digest('hex').slice(0, 24)}"`;
    res.setHeader('ETag', etag);
    res.setHeader(
      'Cache-Control',
      immutable ? 'private, max-age=31536000, immutable' : 'private, max-age=3600',
    );
    const ifNoneMatch = req.headers['if-none-match'];
    if (typeof ifNoneMatch === 'string' && ifNoneMatch.split(',').some((tag) => tag.trim() === etag || tag.trim() === '*')) {
      res.status(304).end();
      return;
    }
    const { data, contentType } = await objectStorageService.downloadObject(objectPath);
    res.status(200);
    res.setHeader('Content-Type', contentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Length', String(data.byteLength));
    res.send(data);
  } catch (error) {
    if (error instanceof ObjectNotFoundError) {
      req.log.warn({ err: error }, 'Object not found');
      res.status(404).json({ error: 'Object not found' });
      return;
    }
    req.log.error({ err: error }, 'Error serving object');
    if (storageRestricted(error)) { res.status(503).json({ error: STORAGE_PAUSED_MESSAGE }); return; }
    res.status(500).json({ error: 'Failed to serve object' });
  }
});

/**
 * DELETE /storage/objects/*
 *
 * Remove a file from Supabase Storage. Admin-only. Used to clean up
 * orphaned uploads (e.g. images removed from a chat message before send).
 */
router.delete('/storage/objects/*path', requireAdmin, async (req: Request, res: Response) => {
  try {
    const raw = req.params.path;
    const wildcardPath = Array.isArray(raw) ? raw.join('/') : raw;
    const objectPath = `/objects/${wildcardPath}`;

    if (!(await teamScopedObjectAllowed(
      wildcardPath,
      await requestTeamId(req),
      authenticatedInterviewerId(req),
      (req as Request & { interviewerRole?: string }).interviewerRole,
    ))) {
      res.status(404).json({ error: 'Object not found' });
      return;
    }

    if (wildcardPath.startsWith('chunk/')) {
      const chunkParts = wildcardPath.slice('chunk/'.length).split('/');
      const storageInstance = chunkParts[0] === 'secondary' ? 'secondary' : currentInstance();
      const uploadId = chunkParts[0] === 'secondary' ? chunkParts[1] : chunkParts[0];
      if (!uploadId || chunkParts.length !== (chunkParts[0] === 'secondary' ? 2 : 1)) {
        res.status(404).json({ error: 'Object not found' });
        return;
      }
      if (await isPrivateObjectReferenced(objectPath)) {
        res.status(200).json({ ok: true, deleted: false, reason: 'referenced' });
        return;
      }
      // Team-scoped: only the owning team may delete its manifests and parts.
      const manifest = await getChunkUploadForTeam(uploadId, await requestTeamId(req));
      if (!manifest) {
        res.status(404).json({ error: 'Object not found' });
        return;
      }
      await deleteChunkParts(uploadId, manifest.totalParts, storageInstance);
      await db.delete(chunkedUploadsTable).where(eq(chunkedUploadsTable.uploadId, uploadId));
      res.status(200).json({ ok: true, deleted: true });
      return;
    }

    if (wildcardPath.replace(/^secondary\//, "").startsWith("team-assessments/")) {
      const teamId = await requestTeamId(req);
      const submissions = await db.select({ answers: teamAssessmentSubmissionsTable.answers })
        .from(teamAssessmentSubmissionsTable)
        .where(eq(teamAssessmentSubmissionsTable.teamId, teamId));
      if (isTeamAssessmentFileReferenced(submissions, objectPath)) {
        res.status(200).json({ ok: true, deleted: false, reason: 'referenced' });
        return;
      }
    }

    if (await isPrivateObjectReferenced(objectPath)) {
      res.status(200).json({ ok: true, deleted: false, reason: 'referenced' });
      return;
    }
    try {
      await objectStorageService.downloadObject(objectPath);
    } catch (error) {
      if (error instanceof ObjectNotFoundError) {
        res.status(404).json({ error: 'Object not found' });
        return;
      }
      throw error;
    }
    await objectStorageService.deleteObject(objectPath);
    res.status(200).json({ ok: true });
  } catch (error) {
    req.log.error({ err: error }, 'Error deleting object');
    if (storageRestricted(error)) { res.status(503).json({ error: STORAGE_PAUSED_MESSAGE }); return; }
    res.status(500).json({ error: 'Failed to delete object' });
  }
});

export default router;
