import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ChatImages } from '../src/chat-images.js';
import { ChatService } from '../src/chats.js';
import { createHttpServer } from '../src/http.js';
import { LiveSessions } from '../src/live.js';
import { McpEndpoint } from '../src/mcp.js';
import { ThreadService } from '../src/threads.js';
import { addHubSession, FakeCloudCli, harness, silentLog } from './helpers.js';

const ORIGIN = 'http://127.0.0.1:3100';
const H = { 'x-hub': '1', origin: ORIGIN };
// A 1×1 PNG.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function tempDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function world() {
  const h = harness();
  const cloud = new FakeCloudCli();
  const threads = new ThreadService(h.db, cloud, h.channel, `${ORIGIN}/mcp`, silentLog, h.clock.read);
  const live = new LiveSessions(h.channel);
  const images = new ChatImages();
  const chats = new ChatService({ db: h.db, rest: cloud, channel: h.channel, threads, live, events: h.events, log: silentLog, looseRoot: tempDir('hub-loose-'), images, clock: h.clock.read });
  const folder = tempDir('hub-site-');
  cloud.addSession('c1', { provider: 'claude', folder, title: 'Fix the build', lastActivity: '2026-12-04T10:00:00Z' });
  cloud.addSession('c2', { provider: 'claude', folder, title: 'Thumbnails', lastActivity: '2026-12-04T09:00:00Z' });
  cloud.addSession('x1', { provider: 'codex', folder, title: 'Release notes', lastActivity: '2026-12-04T08:00:00Z' });
  return { ...h, cloud, threads, live, chats, images, folder };
}

const titles = async (w: ReturnType<typeof world>) => (await w.chats.list()).folders.flatMap((folder) => folder.chats.map((chat) => chat.title));

test('hiding a chat archives it in CloudCLI, takes it off the list, and unhiding brings it back', async () => {
  const w = world();
  assert.deepEqual(await w.chats.hide(['c2']), { hidden: 1 });
  assert.ok(w.cloud.archived.has('c2'), 'archived in CloudCLI, not deleted');
  assert.deepEqual(await titles(w), ['Fix the build', 'Release notes']);
  assert.equal((await w.chats.list()).hiddenCount, 1);
  const hidden = await w.chats.hidden();
  assert.deepEqual(hidden.map((chat) => [chat.sessionId, chat.title, chat.agent, chat.folderName]), [['c2', 'Thumbnails', 'claude', path.basename(w.folder)]]);

  assert.deepEqual(await w.chats.unhide(['c2']), { restored: 1 });
  assert.deepEqual(await titles(w), ['Fix the build', 'Thumbnails', 'Release notes']);
  assert.equal((await w.chats.list()).hiddenCount, 0);
  assert.deepEqual(w.cloud.deleted, []);
});

test('a hub thread hides and deletes with every session it has, and the thread is archived', async () => {
  const w = world();
  const { threadId } = addHubSession(w.db, { sessionId: 'c1', folder: w.folder });
  w.db.prepare(`INSERT INTO thread_sessions (id, thread_id, ordinal, cloudcli_session_id, agent, permission_mode, hub_ref, created_at)
                VALUES ('ts-x1', ?, 2, 'x1', 'codex', 'acceptEdits', 'hub_x1', '2026-12-04T10:00:00Z')`).run(threadId);
  w.db.prepare("UPDATE threads SET kind = 'chat', title = 'Checkout fix' WHERE id = ?").run(threadId);

  await w.chats.hide(['c1']);
  assert.ok(w.cloud.archived.has('c1') && w.cloud.archived.has('x1'), 'both sessions archived');
  assert.deepEqual((await w.chats.hidden()).map((chat) => chat.title), ['Checkout fix']);

  assert.deepEqual(await w.chats.remove(['c1']), { deleted: 1 });
  assert.deepEqual(w.cloud.deleted.sort(), ['c1', 'x1']);
  const thread = w.db.prepare('SELECT archived_at FROM threads WHERE id = ?').get(threadId) as { archived_at: string | null };
  assert.ok(thread.archived_at, 'the thread is archived');
  assert.deepEqual(await w.chats.hidden(), []);
  assert.equal((await w.chats.list()).hiddenCount, 0);
});

test('deleting is refused while an agent works in the chat, and for board or Dot sessions', async () => {
  const w = world();
  w.cloud.runningList = [{ sessionId: 'c2', provider: 'claude', startedAt: 0, lastSeq: 1 }];
  await assert.rejects(w.chats.remove(['c1', 'c2']), /still working/);
  assert.deepEqual(w.cloud.deleted, [], 'nothing deleted when one of them is busy');

  addHubSession(w.db, { sessionId: 'x1', folder: w.folder, agent: 'codex' }); // a board worker's thread
  await assert.rejects(w.chats.remove(['x1']), /board or to Dot/);
  await assert.rejects(w.chats.hide(['x1']), /board or to Dot/);
});

test('sessions archived in CloudCLI itself show as hidden, and can be deleted from there', async () => {
  const w = world();
  await w.cloud.archiveSession('c1');
  const hidden = await w.chats.hidden();
  assert.deepEqual(hidden.map((chat) => [chat.sessionId, chat.title]), [['c1', 'Untitled chat']], 'CloudCLI names it by id: shown as Untitled');
  await w.chats.remove(['c1']);
  assert.deepEqual(w.cloud.deleted, ['c1']);
  // Brought back in CloudCLI's own UI: the hub's record drops it.
  await w.chats.hide(['c2']);
  await w.cloud.restoreSession('c2');
  assert.deepEqual(await w.chats.hidden(), []);
});

test('history images become hub URLs; only ids handed out are served, never a path', async () => {
  const w = world();
  const shot = path.join(w.folder, 'shot.png');
  fs.writeFileSync(shot, Buffer.from(PNG, 'base64'));
  w.cloud.sessions.get('c1')!.messages.push({
    id: 'u1', sessionId: 'c1', timestamp: '2026-12-04T10:00:00Z', provider: 'claude', kind: 'text', role: 'user', content: 'Look at this',
    images: [{ data: `data:image/png;base64,${PNG}` }, { path: shot }, { data: 'data:image/svg+xml;base64,PHN2Zy8+' }, { path: '/etc/passwd' }],
  });
  const history = await w.chats.history('c1', 10, 0);
  const urls = history.messages[0]!.images!;
  assert.equal(urls.length, 2, 'SVG and non-images are left out');
  assert.match(urls[0]!, /^\/api\/chat-images\/[0-9a-f]{32}\.png$/);

  const mcp = new McpEndpoint({ db: w.db, approvals: w.service, threads: w.threads, notifier: w.notifier, events: w.events, clock: w.clock.read });
  const app = await createHttpServer({
    config: { allowedOrigins: [ORIGIN], ownerTailscaleLogin: null, mcpToken: 'm'.repeat(40) },
    db: w.db, approvals: w.service, threads: w.threads, mcp, events: w.events, log: silentLog, health: () => ({ ok: true }), maxApprovalTimeoutMinutes: 90,
    chats: w.chats, chatImages: w.images, live: w.live, watchSessions: () => undefined,
    // Handoffs aren't exercised here; the chat routes only need it present.
    handoffs: {} as never,
  });
  for (const url of urls) {
    const response = await app.inject({ method: 'GET', url, headers: H });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.headers['content-type'], 'image/png');
    assert.equal(response.headers['x-content-type-options'], 'nosniff');
    assert.deepEqual(response.rawPayload, Buffer.from(PNG, 'base64'));
  }
  assert.equal((await app.inject({ method: 'GET', url: `/api/chat-images/${'0'.repeat(32)}.png`, headers: H })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: '/api/chat-images/..%2F..%2Fetc%2Fpasswd', headers: H })).statusCode, 400);

  // Hide, unhide and delete go through the API too.
  const hid = await app.inject({ method: 'POST', url: '/api/chats/hide', headers: H, payload: { sessionIds: ['c2'] } });
  assert.equal(hid.statusCode, 200, hid.body);
  const listed = (await app.inject({ method: 'GET', url: '/api/chats/hidden', headers: H })).json() as { chats: Array<{ sessionId: string }> };
  assert.deepEqual(listed.chats.map((chat) => chat.sessionId), ['c2']);
  const gone = await app.inject({ method: 'POST', url: '/api/chats/delete', headers: H, payload: { sessionIds: ['c2'] } });
  assert.equal(gone.statusCode, 200, gone.body);
  assert.deepEqual(w.cloud.deleted, ['c2']);
  await app.close();
});

test('the image store drops the oldest pictures past its byte budget', () => {
  const images = new ChatImages(200, 10);
  const first = images.register({ data: `data:image/png;base64,${Buffer.alloc(150, 1).toString('base64')}` })!;
  const second = images.register({ data: `data:image/png;base64,${Buffer.alloc(150, 2).toString('base64')}` })!;
  const id = (url: string) => url.split('/').at(-1)!.slice(0, 32);
  assert.equal(images.get(id(first)), null, 'the older one went');
  assert.equal(images.get(id(second))!.bytes.length, 150);
});
