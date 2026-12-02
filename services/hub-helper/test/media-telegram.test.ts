import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { openMedia, planMediaResponse } from '../src/media.js';
import { createLogger } from '../src/log.js';
import { formatPing, TelegramNotifier } from '../src/telegram.js';
import { memoryDb } from './helpers.js';

const base = { size: 1000, mtimeMs: 1_700_000_000_000, mime: 'audio/mpeg' };

test('Range: one range → 206 with exact headers; open-ended and suffix ranges too', () => {
  const ranged = planMediaResponse({ ...base, range: 'bytes=100-199' });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers['content-range'], 'bytes 100-199/1000');
  assert.equal(ranged.headers['content-length'], '100');
  assert.equal(ranged.headers['accept-ranges'], 'bytes');
  assert.deepEqual(planMediaResponse({ ...base, range: 'bytes=900-' }).range, { start: 900, end: 999 });
  assert.deepEqual(planMediaResponse({ ...base, range: 'bytes=-100' }).range, { start: 900, end: 999 });
  assert.deepEqual(planMediaResponse({ ...base, range: 'bytes=-5000' }).range, { start: 0, end: 999 });
  assert.deepEqual(planMediaResponse({ ...base, range: 'bytes=990-5000' }).range, { start: 990, end: 999 });
});

test('Range: no/multi/garbled range or stale If-Range → whole file; past the end → 416', () => {
  for (const range of [undefined, 'bytes=0-1,5-9', 'items=0-1', 'bytes=-', 'bytes=50-10']) {
    const plan = planMediaResponse({ ...base, range });
    assert.equal(plan.status, 200, String(range));
    assert.equal(plan.headers['content-length'], '1000');
  }
  const unsatisfiable = planMediaResponse({ ...base, range: 'bytes=1000-' });
  assert.equal(unsatisfiable.status, 416);
  assert.equal(unsatisfiable.headers['content-range'], 'bytes */1000');
  assert.equal(planMediaResponse({ ...base, range: 'bytes=-0' }).status, 416);
  const etag = planMediaResponse(base).headers.etag;
  assert.equal(planMediaResponse({ ...base, range: 'bytes=0-9', ifRange: etag }).status, 206);
  assert.equal(planMediaResponse({ ...base, range: 'bytes=0-9', ifRange: 'W/"stale"' }).status, 200);
});

function registerFile(db: ReturnType<typeof memoryDb>, root: string, file: string) {
  db.prepare("INSERT INTO inbox_items (id, kind, title, status, created_at) VALUES ('item', 'review', 't', 'open', '2026-01-01') ON CONFLICT DO NOTHING").run();
  db.prepare("INSERT INTO inbox_media (id, item_id, ordinal, root, path, mime, bytes) VALUES (?, 'item', 0, ?, ?, 'audio/mpeg', 10)")
    .run(path.basename(file), root, file);
}

test('media: only registered files inside their root; symlink swaps and deletions are caught', () => {
  const db = memoryDb();
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hub-media-')));
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hub-secret-')));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
  const file = path.join(root, 'track.mp3');
  fs.writeFileSync(file, Buffer.alloc(10, 1));
  registerFile(db, root, file);

  const ok = openMedia(db, 'track.mp3', { range: 'bytes=0-3' });
  assert.ok(ok.ok && ok.plan.status === 206);
  assert.deepEqual(openMedia(db, 'unregistered', {}), { ok: false, status: 404, error: 'media not found' });

  fs.rmSync(file);
  fs.symlinkSync(path.join(outside, 'secret.txt'), file);
  const swapped = openMedia(db, 'track.mp3', {});
  assert.ok(!swapped.ok && swapped.status === 403, 'a symlink swapped in after registration must not escape');

  fs.rmSync(file);
  const gone = openMedia(db, 'track.mp3', {});
  assert.ok(!gone.ok && gone.status === 404);
});

test('Telegram: title, need and link only; deduped; failures recorded; the bot token never logged', async () => {
  const db = memoryDb();
  const lines: string[] = [];
  const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
  let fail = false;
  const token = '000000000:FAKEtestTOKENnotREALfakeTESTtoken00';
  const notifier = new TelegramNotifier(db, { botToken: token, chatId: '42' }, 'https://hub.tailnet.ts.net', createLogger((line) => lines.push(line)),
    async (url, body) => {
      sent.push({ url, body });
      if (fail) {
        throw new Error(`connect ECONNREFUSED ${url}`);
      }
      return { ok: true, status: 200, json: { result: { message_id: 9 } } };
    }, Date.now, async () => {});

  const ping = { dedupeKey: 'approval:a1:asked', targetKind: 'approval' as const, targetId: 'a1', title: 'AH-012 Inbox audio preview',
    need: 'approval requested', linkPath: '/inbox/i1' };
  await notifier.notify(ping);
  await notifier.notify(ping);
  assert.equal(sent.length, 1, 'deduped');
  assert.equal(sent[0]?.body.text, 'Agent Hub · needs you\nAH-012 Inbox audio preview\napproval requested\nhttps://hub.tailnet.ts.net/inbox/i1');

  fail = true;
  await notifier.notify({ ...ping, dedupeKey: 'approval:a2:asked' });
  assert.equal(sent.length, 4, 'three attempts');
  const row = db.prepare("SELECT status, error FROM notifications WHERE dedupe_key = 'approval:a2:asked'").get() as { status: string; error: string };
  assert.equal(row.status, 'failed');
  assert.ok(!lines.join('\n').includes('FAKEtestTOKENnotREALfakeTESTtoken00'), 'bot token leaked to the log');
  assert.ok(!row.error.includes('FAKEtestTOKENnotREALfakeTESTtoken00'), 'bot token stored in the database');
  assert.match(row.error, /\[redacted\]/);
});

test('Telegram text is trimmed and carries no link without a public URL', () => {
  assert.equal(formatPing({ dedupeKey: 'k', targetKind: 'card', targetId: 'c', title: 'x'.repeat(200), need: 'n' }, null),
    `Agent Hub · needs you\n${'x'.repeat(119)}…\nn`);
});
