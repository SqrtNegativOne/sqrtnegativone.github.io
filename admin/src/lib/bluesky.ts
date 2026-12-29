import { AtpAgent, RichText, type AppBskyFeedDefs, type BlobRef } from '@atproto/api';
import { ResultAsync, errAsync, okAsync } from 'neverthrow';
import { safeGetRepoRoot } from '$lib/db';
import { safeInvoke, safeJsonParse } from '$lib/utils';

export const BLUESKY_CONFIG_PATH = 'admin/data/bluesky.json';
export const DEFAULT_BSKY_HANDLE = 'sqrt.fyi';
export const DEFAULT_BSKY_SERVICE = 'https://bsky.social';
export const PUBLIC_BSKY_API = 'https://public.api.bsky.app';
export const MAX_POST_GRAPHEMES = 300;
export const MAX_POST_IMAGES = 4;
/** Bluesky blob upload limit is 1,000,000 bytes; keep a small safety margin. */
const MAX_IMAGE_BYTES = 950_000;

export interface BlueskyConfig {
  handle: string;
  app_password: string;
  service: string;
}

export interface PendingImage {
  id: string;
  file: File;
  previewUrl: string;
  alt: string;
  width: number;
  height: number;
}

export type BskyFeedViewPost = AppBskyFeedDefs.FeedViewPost;

let cachedAgent: { key: string; agent: AtpAgent } | null = null;

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

export function countGraphemes(text: string): number {
  return new RichText({ text }).graphemeLength;
}

export function loadBlueskyConfig(): ResultAsync<BlueskyConfig | null, Error> {
  return safeGetRepoRoot()
    .andThen((root) =>
      safeInvoke<string>(
        'read_file',
        { path: `${root}/${BLUESKY_CONFIG_PATH}` },
        { silent: true }
      )
    )
    .andThen((raw) => safeJsonParse(raw))
    .map((parsed): BlueskyConfig | null => {
      if (!parsed || typeof parsed !== 'object') return null;
      const obj = parsed as Record<string, unknown>;
      const handle = typeof obj.handle === 'string' ? obj.handle.trim() : '';
      const app_password = typeof obj.app_password === 'string' ? obj.app_password.trim() : '';
      const service =
        typeof obj.service === 'string' && obj.service.trim()
          ? obj.service.trim()
          : DEFAULT_BSKY_SERVICE;
      if (!handle || !app_password) return null;
      return { handle, app_password, service };
    })
    .orElse(() => okAsync<BlueskyConfig | null, Error>(null));
}

export function saveBlueskyConfig(config: BlueskyConfig): ResultAsync<void, Error> {
  const normalized: BlueskyConfig = {
    handle: config.handle.trim().replace(/^@/, ''),
    app_password: config.app_password.trim(),
    service: config.service.trim() || DEFAULT_BSKY_SERVICE
  };

  if (!normalized.handle || !normalized.app_password) {
    return errAsync(new Error('Handle and App Password are required.'));
  }

  return safeGetRepoRoot()
    .andThen((root) =>
      safeInvoke<void>(
        'write_file',
        {
          path: `${root}/${BLUESKY_CONFIG_PATH}`,
          content: JSON.stringify(normalized, null, 2)
        },
        { title: 'Could not save Bluesky credentials' }
      )
    )
    .map(() => {
      cachedAgent = null;
    });
}

function getAuthenticatedAgent(config: BlueskyConfig): ResultAsync<AtpAgent, Error> {
  const key = `${config.service}|${config.handle}|${config.app_password}`;
  if (cachedAgent && cachedAgent.key === key && cachedAgent.agent.hasSession) {
    return okAsync(cachedAgent.agent);
  }

  return ResultAsync.fromPromise(
    (async () => {
      const agent = new AtpAgent({ service: config.service || DEFAULT_BSKY_SERVICE });
      await agent.login({
        identifier: config.handle,
        password: config.app_password
      });
      cachedAgent = { key, agent };
      return agent;
    })(),
    toError
  );
}

export function fetchAuthorFeed(
  actor: string,
  cursor?: string,
  limit = 50,
  config?: BlueskyConfig | null
): ResultAsync<{ items: BskyFeedViewPost[]; cursor?: string }, Error> {
  const runWithAgent = (agent: AtpAgent) =>
    ResultAsync.fromPromise(
      agent.getAuthorFeed({ actor: actor.replace(/^@/, ''), limit, cursor }),
      toError
    ).map((res) => ({
      items: res.data.feed,
      cursor: res.data.cursor
    }));

  if (config?.handle && config?.app_password) {
    return getAuthenticatedAgent(config)
      .andThen(runWithAgent)
      .orElse(() => runWithAgent(new AtpAgent({ service: PUBLIC_BSKY_API })));
  }

  return runWithAgent(new AtpAgent({ service: PUBLIC_BSKY_API }));
}

export function readImageDimensions(file: File): ResultAsync<{ width: number; height: number }, Error> {
  return ResultAsync.fromPromise(
    new Promise<{ width: number; height: number }>((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        const dims = { width: img.naturalWidth || 1, height: img.naturalHeight || 1 };
        URL.revokeObjectURL(url);
        resolve(dims);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error(`Could not read image "${file.name}".`));
      };
      img.src = url;
    }),
    toError
  );
}

async function prepareImageBytes(
  file: File,
  width: number,
  height: number
): Promise<{ bytes: Uint8Array; mimeType: string; width: number; height: number }> {
  const allowedMimes = new Set(['image/jpeg', 'image/png', 'image/webp']);
  if (file.size <= MAX_IMAGE_BYTES && allowedMimes.has(file.type)) {
    const buf = await file.arrayBuffer();
    return { bytes: new Uint8Array(buf), mimeType: file.type, width, height };
  }

  // Downscale / re-encode via canvas so large screenshots or PNGs fit Bluesky's 1MB blob cap.
  const bitmap = await createImageBitmap(file);
  const maxDim = 2000;
  let targetW = bitmap.width;
  let targetH = bitmap.height;
  if (targetW > maxDim || targetH > maxDim) {
    const scale = maxDim / Math.max(targetW, targetH);
    targetW = Math.max(1, Math.round(targetW * scale));
    targetH = Math.max(1, Math.round(targetH * scale));
  }

  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    bitmap.close();
    throw new Error('Canvas 2D context unavailable for image compression.');
  }
  ctx.drawImage(bitmap, 0, 0, targetW, targetH);
  bitmap.close();

  for (const quality of [0.88, 0.78, 0.66, 0.54]) {
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', quality)
    );
    if (blob && blob.size <= MAX_IMAGE_BYTES) {
      const buf = await blob.arrayBuffer();
      return { bytes: new Uint8Array(buf), mimeType: 'image/jpeg', width: targetW, height: targetH };
    }
  }

  throw new Error(`Image "${file.name}" is still too large after compression (limit ~950 KB).`);
}

export function createBlueskyPost(
  config: BlueskyConfig,
  text: string,
  images: PendingImage[]
): ResultAsync<{ uri: string; cid: string }, Error> {
  const trimmed = text.trim();
  if (!trimmed && images.length === 0) {
    return errAsync(new Error('Write something or attach at least one image.'));
  }
  if (countGraphemes(trimmed) > MAX_POST_GRAPHEMES) {
    return errAsync(new Error(`Post exceeds ${MAX_POST_GRAPHEMES} graphemes.`));
  }
  if (images.length > MAX_POST_IMAGES) {
    return errAsync(new Error(`Bluesky allows at most ${MAX_POST_IMAGES} images per post.`));
  }

  return getAuthenticatedAgent(config).andThen((agent) =>
    ResultAsync.fromPromise(
      (async () => {
        const rt = new RichText({ text: trimmed });
        await rt.detectFacets(agent);

        let embed:
          | {
              $type: 'app.bsky.embed.images';
              images: Array<{
                alt: string;
                image: BlobRef;
                aspectRatio: { width: number; height: number };
              }>;
            }
          | undefined;

        if (images.length > 0) {
          const uploaded: Array<{
            alt: string;
            image: BlobRef;
            aspectRatio: { width: number; height: number };
          }> = [];

          for (const item of images) {
            const prepared = await prepareImageBytes(item.file, item.width, item.height);
            const uploadRes = await agent.uploadBlob(prepared.bytes, {
              encoding: prepared.mimeType
            });
            uploaded.push({
              alt: item.alt.trim(),
              image: uploadRes.data.blob,
              aspectRatio: { width: prepared.width, height: prepared.height }
            });
          }

          embed = {
            $type: 'app.bsky.embed.images',
            images: uploaded
          };
        }

        const res = await agent.post({
          text: rt.text,
          facets: rt.facets,
          embed,
          createdAt: new Date().toISOString()
        });

        return { uri: res.uri, cid: res.cid };
      })(),
      toError
    )
  );
}

export function deleteBlueskyPost(config: BlueskyConfig, uri: string): ResultAsync<void, Error> {
  return getAuthenticatedAgent(config).andThen((agent) =>
    ResultAsync.fromPromise(agent.deletePost(uri), toError)
  );
}

export function getBskyPostUrl(uri: string, handle: string): string {
  const rkey = uri.split('/').pop() ?? '';
  return `https://bsky.app/profile/${handle}/post/${rkey}`;
}
