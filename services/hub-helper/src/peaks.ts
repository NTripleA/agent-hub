/**
 * Waveform peaks for the inbox audio player (BUILD-PLAN.md section 3,
 * `GET /api/media/:id/peaks`).
 *
 * ffmpeg decodes the file once to 8 kHz mono PCM on a pipe (no shell, no temp
 * file). We keep the loudest sample of every 10 ms, then fold those into a
 * fixed number of bars, normalized to 0..1. The result is cached on disk per
 * (media id, size, mtime), so a replaced file gets new peaks.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import type { Db } from './db.js';
import type { Logger } from './log.js';
import { resolveMedia } from './media.js';

export type Peaks = { durationMs: number; peaks: number[] };

export type PeaksResult =
  | { ok: true; value: Peaks }
  | { ok: false; status: 403 | 404 | 415 | 503 | 500; error: string };

const SAMPLE_RATE = 8000;
const BLOCK = SAMPLE_RATE / 100; // 10 ms
export const PEAK_COUNT = 600;
const DECODE_TIMEOUT_MS = 180_000;

/** Folds per-block maxima into `count` bars (max of each span), normalized so the loudest bar is 1. */
export function foldPeaks(blocks: ArrayLike<number>, count = PEAK_COUNT): number[] {
  if (blocks.length === 0) {
    return [];
  }
  const bars = Math.min(count, blocks.length);
  const out = new Array<number>(bars).fill(0);
  for (let i = 0; i < blocks.length; i += 1) {
    const bar = Math.min(bars - 1, Math.floor((i * bars) / blocks.length));
    const value = blocks[i] ?? 0;
    if (value > (out[bar] ?? 0)) {
      out[bar] = value;
    }
  }
  const loudest = Math.max(...out);
  return loudest > 0 ? out.map((value) => Math.round((value / loudest) * 1000) / 1000) : out;
}

/** Decodes `file` with ffmpeg and returns per-10 ms maxima plus the duration. */
export function decodeBlocks(ffmpeg: string, file: string, timeoutMs = DECODE_TIMEOUT_MS): Promise<{ blocks: Float32Array; durationMs: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, ['-v', 'error', '-nostdin', '-i', file, '-vn', '-ac', '1', '-ar', String(SAMPLE_RATE),
      '-f', 's16le', '-acodec', 'pcm_s16le', 'pipe:1'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let blocks = new Float32Array(1024);
    let count = 0;
    let blockMax = 0;
    let inBlock = 0;
    let samples = 0;
    let carry: Buffer | null = null;
    let stderr = '';
    const push = (value: number) => {
      if (count === blocks.length) {
        const bigger = new Float32Array(blocks.length * 2);
        bigger.set(blocks);
        blocks = bigger;
      }
      blocks[count] = value;
      count += 1;
    };
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      const data = carry ? Buffer.concat([carry, chunk]) : chunk;
      const usable = data.length - (data.length % 2);
      carry = usable < data.length ? data.subarray(usable) : null;
      for (let offset = 0; offset < usable; offset += 2) {
        const value = Math.abs(data.readInt16LE(offset)) / 32768;
        if (value > blockMax) {
          blockMax = value;
        }
        inBlock += 1;
        samples += 1;
        if (inBlock === BLOCK) {
          push(blockMax);
          blockMax = 0;
          inBlock = 0;
        }
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-2000);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (inBlock > 0) {
        push(blockMax);
      }
      if (code !== 0) {
        reject(new Error(signal === 'SIGKILL' ? 'ffmpeg took too long' : `ffmpeg failed (${code}): ${stderr.trim().split('\n').pop() ?? ''}`));
        return;
      }
      resolve({ blocks: blocks.subarray(0, count), durationMs: Math.round((samples / SAMPLE_RATE) * 1000) });
    });
  });
}

/** The first ffmpeg that exists; launchd's PATH doesn't include Homebrew. */
export function findFfmpeg(candidates = ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg']): string | null {
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

export class PeaksService {
  private readonly inFlight = new Map<string, Promise<PeaksResult>>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly db: Db,
    private readonly cacheDir: string,
    private readonly ffmpeg: string | null,
    private readonly log: Logger,
  ) {}

  get(mediaId: string): Promise<PeaksResult> {
    const resolved = resolveMedia(this.db, mediaId);
    if (!resolved.ok) {
      return Promise.resolve(resolved);
    }
    if (!/^(audio|video)\//.test(resolved.row.mime)) {
      return Promise.resolve({ ok: false, status: 415, error: 'only audio and video have a waveform' });
    }
    const key = `${mediaId}-${resolved.stat.size.toString(16)}-${Math.floor(resolved.stat.mtimeMs).toString(16)}`;
    const cacheFile = path.join(this.cacheDir, `${key}.json`);
    try {
      return Promise.resolve({ ok: true, value: JSON.parse(fs.readFileSync(cacheFile, 'utf8')) as Peaks });
    } catch {
      // not cached yet
    }
    const ffmpeg = this.ffmpeg;
    if (!ffmpeg) {
      return Promise.resolve({ ok: false, status: 503, error: 'ffmpeg is not installed, so there is no waveform' });
    }
    const pending = this.inFlight.get(key);
    if (pending) {
      return pending;
    }
    // One decode at a time: a long track shouldn't starve the approval flow of CPU.
    const work = this.queue.then(async (): Promise<PeaksResult> => {
      try {
        const { blocks, durationMs } = await decodeBlocks(ffmpeg, resolved.real);
        const value: Peaks = { durationMs, peaks: foldPeaks(blocks) };
        fs.mkdirSync(this.cacheDir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(cacheFile, JSON.stringify(value), { mode: 0o600 });
        this.db.prepare('UPDATE inbox_media SET peaks_path = ?, duration_ms = ? WHERE id = ?').run(cacheFile, durationMs, mediaId);
        return { ok: true, value };
      } catch (error) {
        this.log.warn('waveform peaks failed', { mediaId, error: (error as Error).message });
        return { ok: false, status: 500, error: 'could not read the audio' };
      }
    }).finally(() => this.inFlight.delete(key));
    this.queue = work.catch(() => undefined);
    this.inFlight.set(key, work);
    return work;
  }
}
