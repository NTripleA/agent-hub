/**
 * Images in chat history. CloudCLI's history carries them inline (Claude's
 * base64 blocks, as data URLs) or as file paths (Codex's `local_image`).
 * The hub swaps each for a short URL, `/api/chat-images/<id>`, so a history
 * page stays small and the browser can cache the picture.
 *
 * Only what a history page handed over can be served: ids are content hashes
 * kept in memory, never a path from the request. Bytes are capped by total
 * size (oldest dropped first); file paths are re-checked when served. After a
 * restart the ids are gone until the history is loaded again.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const TYPES: Record<string, string> = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp',
};
const BY_EXTENSION: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
const MAX_FILE_BYTES = 25 * 1024 * 1024;

type Entry = { kind: 'bytes'; type: string; bytes: Buffer } | { kind: 'file'; type: string; file: string };

export class ChatImages {
  private readonly entries = new Map<string, Entry>();
  private bytesHeld = 0;

  constructor(private readonly maxBytes = 64 * 1024 * 1024, private readonly maxEntries = 2000) {}

  /** A history image (`{ data }` or `{ path }`) as a hub URL, or null when it isn't a picture the hub shows. */
  register(image: unknown): string | null {
    const record = image && typeof image === 'object' ? image as { data?: unknown; path?: unknown } : null;
    if (typeof record?.data === 'string') {
      return this.fromDataUrl(record.data);
    }
    if (typeof record?.path === 'string') {
      return this.fromFile(record.path);
    }
    return null;
  }

  /** An uploaded picture (bytes as sent), for the message you just sent. */
  registerBytes(bytes: Buffer, type: string): string | null {
    const kind = type.toLowerCase();
    if (!TYPES[kind] || bytes.length === 0 || bytes.length > MAX_FILE_BYTES) {
      return null;
    }
    const id = createHash('sha256').update(bytes).digest('hex').slice(0, 32);
    this.put(id, { kind: 'bytes', type: kind, bytes });
    return `/api/chat-images/${id}${TYPES[kind]}`;
  }

  get(id: string): { type: string; bytes: Buffer } | null {
    const entry = this.entries.get(id);
    if (!entry) {
      return null;
    }
    if (entry.kind === 'bytes') {
      return { type: entry.type, bytes: entry.bytes };
    }
    try {
      const stat = fs.statSync(entry.file);
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) {
        return null;
      }
      return { type: entry.type, bytes: fs.readFileSync(entry.file) };
    } catch {
      return null;
    }
  }

  private fromDataUrl(url: string): string | null {
    const match = /^data:([\w/+.-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(url);
    const type = match?.[1]?.toLowerCase();
    if (!match || !type || !TYPES[type]) {
      return null;
    }
    const bytes = Buffer.from(match[2]!, 'base64');
    if (bytes.length === 0 || bytes.length > MAX_FILE_BYTES) {
      return null;
    }
    const id = createHash('sha256').update(bytes).digest('hex').slice(0, 32);
    this.put(id, { kind: 'bytes', type, bytes });
    return `/api/chat-images/${id}${TYPES[type]}`;
  }

  private fromFile(file: string): string | null {
    const type = BY_EXTENSION[path.extname(file).toLowerCase()];
    if (!type || !path.isAbsolute(file)) {
      return null;
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch {
      return null;
    }
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) {
      return null;
    }
    const id = createHash('sha256').update(`file:${file}:${stat.mtimeMs}:${stat.size}`).digest('hex').slice(0, 32);
    this.put(id, { kind: 'file', type, file });
    return `/api/chat-images/${id}${path.extname(file).toLowerCase()}`;
  }

  private put(id: string, entry: Entry): void {
    const existing = this.entries.get(id);
    if (existing) {
      // Most recently used goes last, so it's dropped last.
      this.entries.delete(id);
      this.entries.set(id, existing);
      return;
    }
    this.entries.set(id, entry);
    this.bytesHeld += entry.kind === 'bytes' ? entry.bytes.length : 0;
    for (const [oldId, old] of this.entries) {
      if (this.bytesHeld <= this.maxBytes && this.entries.size <= this.maxEntries) {
        break;
      }
      if (oldId === id) {
        continue;
      }
      this.entries.delete(oldId);
      this.bytesHeld -= old.kind === 'bytes' ? old.bytes.length : 0;
    }
  }
}
