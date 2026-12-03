/**
 * A hub-helper for hub-ui's browser tests (apps/hub-ui/e2e). It runs the real
 * HTTP server, approval service, MCP tools, media and peaks code and serves
 * the built UI; only CloudCLI is replaced, by FakeChannel, which records what
 * would have been sent. Never touches ~/.agent-hub or a real session.
 *
 * Test-only controls live under /__test (this file only, never in main.ts):
 *   POST /__test/reset                     fresh database and fake
 *   POST /__test/prompt   {session, tool, input}   a live permission prompt
 *   POST /__test/expire   {approvalId}             the timeout passes; the turn ends
 *   POST /__test/codex    {command, reason}        a Codex request_approval
 *   POST /__test/review   {title, steps}           a request_review with a 10-minute mp3
 *   POST /__test/question {question}
 *   POST /__test/busy     {session, busy}          CloudCLI refuses messages (run in progress)
 *   POST /__test/complete {session}                the session's turn ends
 *   GET  /__test/state                     frames, messages, actions, Range headers
 *
 *   E2E_PORT=3199 HUB_UI_DIR=../../apps/hub-ui/out node --import tsx test/e2e-server.ts
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { z } from 'zod';

import type { ApprovableAction } from '../src/approvals/approvable.js';
import { ApprovalService } from '../src/approvals/service.js';
import { openDb, type Db } from '../src/db.js';
import { HubEvents } from '../src/events.js';
import { createHttpServer } from '../src/http.js';
import { McpEndpoint } from '../src/mcp.js';
import { findFfmpeg, PeaksService } from '../src/peaks.js';
import { ThreadService } from '../src/threads.js';
import { addHubSession, FakeChannel, RecordingNotifier, silentLog } from './helpers.js';

const port = Number(process.env.E2E_PORT ?? 3199);
const origin = `http://127.0.0.1:${port}`;
const uiDir = path.resolve(process.env.HUB_UI_DIR ?? path.join(import.meta.dirname, '..', '..', '..', 'apps', 'hub-ui', 'out'));
const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hub-e2e-')));
const ffmpeg = findFfmpeg();

// A 10-minute mp3 with a slow swell, so the waveform has shape and seeking needs a Range request.
const track = path.join(work, 'track.mp3');
if (ffmpeg) {
  execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=600:sample_rate=44100',
    '-af', "volume='0.15+0.85*abs(sin(t/9))':eval=frame", '-b:a', '128k', track]);
}
fs.writeFileSync(path.join(work, 'notes.txt'), 'Loop point near 41:10 may click.\n');

type World = {
  db: Db;
  channel: FakeChannel;
  notifier: RecordingNotifier;
  service: ApprovalService;
  mcp: McpEndpoint;
  actions: ApprovableAction[];
  keepAwake: boolean;
};

const events = new HubEvents();
const ranges: string[] = [];
let world: World;

function build(): World {
  const db = openDb(':memory:');
  const channel = new FakeChannel();
  const notifier = new RecordingNotifier();
  const actions: ApprovableAction[] = [];
  const service = new ApprovalService({
    db, channel, notifier, events, log: silentLog,
    rest: {
      session: async (sessionId: string) => ({ sessionId, provider: 'claude', summary: sessionId === 'claude-1' ? 'Fix the build' : 'Publish the release', project: null }),
      activeModel: async () => ({ model: null, effort: null, permissionMode: 'default' }),
      running: async () => [],
    },
    timeoutMinutes: () => 15,
    runAction: async (action) => {
      actions.push(action);
      return { exitCode: 0, signal: null, stdout: '', stderr: 'To ../remote.git\n * [new branch]      main -> main\n', timedOut: false, durationMs: 40 };
    },
    folderFor: () => work,
  });
  const threads = new ThreadService(db, { createSession: async () => ({ sessionId: 'new' }) }, channel, `${origin}/mcp`, silentLog);
  const mcp = new McpEndpoint({ db, approvals: service, threads, notifier, events });
  addHubSession(db, { sessionId: 'claude-1', agent: 'claude', folder: work, hubRef: 'hub_claude' });
  addHubSession(db, { sessionId: 'codex-1', agent: 'codex', folder: work, hubRef: 'hub_codex' });
  addHubSession(db, { sessionId: 'claude-2', agent: 'claude', folder: work, hubRef: 'hub_review' });
  return { db, channel, notifier, service, mcp, actions, keepAwake: false };
}

world = build();

const callTool = async (name: string, args: Record<string, unknown>) => {
  const answer = await world.mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) as
    { result: { content: Array<{ text: string }>; isError?: boolean } };
  if (answer.result.isError) {
    throw new Error(answer.result.content[0]?.text ?? 'tool failed');
  }
  return answer.result.content[0]?.text ?? '';
};

const app = await createHttpServer({
  config: { allowedOrigins: [origin], ownerTailscaleLogin: null, mcpToken: 'e'.repeat(40) },
  get db() { return world.db; },
  get approvals() { return world.service; },
  get mcp() { return world.mcp; },
  threads: undefined as never,
  events,
  log: silentLog,
  health: () => ({
    ok: true,
    cloudcli: { url: 'http://127.0.0.1:3001', socketConnected: true, approvalTimeoutMinutes: 120, configStale: false },
    approvalTimeoutMinutes: 15, telegramConfigured: true, openInbox: world.service.openCount(),
    keepAwake: { enabled: world.keepAwake, active: world.keepAwake, problem: null },
  }),
  maxApprovalTimeoutMinutes: 90,
  get peaks() { return new PeaksService(world.db, path.join(work, 'peaks'), ffmpeg, silentLog); },
  keepAwake: {
    state: () => ({ enabled: world.keepAwake, active: world.keepAwake, problem: null }),
    set: (enabled: boolean) => {
      world.keepAwake = enabled;
      return { enabled, active: enabled, problem: null };
    },
  },
  telegram: { configured: true, test: async () => ({ sent: true, error: null }) },
  uiDir,
} as Parameters<typeof createHttpServer>[0]);

app.addHook('onRequest', async (request) => {
  if (request.url.startsWith('/api/media/') && !request.url.endsWith('/peaks') && request.headers.range) {
    ranges.push(request.headers.range);
  }
});

const body = <T extends z.ZodType>(schema: T, value: unknown): z.infer<T> => schema.parse(value ?? {});

app.post('/__test/reset', async () => {
  world.service.stop();
  world = build();
  ranges.length = 0;
  events.publish({ type: 'inbox.changed', id: 'reset', openCount: 0 });
  return { ok: true };
});

let requestCounter = 0;
app.post('/__test/prompt', async (request) => {
  const { session, tool, input } = body(z.object({ session: z.string().default('claude-1'), tool: z.string().default('Bash'), input: z.unknown() }), request.body);
  requestCounter += 1;
  await world.service.onEvent({ kind: 'permission_request', sessionId: session, requestId: `req-${requestCounter}`, toolName: tool, input,
    timestamp: new Date().toISOString() });
  const row = world.db.prepare('SELECT a.id AS approvalId, i.id AS itemId FROM approvals a LEFT JOIN inbox_items i ON i.approval_id = a.id WHERE a.cloudcli_request_id = ?')
    .get(`req-${requestCounter}`) as { approvalId: string; itemId: string | null } | undefined;
  return { requestId: `req-${requestCounter}`, ...row };
});

app.post('/__test/expire', async (request) => {
  const { approvalId } = body(z.object({ approvalId: z.string() }), request.body);
  const approval = world.service.get(approvalId);
  world.db.prepare('UPDATE approvals SET timeout_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), approvalId);
  await world.service.sweep();
  await world.service.onEvent({ kind: 'complete', sessionId: approval.cloudcli_session_id, timestamp: new Date().toISOString() });
  return world.service.get(approvalId);
});

app.post('/__test/codex', async (request) => {
  const { command, reason } = body(z.object({ command: z.string(), reason: z.string().default('publish the release') }), request.body);
  const text = await callTool('request_approval', { hub_ref: 'hub_codex', command, reason });
  await world.service.onEvent({ kind: 'complete', sessionId: 'codex-1', timestamp: new Date().toISOString() });
  const itemId = (world.db.prepare("SELECT id FROM inbox_items WHERE kind = 'approval' ORDER BY created_at DESC LIMIT 1").get() as { id: string }).id;
  return { text, itemId };
});

app.post('/__test/review', async (request) => {
  const { title, steps } = body(z.object({ title: z.string(), steps: z.array(z.object({ ok: z.boolean(), text: z.string() })).default([]) }), request.body);
  const files = ffmpeg ? ['track.mp3', 'notes.txt'] : ['notes.txt'];
  await callTool('request_review', { hub_ref: 'hub_review', title, category: 'media', steps, files, primary_label: 'Approve and upload' });
  const itemId = (world.db.prepare("SELECT id FROM inbox_items WHERE kind = 'review' ORDER BY created_at DESC LIMIT 1").get() as { id: string }).id;
  return { itemId };
});

app.post('/__test/question', async (request) => {
  const { question } = body(z.object({ question: z.string() }), request.body);
  await callTool('ask_user', { hub_ref: 'hub_claude', question });
  const itemId = (world.db.prepare("SELECT id FROM inbox_items WHERE kind = 'question' ORDER BY created_at DESC LIMIT 1").get() as { id: string }).id;
  return { itemId };
});

app.post('/__test/busy', async (request) => {
  const { session, busy } = body(z.object({ session: z.string(), busy: z.boolean() }), request.body);
  if (busy) {
    world.channel.busy.add(session);
  } else {
    world.channel.busy.delete(session);
  }
  return { ok: true };
});

app.post('/__test/complete', async (request) => {
  const { session } = body(z.object({ session: z.string() }), request.body);
  await world.service.onEvent({ kind: 'complete', sessionId: session, timestamp: new Date().toISOString() });
  return { ok: true };
});

app.get('/__test/state', async () => ({
  frames: world.channel.frames,
  messages: world.channel.messages,
  actions: world.actions,
  ranges,
  pings: world.notifier.pings.length,
  grants: world.db.prepare('SELECT tool_name, consumed_at FROM grants').all(),
}));

await app.listen({ host: '127.0.0.1', port });
process.stdout.write(`e2e hub-helper on ${origin} (ui: ${uiDir}, ffmpeg: ${ffmpeg ?? 'none'})\n`);
const close = async () => {
  world.service.stop();
  await app.close();
  fs.rmSync(work, { recursive: true, force: true });
  process.exit(0);
};
process.on('SIGTERM', () => void close());
process.on('SIGINT', () => void close());
