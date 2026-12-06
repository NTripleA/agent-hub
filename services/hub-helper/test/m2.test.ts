import assert from 'node:assert/strict';
import { execFileSync, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { FastifyInstance } from 'fastify';

import type { InboxDetail, InboxListResponse, SettingsResponse } from '../src/contract.js';
import { iso } from '../src/db.js';
import { createHttpServer, type HttpDeps } from '../src/http.js';
import { inboxDetail, listInbox } from '../src/inbox.js';
import { KeepAwake } from '../src/keep-awake.js';
import { McpEndpoint } from '../src/mcp.js';
import { findFfmpeg, foldPeaks, PeaksService } from '../src/peaks.js';
import { ThreadService } from '../src/threads.js';
import { addHubSession, harness, silentLog, type Harness } from './helpers.js';

const ORIGIN = 'http://127.0.0.1:3100';
const ffmpeg = findFfmpeg();

function tempDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function addItem(h: Harness, opts: { id: string; kind?: string; category?: string; status?: string; minutesAgo?: number; sessionId?: string; steps?: unknown }) {
  h.db.prepare(`INSERT INTO inbox_items (id, kind, category, cloudcli_session_id, title, steps_json, status, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(opts.id, opts.kind ?? 'review', opts.category ?? 'other', opts.sessionId ?? null, `Item ${opts.id}`,
      JSON.stringify(opts.steps ?? []), opts.status ?? 'open', iso(h.clock.now - (opts.minutesAgo ?? 0) * 60_000));
}

async function server(h: Harness, extra: Partial<HttpDeps> = {}): Promise<FastifyInstance> {
  const threads = new ThreadService(h.db, { createSession: async () => ({ sessionId: 'new' }) }, h.channel, `${ORIGIN}/mcp`, silentLog, h.clock.read);
  const mcp = new McpEndpoint({ db: h.db, approvals: h.service, threads, notifier: h.notifier, events: h.events, clock: h.clock.read });
  return createHttpServer({
    config: { allowedOrigins: [ORIGIN], ownerTailscaleLogin: null, mcpToken: 'm'.repeat(40) },
    db: h.db, approvals: h.service, threads, mcp, events: h.events, log: silentLog, health: () => ({ ok: true }), maxApprovalTimeoutMinutes: 90,
    ...extra,
  });
}

const mutate = (app: FastifyInstance, method: 'POST' | 'PATCH', url: string, payload: object) =>
  app.inject({ method, url, headers: { 'x-hub': '1', origin: ORIGIN }, payload });

// ── peaks ───────────────────────────────────────────────────────────────────

test('foldPeaks keeps the loudest block of each bar and normalizes to 1', () => {
  assert.deepEqual(foldPeaks([0.1, 0.5, 0.2, 0.25], 2), [1, 0.5]);
  assert.deepEqual(foldPeaks([0, 0, 0], 2), [0, 0]);
  assert.deepEqual(foldPeaks([], 10), []);
  assert.equal(foldPeaks([0.3, 0.6], 600).length, 2, 'never more bars than blocks');
});

test('peaks: real ffmpeg decode of a loud second then a silent second, cached per file version', { skip: !ffmpeg && 'ffmpeg not installed' }, async () => {
  const h = harness();
  const dir = tempDir('hub-peaks-');
  const audio = path.join(dir, 'tone.wav');
  execFileSync(ffmpeg!, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono',
    '-filter_complex', '[1]atrim=duration=1[s];[0][s]concat=n=2:v=0:a=1', '-ar', '44100', '-ac', '1', audio]);
  addItem(h, { id: 'item-1' });
  h.db.prepare("INSERT INTO inbox_media (id, item_id, ordinal, root, path, mime, bytes) VALUES ('m1', 'item-1', 0, ?, ?, 'audio/wav', ?)")
    .run(dir, audio, fs.statSync(audio).size);
  const cache = path.join(dir, 'cache');
  const service = new PeaksService(h.db, cache, ffmpeg, silentLog);

  const first = await service.get('m1');
  assert.ok(first.ok);
  assert.ok(Math.abs(first.value.durationMs - 2000) < 50, `duration ${first.value.durationMs}`);
  const { peaks } = first.value;
  const half = Math.floor(peaks.length / 2);
  assert.ok(peaks.slice(0, half - 2).every((value) => value > 0.8), 'the tone half is loud');
  assert.ok(peaks.slice(half + 2).every((value) => value < 0.01), 'the silent half is flat');
  assert.equal(fs.readdirSync(cache).length, 1);
  assert.equal((h.db.prepare("SELECT duration_ms FROM inbox_media WHERE id = 'm1'").get() as { duration_ms: number }).duration_ms, first.value.durationMs);

  const broken = new PeaksService(h.db, cache, '/nonexistent/ffmpeg', silentLog);
  assert.ok((await broken.get('m1')).ok, 'second read comes from the cache, without ffmpeg');

  fs.utimesSync(audio, new Date(), new Date(Date.now() + 5000));
  assert.equal((await broken.get('m1')).ok, false, 'a changed file is decoded again, not served stale');

  assert.deepEqual(await service.get('nope'), { ok: false, status: 404, error: 'media not found' });
});

test('peaks: only audio and video, and no ffmpeg means 503, not a crash', async () => {
  const h = harness();
  const dir = tempDir('hub-peaks-');
  fs.writeFileSync(path.join(dir, 'a.png'), 'x');
  fs.writeFileSync(path.join(dir, 'a.mp3'), 'x');
  addItem(h, { id: 'item-1' });
  h.db.prepare("INSERT INTO inbox_media (id, item_id, ordinal, root, path, mime, bytes) VALUES ('img', 'item-1', 0, ?, ?, 'image/png', 1), ('mp3', 'item-1', 1, ?, ?, 'audio/mpeg', 1)")
    .run(dir, path.join(dir, 'a.png'), dir, path.join(dir, 'a.mp3'));
  const service = new PeaksService(h.db, path.join(dir, 'cache'), null, silentLog);
  assert.equal((await service.get('img') as { status: number }).status, 415);
  assert.equal((await service.get('mp3') as { status: number }).status, 503);
});

// ── inbox reads ─────────────────────────────────────────────────────────────

test('inbox list: open before snoozed, counts per category, category filter', () => {
  const h = harness();
  addItem(h, { id: 'a', category: 'media', minutesAgo: 30 });
  addItem(h, { id: 'b', category: 'code', minutesAgo: 5 });
  addItem(h, { id: 'c', category: 'listing', status: 'snoozed', minutesAgo: 1 });
  addItem(h, { id: 'd', category: 'media', status: 'resolved' });

  const active = listInbox(h.db, { status: 'active' });
  assert.deepEqual(active.items.map((item) => item.id), ['b', 'a', 'c']);
  assert.deepEqual(active.counts, { all: 3, media: 1, listing: 1, code: 1, other: 0 });
  assert.equal(active.openCount, 2);

  const media = listInbox(h.db, { status: 'active', category: 'media' });
  assert.deepEqual(media.items.map((item) => item.id), ['a']);
  assert.equal(media.counts.all, 3, 'chip counts ignore the selected category');
});

test('inbox detail: steps parsed, media shown by file name only, exact approval input', async () => {
  const h = harness();
  const dir = tempDir('hub-detail-');
  fs.writeFileSync(path.join(dir, 'track.mp3'), 'x');
  addHubSession(h.db, { sessionId: 's1', folder: dir });
  addItem(h, { id: 'r1', kind: 'review', category: 'media', steps: [{ ok: true, text: 'Made the track' }, { ok: false, text: 'Loop may click' }] });
  h.db.prepare("UPDATE inbox_items SET thread_id = 'thread-s1' WHERE id = 'r1'").run();
  h.db.prepare("INSERT INTO inbox_media (id, item_id, ordinal, root, path, mime, bytes) VALUES ('m1', 'r1', 0, ?, ?, 'audio/mpeg', 1)")
    .run(dir, path.join(dir, 'track.mp3'));

  const detail = inboxDetail(h.db, 'r1', (id) => h.service.get(id))!;
  assert.deepEqual(detail.item.steps, [{ ok: true, text: 'Made the track' }, { ok: false, text: 'Loop may click' }]);
  assert.deepEqual(detail.media.map(({ name, url }) => ({ name, url })), [{ name: 'track.mp3', url: '/api/media/m1' }]);
  assert.ok(!JSON.stringify(detail).includes(dir), 'no full paths reach the browser');
  assert.deepEqual(detail.context, { threadTitle: 'Test thread', folderName: path.basename(dir), cardKey: null });
  assert.equal(inboxDetail(h.db, 'missing', (id) => h.service.get(id)), null);

  // A live Claude prompt: the exact input comes back parsed.
  await h.emit({ kind: 'permission_request', sessionId: 's1', requestId: 'req-1', toolName: 'Bash', input: { command: 'rm -rf build', description: 'clean' },
    timestamp: new Date(h.clock.now).toISOString() });
  const itemId = (h.db.prepare("SELECT id FROM inbox_items WHERE kind = 'approval'").get() as { id: string }).id;
  const approval = inboxDetail(h.db, itemId, (id) => h.service.get(id))!.approval!;
  assert.deepEqual(approval.input, { command: 'rm -rf build', description: 'clean' });
  assert.equal(approval.status, 'live');
  assert.ok(approval.timeout_at);
});

test('questions are answered, not approved; the session gets the answer', async () => {
  const h = harness();
  addItem(h, { id: 'q1', kind: 'question', sessionId: 's9' });
  const app = await server(h);
  assert.equal((await mutate(app, 'POST', '/api/inbox/q1/approve', {})).statusCode, 409);
  assert.equal((await mutate(app, 'POST', '/api/inbox/q1/send-back', { feedback: 'Use the blue one' })).statusCode, 200);
  assert.deepEqual(h.channel.messages.map((m) => m.content), ['The user answered: Use the blue one']);
  await app.close();
});

// ── HTTP surface ────────────────────────────────────────────────────────────

test('HTTP inbox: active listing with counts; detail; 404 as JSON', async () => {
  const h = harness();
  addItem(h, { id: 'a', category: 'media' });
  addItem(h, { id: 'b', category: 'code', status: 'snoozed' });
  const app = await server(h);
  const list = (await app.inject({ method: 'GET', url: '/api/inbox?status=active' })).json() as InboxListResponse;
  assert.deepEqual(list.items.map((item) => item.id), ['a', 'b']);
  assert.equal(list.counts.all, 2);
  assert.equal((await app.inject({ method: 'GET', url: '/api/inbox?category=bogus' })).statusCode, 400);
  assert.equal(((await app.inject({ method: 'GET', url: '/api/inbox/a' })).json() as InboxDetail).item.id, 'a');
  const missing = await app.inject({ method: 'GET', url: '/api/inbox/zzz' });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().error.code, 'NOT_FOUND');
  await app.close();
});

test('every response refuses framing (clickjacking on the approve buttons)', async () => {
  const app = await server(harness());
  const response = await app.inject({ method: 'GET', url: '/api/health' });
  assert.equal(response.headers['x-frame-options'], 'DENY');
  assert.equal(response.headers['content-security-policy'], "frame-ancestors 'none'");
  await app.close();
});

test('UI: static build served with the right caching; ping links redirect; unknown pages get the app 404', async () => {
  const ui = tempDir('hub-ui-');
  fs.mkdirSync(path.join(ui, 'inbox'));
  fs.mkdirSync(path.join(ui, '_next', 'static', 'chunks'), { recursive: true });
  fs.writeFileSync(path.join(ui, 'index.html'), '<p>home</p>');
  fs.writeFileSync(path.join(ui, 'inbox', 'index.html'), '<p>inbox</p>');
  fs.writeFileSync(path.join(ui, '404.html'), '<p>not here</p>');
  fs.writeFileSync(path.join(ui, '_next', 'static', 'chunks', 'app.js'), 'console.log(1)');
  const app = await server(harness(), { uiDir: ui });

  const inbox = await app.inject({ method: 'GET', url: '/inbox/' });
  assert.equal(inbox.statusCode, 200);
  assert.match(inbox.body, /inbox/);
  assert.equal(inbox.headers['cache-control'], 'no-cache');
  assert.equal(inbox.headers['x-frame-options'], 'DENY');

  const asset = await app.inject({ method: 'GET', url: '/_next/static/chunks/app.js' });
  assert.equal(asset.headers['cache-control'], 'public, max-age=31536000, immutable');

  const link = await app.inject({ method: 'GET', url: '/inbox/0193abcd' });
  assert.equal(link.statusCode, 302);
  assert.equal(link.headers.location, '/inbox/?item=0193abcd');

  const page404 = await app.inject({ method: 'GET', url: '/nowhere' });
  assert.equal(page404.statusCode, 404);
  assert.match(page404.body, /not here/);

  const api404 = await app.inject({ method: 'GET', url: '/api/nowhere' });
  assert.equal(api404.statusCode, 404);
  assert.equal(api404.json().error.code, 'NOT_FOUND');
  assert.ok([403, 404].includes((await app.inject({ method: 'GET', url: '/.env' })).statusCode), 'dotfiles are never served');
  await app.close();

  const unbuilt = await server(harness(), { uiDir: path.join(ui, 'missing') });
  assert.match((await unbuilt.inject({ method: 'GET', url: '/' })).body, /isn't built yet/);
  await unbuilt.close();
});

test('settings: keep-awake toggles and is reported; unknown keys refused; Telegram test needs setup', async () => {
  const h = harness();
  const calls: boolean[] = [];
  let enabled = false;
  const keepAwake = {
    state: () => ({ enabled, active: enabled, problem: null }),
    set: (value: boolean) => {
      calls.push(value);
      enabled = value;
      return { enabled, active: enabled, problem: null };
    },
  };
  const app = await server(h, { keepAwake, telegram: { configured: false, test: async () => ({ sent: true, error: null }) } });
  const changed: string[] = [];
  h.events.onChange((change) => changed.push(change.type));

  const on = (await mutate(app, 'PATCH', '/api/settings', { keepAwake: true })).json() as SettingsResponse;
  assert.deepEqual(on.keepAwake, { enabled: true, active: true, problem: null });
  assert.deepEqual(calls, [true]);
  assert.equal((h.db.prepare("SELECT value_json FROM settings WHERE key = 'power.keep_awake'").get() as { value_json: string }).value_json, 'true');
  assert.ok(changed.includes('settings.changed'));
  assert.equal((await mutate(app, 'PATCH', '/api/settings', { sneaky: 1 })).statusCode, 400);
  assert.equal((await mutate(app, 'POST', '/api/settings/telegram/test', {})).statusCode, 409);
  await app.close();

  const configured = await server(h, { telegram: { configured: true, test: async () => ({ sent: true, error: null }) } });
  assert.deepEqual((await mutate(configured, 'POST', '/api/settings/telegram/test', {})).json(), { sent: true, error: null });
  await configured.close();
});

// ── keep-awake ──────────────────────────────────────────────────────────────

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  killed = false;
  kill(): boolean {
    this.killed = true;
    this.exitCode = 0;
    this.emit('exit', 0, 'SIGTERM');
    return true;
  }
}

test('keep-awake holds caffeinate -i tied to our pid, and lets go when turned off', () => {
  const spawned: Array<{ command: string; args: string[]; child: FakeChild }> = [];
  const keepAwake = new KeepAwake(silentLog, (command, args) => {
    const child = new FakeChild();
    spawned.push({ command, args, child });
    return child as unknown as ChildProcess;
  }, () => true, 4242);

  assert.deepEqual(keepAwake.set(true), { enabled: true, active: true, problem: null });
  assert.deepEqual(spawned.map(({ command, args }) => [command, ...args]), [['/usr/bin/caffeinate', '-i', '-w', '4242']]);
  keepAwake.set(true);
  assert.equal(spawned.length, 1, 'never two at once');
  assert.deepEqual(keepAwake.set(false), { enabled: false, active: false, problem: null });
  assert.equal(spawned[0]!.child.killed, true);

  const elsewhere = new KeepAwake(silentLog, () => assert.fail('must not spawn'), () => false);
  assert.deepEqual(elsewhere.set(true), { enabled: true, active: false, problem: 'caffeinate is only available on macOS' });
});

// ── launchd ─────────────────────────────────────────────────────────────────

test('the launchd plist is valid, escapes paths, restarts only on failure and marks the service', { skip: process.platform !== 'darwin' && 'macOS only' }, async () => {
  const { plist, LABEL } = await import('../src/service.js');
  const dir = tempDir('hub-plist-');
  const file = path.join(dir, 'p.plist');
  const xmlText = plist({ node: '/opt/node 22/bin/node', packageDir: '/Users/me/A & B/hub-helper', logFile: '/tmp/log <1>.log', path: '/usr/bin:/bin' });
  fs.writeFileSync(file, xmlText);
  execFileSync('/usr/bin/plutil', ['-lint', file]);
  const parsed = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' })) as Record<string, unknown>;
  assert.equal(parsed.Label, LABEL);
  assert.deepEqual(parsed.ProgramArguments, ['/opt/node 22/bin/node', '--import', 'tsx', '/Users/me/A & B/hub-helper/src/main.ts']);
  assert.equal(parsed.WorkingDirectory, '/Users/me/A & B/hub-helper');
  assert.deepEqual(parsed.KeepAlive, { SuccessfulExit: false });
  assert.deepEqual(parsed.EnvironmentVariables, { HUB_SERVICE: '1', PATH: '/usr/bin:/bin' });
  assert.equal(parsed.StandardErrorPath, '/tmp/log <1>.log');
});

test('the CloudCLI plist runs the built server from the repo with a clean, explicit environment', { skip: process.platform !== 'darwin' && 'macOS only' }, async () => {
  const { cloudcliPlist, CLOUDCLI_LABEL } = await import('../src/service.js');
  const dir = tempDir('hub-cloud-plist-');
  const file = path.join(dir, 'c.plist');
  fs.writeFileSync(file, cloudcliPlist({ node: '/opt/node 22/bin/node', repo: '/Users/me/A & B/repo', logFile: '/tmp/cloud <1>.log', path: '/usr/bin:/bin', home: '/Users/me', user: 'me' }));
  execFileSync('/usr/bin/plutil', ['-lint', file]);
  const parsed = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' })) as Record<string, unknown>;
  assert.equal(parsed.Label, CLOUDCLI_LABEL);
  assert.deepEqual(parsed.ProgramArguments, ['/opt/node 22/bin/node', '/Users/me/A & B/repo/dist-server/server/index.js']);
  assert.equal(parsed.WorkingDirectory, '/Users/me/A & B/repo', 'the repo root, so CloudCLI reads its .env');
  assert.deepEqual(parsed.KeepAlive, { SuccessfulExit: false });
  assert.equal(parsed.RunAtLoad, true);
  assert.deepEqual(parsed.EnvironmentVariables, { HOME: '/Users/me', USER: 'me', LANG: 'en_US.UTF-8', PATH: '/usr/bin:/bin' });
  assert.equal(parsed.StandardOutPath, '/tmp/cloud <1>.log');
});

test('hub sends pre-allow only the hub\'s own reporting tools for Claude, nothing for Codex, and always re-assert the mode', async () => {
  const { hubSendOptions } = await import('../src/session-options.js');
  const claude = hubSendOptions('claude', 'default') as { toolsSettings: { allowedTools: string[]; skipPermissions: boolean } };
  assert.deepEqual(claude.toolsSettings.allowedTools.slice(0, 3), ['mcp__agent-hub__request_review', 'mcp__agent-hub__ask_user', 'mcp__agent-hub__report_result']);
  assert.ok(claude.toolsSettings.allowedTools.every((tool: string) => tool.startsWith('mcp__agent-hub__')), 'only hub tools, never a shell or file tool');
  assert.equal(claude.toolsSettings.skipPermissions, false);
  assert.ok(claude.toolsSettings.allowedTools.every((tool) => tool.startsWith('mcp__agent-hub__')), 'no built-in tool is ever pre-allowed');
  assert.deepEqual(hubSendOptions('codex', null), { permissionMode: 'acceptEdits', enforcePermissionMode: true });

  // Answering a question re-asserts the session's mode too (it used to send no mode at all).
  const h = harness();
  addHubSession(h.db, { sessionId: 's1', agent: 'claude' });
  addItem(h, { id: 'q1', kind: 'question', sessionId: 's1' });
  await h.service.sendBack('q1', 'yes', 'desktop');
  assert.equal(h.channel.messages[0]?.options.permissionMode, 'default');
  assert.equal(h.channel.messages[0]?.options.enforcePermissionMode, true);
});

// ── decisions while the agent is still finishing its turn ──────────────────

test('approving a review while the agent is still busy: resolved now, delivered once when the turn ends', async () => {
  const h = harness();
  addHubSession(h.db, { sessionId: 's1', agent: 'claude' });
  addItem(h, { id: 'r1', kind: 'review', sessionId: 's1' });
  h.channel.busy.add('s1');

  assert.deepEqual(await h.service.approve('r1', 'looks good', 'desktop'), { queued: true });
  const detail = inboxDetail(h.db, 'r1', (id) => h.service.get(id))!;
  assert.equal(detail.item.status, 'resolved');
  assert.equal(detail.item.resolution, 'approved');
  assert.equal(detail.item.outbox_pending, true);
  assert.equal(h.channel.messages.length, 0);
  await assert.rejects(h.service.approve('r1', null, 'desktop'), /already resolved/, 'a second click is refused, not queued twice');

  // Still running: the sweep leaves it alone.
  h.running.add('s1');
  await h.service.sweep();
  assert.equal(h.channel.messages.length, 0);

  // The turn ends: delivered exactly once, with the session's mode re-asserted.
  h.channel.busy.delete('s1');
  h.running.delete('s1');
  await h.emit({ kind: 'complete', sessionId: 's1' });
  assert.deepEqual(h.channel.messages.map((m) => m.content), ['Approved by you. looks good Continue.']);
  assert.equal(h.channel.messages[0]?.options.enforcePermissionMode, true);
  assert.equal(inboxDetail(h.db, 'r1', (id) => h.service.get(id))!.item.outbox_pending, false);
  await h.service.sweep();
  await h.emit({ kind: 'complete', sessionId: 's1' });
  assert.equal(h.channel.messages.length, 1, 'never sent twice');
});

test('a missed "complete" is covered by the sweep once the session is idle', async () => {
  const h = harness();
  addHubSession(h.db, { sessionId: 's2', agent: 'claude' });
  addItem(h, { id: 'q1', kind: 'question', sessionId: 's2' });
  h.channel.busy.add('s2');
  assert.deepEqual(await h.service.sendBack('q1', 'Amber', 'phone'), { queued: true });
  h.channel.busy.delete('s2');
  await h.service.sweep();
  assert.deepEqual(h.channel.messages.map((m) => m.content), ['The user answered: Amber']);
});

test('other send failures still fail loudly and leave the item open', async () => {
  const h = harness();
  addHubSession(h.db, { sessionId: 's3', agent: 'claude' });
  addItem(h, { id: 'r2', kind: 'review', sessionId: 's3' });
  h.channel.sendMessage = async () => {
    throw new Error('not connected');
  };
  await assert.rejects(h.service.approve('r2', null, 'desktop'), /could not reach the session/);
  assert.equal(inboxDetail(h.db, 'r2', (id) => h.service.get(id))!.item.status, 'open');
});

// ── owner check through tailscale serve ─────────────────────────────────────

test('anything that looks proxied must carry the owner\'s Tailscale login; direct loopback is the desktop', async () => {
  const app = await server(harness(), { config: { allowedOrigins: [ORIGIN, 'https://mac.tail0.ts.net'], ownerTailscaleLogin: 'Owner@github', mcpToken: 'm'.repeat(40) } });
  const get = (headers: Record<string, string>) => app.inject({ method: 'GET', url: '/api/health', headers });
  assert.equal((await get({ host: '127.0.0.1:3100' })).statusCode, 200, 'desktop');
  assert.equal((await get({ host: 'localhost:3100' })).statusCode, 200, 'desktop');
  assert.equal((await get({ host: 'mac.tail0.ts.net' })).statusCode, 403, 'a tailnet name without a login (e.g. a tagged device)');
  assert.equal((await get({ host: '127.0.0.1:3100', 'x-forwarded-for': '100.64.0.9' })).statusCode, 403, 'forwarded without a login');
  assert.equal((await get({ host: '127.0.0.1:3100', 'tailscale-headers-info': 'https://tailscale.com/s/serve-headers' })).statusCode, 403);
  assert.equal((await get({ host: 'mac.tail0.ts.net', 'tailscale-user-login': 'someone@else' })).statusCode, 403);
  assert.equal((await get({ host: 'mac.tail0.ts.net', 'x-forwarded-for': '100.64.0.9', 'tailscale-user-login': 'Owner@github' })).statusCode, 200, 'the owner\'s phone');
  await app.close();

  const noOwner = await server(harness());
  assert.equal((await noOwner.inject({ method: 'GET', url: '/api/health', headers: { host: 'mac.tail0.ts.net', 'tailscale-user-login': 'Owner@github' } })).statusCode, 403,
    'with no owner configured, nothing proxied gets in');
  await noOwner.close();
});
