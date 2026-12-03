/**
 * Media for inbox previews, with HTTP Range support (CloudCLI's file route has
 * none, so audio can't seek; see API-SPIKE.md item 11).
 *
 * Only files registered on an inbox item are served, by id. Every request
 * re-resolves the real path and refuses anything outside the item's root,
 * so a symlink swapped in after registration can't escape it.
 */
import fs from 'node:fs';
import path from 'node:path';

import type { Db } from './db.js';

export type MediaPlan =
  | { status: 200; headers: Record<string, string>; range: null }
  | { status: 206; headers: Record<string, string>; range: { start: number; end: number } }
  | { status: 304 | 412 | 416; headers: Record<string, string>; range: null };

/**
 * Decides status, headers and byte range for a media request.
 * - one `bytes=` range → 206 (`a-b`, open-ended `a-`, suffix `-n`)
 * - several ranges, an unparsable header, or a stale `If-Range` → the whole file (200), as RFC 9110 allows
 * - a range starting past the end → 416 with `Content-Range: bytes *\/size`
 */
export function planMediaResponse(input: {
  size: number;
  mtimeMs: number;
  mime: string;
  range?: string | undefined;
  ifRange?: string | undefined;
}): MediaPlan {
  const etag = `W/"${input.size.toString(16)}-${Math.floor(input.mtimeMs).toString(16)}"`;
  const base: Record<string, string> = {
    'accept-ranges': 'bytes',
    'content-type': input.mime,
    etag,
    'last-modified': new Date(input.mtimeMs).toUTCString(),
    'cache-control': 'private, no-cache',
    'x-content-type-options': 'nosniff',
  };
  const full = (): MediaPlan => ({ status: 200, headers: { ...base, 'content-length': String(input.size) }, range: null });

  if (!input.range || (input.ifRange && input.ifRange !== etag)) {
    return full();
  }
  const match = /^bytes=(\d*)-(\d*)$/.exec(input.range.trim());
  if (!match || input.range.includes(',')) {
    return full();
  }
  const [, startText = '', endText = ''] = match;
  let start: number;
  let end: number;
  if (startText === '' && endText === '') {
    return full();
  }
  if (startText === '') {
    const suffix = Number(endText);
    if (suffix === 0) {
      return { status: 416, headers: { ...base, 'content-range': `bytes */${input.size}` }, range: null };
    }
    start = Math.max(0, input.size - suffix);
    end = input.size - 1;
  } else {
    start = Number(startText);
    end = endText === '' ? input.size - 1 : Math.min(Number(endText), input.size - 1);
    if (endText !== '' && Number(endText) < start) {
      return full();
    }
  }
  if (start >= input.size || input.size === 0) {
    return { status: 416, headers: { ...base, 'content-range': `bytes */${input.size}` }, range: null };
  }
  return {
    status: 206,
    headers: { ...base, 'content-range': `bytes ${start}-${end}/${input.size}`, 'content-length': String(end - start + 1) },
    range: { start, end },
  };
}

export type MediaRow = { id: string; root: string; path: string; mime: string };

export type OpenedMedia =
  | { ok: true; plan: MediaPlan; open: () => fs.ReadStream | null }
  | { ok: false; status: 404 | 403; error: string };

export type ResolvedMedia =
  | { ok: true; row: MediaRow; real: string; stat: fs.Stats }
  | { ok: false; status: 404 | 403; error: string };

/**
 * Looks up a registered file and checks it is still a file inside its root.
 * Runs on every request, so a symlink swapped in after registration can't escape.
 */
export function resolveMedia(db: Db, id: string): ResolvedMedia {
  const row = db.prepare('SELECT id, root, path, mime FROM inbox_media WHERE id = ?').get(id) as MediaRow | undefined;
  if (!row) {
    return { ok: false, status: 404, error: 'media not found' };
  }
  let real: string;
  let realRoot: string;
  try {
    real = fs.realpathSync(row.path);
    realRoot = fs.realpathSync(row.root);
  } catch {
    return { ok: false, status: 404, error: 'the file is gone' };
  }
  if (!real.startsWith(`${realRoot}${path.sep}`)) {
    return { ok: false, status: 403, error: 'the file is outside its folder' };
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(real);
  } catch {
    return { ok: false, status: 404, error: 'the file is gone' };
  }
  if (!stat.isFile()) {
    return { ok: false, status: 404, error: 'not a file' };
  }
  return { ok: true, row, real, stat };
}

/** Resolves a registered file (resolveMedia) and plans the response. */
export function openMedia(db: Db, id: string, headers: { range?: string | undefined; ifRange?: string | undefined }): OpenedMedia {
  const resolved = resolveMedia(db, id);
  if (!resolved.ok) {
    return resolved;
  }
  const { row, real, stat } = resolved;
  const plan = planMediaResponse({ size: stat.size, mtimeMs: stat.mtimeMs, mime: row.mime, range: headers.range, ifRange: headers.ifRange });
  return {
    ok: true,
    plan,
    open: () => (plan.status === 200 ? fs.createReadStream(real) : plan.status === 206 ? fs.createReadStream(real, plan.range) : null),
  };
}

const MIME_BY_EXTENSION: Record<string, string> = {
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.opus': 'audio/ogg',
  '.flac': 'audio/flac', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
};

/** MIME type by extension, or null for types the inbox doesn't preview. */
export function mimeFor(file: string): string | null {
  return MIME_BY_EXTENSION[path.extname(file).toLowerCase()] ?? null;
}
