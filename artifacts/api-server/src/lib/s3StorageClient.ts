import { AwsClient } from 'aws4fetch';

/**
 * A small S3-compatible storage client shaped like the slice of the Supabase
 * Storage SDK that `objectStorage.ts` uses. Railway buckets expose an
 * S3-compatible endpoint (t3.storageapi.dev), so with the bucket credentials
 * configured the whole object layer can use the paid bucket instead of the
 * Supabase projects whose egress quota is exhausted.
 *
 * Keeping the same surface means the existing upload/download/chunked paths,
 * path validation and signed-URL flow do not need to know which backend is in
 * use.
 */

export type StorageErrorLike = { message: string } | null;
export type StorageDownloadLike = { arrayBuffer(): Promise<ArrayBuffer>; type: string } | null;
export type StorageListEntry = { id?: string; name: string; created_at?: string | null };

export type S3StorageLike = {
  storage: {
    from(bucket: string): {
      upload(
        path: string,
        data: Buffer,
        options?: { contentType?: string; upsert?: boolean },
      ): Promise<{ error: StorageErrorLike }>;
      download(path: string): Promise<{ data: StorageDownloadLike; error: StorageErrorLike }>;
      remove(paths: string[]): Promise<{ error: StorageErrorLike }>;
      list(
        prefix: string,
        options?: { limit?: number; sortBy?: { column: string; order: string } },
      ): Promise<{ data: StorageListEntry[] | null; error: StorageErrorLike }>;
      createSignedUploadUrl(
        path: string,
        options?: { upsert?: boolean },
      ): Promise<{ data: { signedUrl: string } | null; error: StorageErrorLike }>;
      createSignedUrl(
        path: string,
        expiresInSeconds: number,
      ): Promise<{ data: { signedUrl: string } | null; error: StorageErrorLike }>;
    };
    createBucket(
      name: string,
      options?: { public?: boolean; fileSizeLimit?: number },
    ): Promise<{ error: StorageErrorLike }>;
    getBucket(name: string): Promise<{ data: { file_size_limit?: number } | null; error: StorageErrorLike }>;
    updateBucket(
      name: string,
      options?: { public?: boolean; fileSizeLimit?: number },
    ): Promise<{ error: StorageErrorLike }>;
  };
};

type S3Config = {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  urlStyle: 'virtual-host' | 'path';
};

function envValue(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value || undefined;
}

function readConfig(): S3Config | null {
  const endpoint = envValue('STORAGE_S3_ENDPOINT');
  const bucket = envValue('STORAGE_S3_BUCKET');
  const accessKeyId = envValue('STORAGE_S3_ACCESS_KEY_ID');
  const secretAccessKey = envValue('STORAGE_S3_SECRET_ACCESS_KEY');
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null;
  const style = envValue('STORAGE_S3_URL_STYLE')?.toLowerCase();
  return {
    endpoint: endpoint.replace(/\/+$/, ''),
    bucket,
    accessKeyId,
    secretAccessKey,
    region: envValue('STORAGE_S3_REGION') || 'auto',
    urlStyle: style === 'path' ? 'path' : 'virtual-host',
  };
}

/** True when the Railway (or any S3-compatible) bucket is fully configured. */
export function isS3StorageConfigured(): boolean {
  return Boolean(
    envValue('STORAGE_S3_ENDPOINT') &&
    envValue('STORAGE_S3_BUCKET') &&
    envValue('STORAGE_S3_ACCESS_KEY_ID') &&
    envValue('STORAGE_S3_SECRET_ACCESS_KEY'),
  );
}

function encodeKey(key: string): string {
  return key.split('/').map((part) => encodeURIComponent(part)).join('/');
}

function decodeXml(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_match, code: string) => String.fromCharCode(Number(code)));
}

function xmlTag(xml: string, tag: string): string {
  const match = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return match ? decodeXml(match[1].trim()) : '';
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function storageError(response: Response, action: string): StorageErrorLike {
  if (response.ok) return null;
  const missing = response.status === 404 ? ' (Object not found)' : '';
  return { message: `${action} failed with status ${response.status}${missing}` };
}

/**
 * Build a client for the configured bucket. The bucket is created by Railway,
 * so bucket setup calls are no-ops; only object operations hit the network.
 */
export function createS3StorageClient(): S3StorageLike | null {
  const config = readConfig();
  if (!config) return null;

  const client = new AwsClient({
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    region: config.region,
    service: 's3',
  });

  const endpoint = new URL(config.endpoint);
  const host = config.urlStyle === 'path'
    ? endpoint.host
    : `${config.bucket}.${endpoint.host}`;
  const pathPrefix = config.urlStyle === 'path' ? `/${config.bucket}` : '';

  const objectUrl = (key: string): string =>
    `${endpoint.protocol}//${host}${pathPrefix}/${encodeKey(key)}`;

  const signedUrl = async (key: string, method: 'GET' | 'PUT', expiresInSeconds: number): Promise<string> => {
    const url = new URL(objectUrl(key));
    const expires = Math.max(1, Math.min(Math.floor(expiresInSeconds), 604800));
    url.searchParams.set('X-Amz-Expires', String(expires));
    const signed = await client.sign(url.toString(), {
      method,
      // Query signing uses UNSIGNED-PAYLOAD, so the caller may send a file with
      // any content type without having to match signed headers.
      aws: { signQuery: true },
    });
    return signed.url;
  };

  return {
    storage: {
      async createBucket() {
        return { error: null };
      },
      async getBucket() {
        return { data: { file_size_limit: 50 * 1024 * 1024 }, error: null };
      },
      async updateBucket() {
        return { error: null };
      },
      from() {
        return {
          async upload(path, data, options) {
            const headers: Record<string, string> = {};
            if (options?.contentType) headers['content-type'] = options.contentType;
            if (options?.upsert === false) headers['if-none-match'] = '*';
            const response = await client.fetch(objectUrl(path), {
              method: 'PUT',
              headers,
              body: data,
            });
            return { error: storageError(response, 'Upload') };
          },

          async download(path) {
            const response = await client.fetch(objectUrl(path), { method: 'GET' });
            if (!response.ok) return { data: null, error: storageError(response, 'Download') };
            const buffer = await response.arrayBuffer();
            return {
              data: {
                arrayBuffer: async () => buffer,
                type: response.headers.get('content-type') || 'application/octet-stream',
              },
              error: null,
            };
          },

          async remove(paths) {
            const errors: string[] = [];
            for (const path of paths) {
              const response = await client.fetch(objectUrl(path), { method: 'DELETE' });
              if (!response.ok && response.status !== 404) {
                errors.push(`${path}: status ${response.status}`);
              }
            }
            return { error: errors.length ? { message: errors.join('; ') } : null };
          },

          async list(prefix, options) {
            try {
              const limit = options?.limit ?? 100;
              const entries: StorageListEntry[] = [];
              let token = '';
              // A few pages is plenty for the admin upload list, and bounds the
              // work if the bucket ever grows large.
              for (let page = 0; page < 5; page += 1) {
                const url = new URL(objectUrl(''));
                url.searchParams.set('list-type', '2');
                url.searchParams.set('prefix', prefix);
                url.searchParams.set('max-keys', '1000');
                if (token) url.searchParams.set('continuation-token', token);
                const response = await client.fetch(url.toString(), { method: 'GET' });
                if (!response.ok) return { data: null, error: storageError(response, 'List') };
                const xml = await response.text();
                for (const match of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
                  const key = xmlTag(match[1], 'Key');
                  const name = key.split('/').pop();
                  if (!key || key.endsWith('/') || !name) continue;
                  entries.push({ id: key, name, created_at: xmlTag(match[1], 'LastModified') || null });
                }
                token = xmlTag(xml, 'NextContinuationToken');
                if (!/<IsTruncated>true<\/IsTruncated>/.test(xml) || !token) break;
                if (entries.length >= limit * 20) break;
              }
              entries.sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''));
              return { data: entries.slice(0, limit), error: null };
            } catch (error) {
              return { data: null, error: { message: messageOf(error) } };
            }
          },

          async createSignedUploadUrl(path) {
            try {
              return { data: { signedUrl: await signedUrl(path, 'PUT', 900) }, error: null };
            } catch (error) {
              return { data: null, error: { message: messageOf(error) } };
            }
          },

          async createSignedUrl(path, expiresInSeconds) {
            try {
              return { data: { signedUrl: await signedUrl(path, 'GET', expiresInSeconds) }, error: null };
            } catch (error) {
              return { data: null, error: { message: messageOf(error) } };
            }
          },
        };
      },
    },
  };
}
