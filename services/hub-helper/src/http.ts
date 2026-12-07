/**
 * hub-helper's HTTP surface (BUILD-PLAN.md section 3; M1 subset).
 *
 * Who may call it (section 1, "Auth on hub-helper"):
 * - it binds to loopback only, so every request is local: the desktop
 *   directly, or the phone through `tailscale serve`;
 * - a request carrying `Tailscale-User-Login` must name the configured owner;
 * - cross-site requests are refused: an `Origin` must be allowed, every
 *   mutation needs `X-Hub: 1` (which a cross-site page can't send without a
 *   preflight that never succeeds), and no CORS headers are ever sent;
 * - `/mcp` needs the bearer token as well.
 */
import { timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { z } from 'zod';

import { NotApprovableError } from './approvals/approvable.js';
import { ConflictError, NotFoundError, type ApprovalService, type Via } from './approvals/service.js';
import type { HubConfig } from './config.js';
import type { BoardService } from './boards.js';
import type { ChatImages } from './chat-images.js';
import { CHAT_IMPORT_ROOTS_KEY, ChatConflict, type ChatService } from './chats.js';
import type { AccountsResponse, ClientFrame, DotSettings, HubChange, KeepAwakeState, SettingsResponse } from './contract.js';
import type { DotService } from './dot.js';
import type { HandoffService } from './handoffs.js';
import type { LiveSessions } from './live.js';
import type { OrchestratorService } from './orchestrator.js';
import { DEFAULT_TELEGRAM_DELAY_MINUTES, TELEGRAM_DELAY_KEY, TELEGRAM_DETAIL_KEY, TELEGRAM_ENABLED_KEY } from './telegram.js';
import { listRules, removeRule } from './rules.js';
import type { UsageService } from './usage.js';
import { getSetting, setSetting, type Db } from './db.js';
import type { HubEvents } from './events.js';
import { CATEGORIES, inboxDetail, listInbox } from './inbox.js';
import type { Logger } from './log.js';
import type { McpEndpoint } from './mcp.js';
import { KEEP_AWAKE_KEY as KEEP_AWAKE_SETTING } from './keep-awake.js';
import { openMedia } from './media.js';
import type { PeaksService } from './peaks.js';
import type { ThreadService } from './threads.js';

export type HealthSource = () => Record<string, unknown> | Promise<Record<string, unknown>>;

export type HttpDeps = {
  config: Pick<HubConfig, 'allowedOrigins' | 'ownerTailscaleLogin'> & { mcpToken: string };
  db: Db;
  approvals: ApprovalService;
  threads: ThreadService;
  mcp: McpEndpoint;
  events: HubEvents;
  log: Logger;
  health: HealthSource;
  /** Largest approval timeout allowed: CloudCLI's minus 30 minutes (BUILD-PLAN.md section 4). */
  maxApprovalTimeoutMinutes: number;
  peaks?: Pick<PeaksService, 'get'>;
  keepAwake?: { state(): KeepAwakeState; set(enabled: boolean): KeepAwakeState };
  telegram?: { configured: boolean; test(): Promise<{ sent: boolean; error: string | null }> };
  /** The built hub-ui (`apps/hub-ui/out`); null serves a "not built" page. */
  uiDir?: string | null;
  chats?: ChatService;
  /** History pictures handed out by the chat service. */
  chatImages?: ChatImages;
  /** Records that you're looking at the hub (a focused page's heartbeat). */
  presence?: { mark: () => void };
  handoffs?: HandoffService;
  live?: LiveSessions;
  /** Subscribes hub-helper's CloudCLI socket to these sessions, so a watched run's events arrive. */
  watchSessions?: (sessionIds: string[]) => void;
  boards?: BoardService;
  orchestrator?: OrchestratorService;
  dot?: DotService;
  usage?: UsageService;
  /** Login status per agent (Settings, Accounts). */
  accounts?: () => Promise<AccountsResponse>;
};

/** Largest chat attachment, as CloudCLI's own upload limit. */
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_WATCHED_SESSIONS = 20;

const OFF_STATE: KeepAwakeState = { enabled: false, active: false, problem: 'not available' };

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
const PROXY_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'forwarded', 'tailscale-user-login', 'tailscale-headers-info'];

/** A request that didn't come straight from a browser on this Mac to a loopback address. */
function looksProxied(request: FastifyRequest): boolean {
  return !LOOPBACK_HOST.test(request.headers.host ?? '') || PROXY_HEADERS.some((name) => request.headers[name] !== undefined);
}
const SAFE_METHODS = new Set(['GET', 'HEAD']);

function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Who answered, for `decided_via`: told by the browser, not the route in. The Mac's Dock app comes through
 * tailscale serve just like the phone does.
 */
export function via(request: FastifyRequest): Via {
  const agent = String(request.headers['user-agent'] ?? '');
  return /iPhone|iPad|iPod|Android|Mobile/i.test(agent) ? 'phone' : 'desktop';
}

export const APPROVAL_TIMEOUT_KEY = 'approval.timeout_minutes';
export const DEFAULT_APPROVAL_TIMEOUT_MINUTES = 15;

export async function createHttpServer(deps: HttpDeps): Promise<FastifyInstance> {
  const app = Fastify({ logger: false, bodyLimit: 1024 * 1024, trustProxy: false });
  await app.register(websocket);

  app.addHook('onRequest', async (request, reply) => {
    const deny = (status: number, error: string) => reply.code(status).send({ error: { code: 'FORBIDDEN', message: error } });
    if (!LOOPBACK.has(request.socket.remoteAddress ?? '')) {
      return deny(403, 'local requests only');
    }
    // Only a direct request to a loopback name is the desktop. Anything that looks proxied
    // (tailscale serve, or any other proxy) must name the owner, so a tailnet device without a
    // user identity (a tagged server, say) can't pass as the desktop by sending no header.
    const login = request.headers['tailscale-user-login'];
    if (looksProxied(request) && (!deps.config.ownerTailscaleLogin || login !== deps.config.ownerTailscaleLogin)) {
      return deny(403, login === undefined ? 'requests through a proxy must come from the owner\'s Tailscale login' : 'this Tailscale user is not the owner');
    }
    const origin = request.headers.origin;
    if (origin !== undefined && !deps.config.allowedOrigins.includes(origin)) {
      return deny(403, 'origin not allowed');
    }
    const pathname = request.url.split('?')[0] ?? '';
    if (pathname === '/mcp') {
      const auth = request.headers.authorization ?? '';
      if (!auth.startsWith('Bearer ') || !sameSecret(auth.slice(7), deps.config.mcpToken)) {
        return reply.code(401).send({ error: { code: 'UNAUTHORIZED', message: 'bearer token required' } });
      }
      return undefined;
    }
    if (!SAFE_METHODS.has(request.method) && request.headers['x-hub'] !== '1') {
      return deny(403, 'missing X-Hub header');
    }
    return undefined;
  });

  app.setErrorHandler((error, _request, reply) => {
    const send = (status: number, code: string, message: string) => reply.code(status).send({ error: { code, message } });
    if (error instanceof z.ZodError) {
      return send(400, 'INVALID_INPUT', error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '));
    }
    if (error instanceof ChatConflict) {
      return send(409, error.code, error.message);
    }
    if (error instanceof ConflictError) {
      return send(409, 'CONFLICT', error.message);
    }
    if (error instanceof NotFoundError) {
      return send(404, 'NOT_FOUND', error.message);
    }
    if (error instanceof NotApprovableError) {
      return send(400, 'NOT_APPROVABLE', error.message);
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status < 500) {
      return send(status, status === 413 ? 'TOO_LARGE' : 'BAD_REQUEST', (error as Error).message);
    }
    // CloudCLI said no (a 4xx from its API): pass its reason on rather than a bare 500.
    const upstream = (error as { name?: string; status?: number }).name === 'CloudCliError' ? (error as { status: number }).status : 0;
    if (upstream >= 400 && upstream < 500) {
      return send(409, 'CLOUDCLI_REFUSED', (error as Error).message);
    }
    if (upstream === 0 && (error as { name?: string }).name === 'CloudCliError') {
      return send(502, 'CLOUDCLI_UNREACHABLE', (error as Error).message);
    }
    deps.log.error('request failed', { error });
    return send(500, 'INTERNAL', 'internal error');
  });

  // The approve buttons must never load inside someone else's frame (clickjacking).
  app.addHook('onSend', async (_request, reply) => {
    reply.header('x-frame-options', 'DENY');
    reply.header('content-security-policy', "frame-ancestors 'none'");
    reply.header('referrer-policy', 'no-referrer');
    reply.header('x-content-type-options', 'nosniff');
  });

  const id = z.object({ id: z.string().min(1) });

  app.get('/api/health', async () => deps.health());

  const settings = (): SettingsResponse => ({
    approvalTimeoutMinutes: getSetting(deps.db, APPROVAL_TIMEOUT_KEY, DEFAULT_APPROVAL_TIMEOUT_MINUTES),
    approvalTimeoutMinutesMax: deps.maxApprovalTimeoutMinutes,
    keepAwake: deps.keepAwake?.state() ?? OFF_STATE,
    telegram: {
      configured: deps.telegram?.configured ?? false,
      enabled: getSetting(deps.db, TELEGRAM_ENABLED_KEY, true),
      detail: getSetting<'titles' | 'minimal'>(deps.db, TELEGRAM_DETAIL_KEY, 'titles'),
      approvalDelayMinutes: getSetting(deps.db, TELEGRAM_DELAY_KEY, DEFAULT_TELEGRAM_DELAY_MINUTES),
    },
    dot: deps.dot?.settings() ?? ({ folder: '', model: null, effort: null, quietStart: null, quietEnd: null, morningEnabled: false, morningAt: '07:00', watchedBoards: [] } satisfies DotSettings),
    chatImportRoots: getSetting<string[]>(deps.db, CHAT_IMPORT_ROOTS_KEY, []),
  });

  app.get('/api/settings', async () => settings());

  app.patch('/api/settings', async (request) => {
    const body = z.object({
      approvalTimeoutMinutes: z.number().int().min(1).max(deps.maxApprovalTimeoutMinutes,
        `must be at most ${deps.maxApprovalTimeoutMinutes} (CloudCLI's own timeout minus 30 minutes)`).optional(),
      keepAwake: z.boolean().optional(),
      chatImportRoots: z.array(z.string().min(1).max(1024)).max(50).optional(),
      telegramEnabled: z.boolean().optional(),
      telegramDetail: z.enum(['titles', 'minimal']).optional(),
      telegramApprovalDelayMinutes: z.number().int().min(0).max(60).optional(),
      dot: z.object({
        folder: z.string().min(1).max(1024),
        model: z.string().max(200).nullable(),
        effort: z.string().max(50).nullable(),
        quietStart: z.string().max(5).nullable(),
        quietEnd: z.string().max(5).nullable(),
        morningEnabled: z.boolean(),
        morningAt: z.string().max(5),
        watchedBoards: z.array(z.string().max(200)).max(50),
      }).partial().strict().optional(),
    }).strict().parse(request.body);
    if (body.telegramEnabled !== undefined) {
      setSetting(deps.db, TELEGRAM_ENABLED_KEY, body.telegramEnabled);
    }
    if (body.telegramDetail !== undefined) {
      setSetting(deps.db, TELEGRAM_DETAIL_KEY, body.telegramDetail);
    }
    if (body.telegramApprovalDelayMinutes !== undefined) {
      setSetting(deps.db, TELEGRAM_DELAY_KEY, body.telegramApprovalDelayMinutes);
    }
    if (body.dot !== undefined) {
      if (!deps.dot) {
        throw Object.assign(new Error('Dot is not available here'), { statusCode: 409 });
      }
      deps.dot.updateSettings(body.dot as Partial<DotSettings>);
    }
    if (body.chatImportRoots !== undefined) {
      const roots: string[] = [];
      for (const root of body.chatImportRoots) {
        const expanded = root.trim().replace(/^~(?=$|\/)/, os.homedir());
        if (!path.isAbsolute(expanded)) {
          throw Object.assign(new Error(`${root}: use a full path, like ~/Projects`), { statusCode: 400 });
        }
        let real: string;
        try {
          real = fs.realpathSync(expanded);
        } catch {
          throw Object.assign(new Error(`${root}: no such folder`), { statusCode: 400 });
        }
        if (!fs.statSync(real).isDirectory()) {
          throw Object.assign(new Error(`${root}: not a folder`), { statusCode: 400 });
        }
        if (!roots.includes(real)) {
          roots.push(real);
        }
      }
      setSetting(deps.db, CHAT_IMPORT_ROOTS_KEY, roots);
      deps.events.publish({ type: 'chats.changed' });
    }
    if (body.approvalTimeoutMinutes !== undefined) {
      setSetting(deps.db, APPROVAL_TIMEOUT_KEY, body.approvalTimeoutMinutes);
    }
    if (body.keepAwake !== undefined) {
      if (!deps.keepAwake) {
        throw Object.assign(new Error('keep-awake is not available here'), { statusCode: 409 });
      }
      setSetting(deps.db, KEEP_AWAKE_SETTING, body.keepAwake);
      deps.keepAwake.set(body.keepAwake);
    }
    deps.events.publish({ type: 'settings.changed' });
    return settings();
  });

  app.post('/api/settings/telegram/test', async () => {
    if (!deps.telegram?.configured) {
      throw Object.assign(new Error('Telegram is not set up: add TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID to hub-helper\'s .env'), { statusCode: 409 });
    }
    return deps.telegram.test();
  });

  app.get('/api/inbox', async (request) => {
    const query = z.object({
      status: z.enum(['open', 'snoozed', 'resolved', 'active', 'all']).default('open'),
      category: z.enum(CATEGORIES as [string, ...string[]]).optional(),
    }).parse(request.query);
    return listInbox(deps.db, { status: query.status, category: query.category as (typeof CATEGORIES)[number] | undefined });
  });

  app.get('/api/inbox/:id', async (request) => {
    const { id: itemId } = id.parse(request.params);
    const detail = inboxDetail(deps.db, itemId, (approvalId) => deps.approvals.get(approvalId));
    if (!detail) {
      throw new NotFoundError('inbox item not found');
    }
    return detail;
  });

  app.post('/api/inbox/:id/approve', async (request) => {
    const { id: itemId } = id.parse(request.params);
    const { feedback, remember } = z.object({ feedback: z.string().max(4000).optional(), remember: z.enum(['thread', 'global']).optional() })
      .parse(request.body ?? {});
    const { queued } = await deps.approvals.approve(itemId, feedback?.trim() || null, via(request), remember ?? null);
    return { ok: true, queued };
  });

  app.post('/api/inbox/:id/send-back', async (request) => {
    const { id: itemId } = id.parse(request.params);
    const { feedback } = z.object({ feedback: z.string().trim().min(1).max(4000) }).parse(request.body);
    const { queued } = await deps.approvals.sendBack(itemId, feedback, via(request));
    return { ok: true, queued };
  });

  app.post('/api/inbox/:id/snooze', async (request) => {
    const { id: itemId } = id.parse(request.params);
    const { until } = z.object({ until: z.iso.datetime() }).parse(request.body);
    deps.approvals.snooze(itemId, Date.parse(until));
    return { ok: true };
  });

  app.get('/api/approvals/:id', async (request) => deps.approvals.get(id.parse(request.params).id));

  app.post('/api/approvals/:id/answer', async (request) => {
    const { id: approvalId } = id.parse(request.params);
    const { allow, message, remember } = z.object({ allow: z.boolean(), message: z.string().max(2000).optional(), remember: z.enum(['thread', 'global']).optional() })
      .parse(request.body);
    return deps.approvals.answerLive(approvalId, allow, message ?? null, via(request), remember ?? null);
  });

  app.post('/api/approvals/:id/questions', async (request) => {
    const { id: approvalId } = id.parse(request.params);
    const { answers } = z.object({ answers: z.record(z.string().max(2000), z.string().max(4000)) }).parse(request.body);
    return deps.approvals.answerQuestions(approvalId, answers, via(request));
  });

  // Remembered permissions ("Always allow"), for Settings.
  app.get('/api/permission-rules', async () => ({ rules: listRules(deps.db) }));
  app.delete('/api/permission-rules/:id', async (request) => {
    if (!removeRule(deps.db, id.parse(request.params).id)) {
      throw new NotFoundError('rule not found');
    }
    return { ok: true };
  });

  app.post('/api/threads', async (request) => {
    const body = z.object({
      folder: z.string().min(1),
      agent: z.enum(['claude', 'codex']),
      model: z.string().optional(),
      effort: z.string().optional(),
      permissionMode: z.string().optional(),
      message: z.string().min(1).max(100_000),
      title: z.string().max(200).optional(),
    }).parse(request.body);
    return deps.threads.start(body);
  });

  registerChatRoutes(app, deps);
  registerBoardRoutes(app, deps);
  registerDotRoutes(app, deps);

  const serveMedia = async (request: FastifyRequest, reply: FastifyReply) => {
    const { id: mediaId } = id.parse(request.params);
    const header = (name: string) => {
      const value = request.headers[name];
      return Array.isArray(value) ? value[0] : value;
    };
    const opened = openMedia(deps.db, mediaId, { range: header('range'), ifRange: header('if-range') });
    if (!opened.ok) {
      return reply.code(opened.status).send({ error: { code: opened.status === 404 ? 'NOT_FOUND' : 'FORBIDDEN', message: opened.error } });
    }
    if (request.method === 'HEAD') {
      // Fastify would replace Content-Length with 0 for an empty body; players read it from HEAD.
      reply.hijack();
      reply.raw.writeHead(opened.plan.status, opened.plan.headers);
      reply.raw.end();
      return reply;
    }
    reply.code(opened.plan.status).headers(opened.plan.headers);
    const stream = opened.open();
    return stream ? reply.send(stream) : reply.send();
  };
  // Fastify also answers HEAD on this GET route; serveMedia sends headers only for it.
  app.get('/api/media/:id', serveMedia);

  app.get('/api/media/:id/peaks', async (request, reply) => {
    const { id: mediaId } = id.parse(request.params);
    if (!deps.peaks) {
      return reply.code(503).send({ error: { code: 'UNAVAILABLE', message: 'waveforms are not available' } });
    }
    const result = await deps.peaks.get(mediaId);
    if (!result.ok) {
      return reply.code(result.status).send({ error: { code: result.status === 404 ? 'NOT_FOUND' : 'UNAVAILABLE', message: result.error } });
    }
    return reply.header('cache-control', 'private, max-age=3600').send(result.value);
  });

  app.post('/mcp', async (request, reply) => {
    const answer = await deps.mcp.handle(request.body);
    if (answer === null) {
      return reply.code(202).send();
    }
    return reply.header('content-type', 'application/json').send(answer);
  });
  // Stateless server: no server-to-client stream and no sessions to end (both allowed by the spec).
  app.get('/mcp', async (_request, reply) => reply.code(405).header('allow', 'POST').send());
  app.delete('/mcp', async (_request, reply) => reply.code(405).header('allow', 'POST').send());

  app.get('/api/events', { websocket: true }, (socket) => {
    const sendChange = (change: HubChange) => {
      if (socket.readyState === socket.OPEN) {
        socket.send(JSON.stringify(change));
      }
    };
    const off = deps.events.onChange(sendChange);
    // Live events only for the chats this browser has open (`{type:'watch', sessionIds}`), never for everything.
    let watched = new Set<string>();
    const offLive = deps.live?.onSessionEvent((sessionId, event) => {
      if (watched.has(sessionId)) {
        sendChange({ type: 'session.event', sessionId, event });
      }
    });
    socket.on('message', (raw: Buffer) => {
      let frame: ClientFrame;
      try {
        frame = JSON.parse(raw.toString()) as ClientFrame;
      } catch {
        return;
      }
      if (frame?.type === 'presence') {
        deps.presence?.mark();
        return;
      }
      if (frame?.type !== 'watch' || !Array.isArray(frame.sessionIds)) {
        return;
      }
      const next = new Set(frame.sessionIds.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length < 200)
        .slice(0, MAX_WATCHED_SESSIONS));
      const added = [...next].filter((id) => !watched.has(id));
      watched = next;
      if (added.length > 0) {
        deps.watchSessions?.(added);
        // What this run already did, so a chat opened mid-run isn't missing its start.
        for (const sessionId of added) {
          for (const event of deps.live?.replay(sessionId) ?? []) {
            sendChange({ type: 'session.event', sessionId, event });
          }
        }
      }
    });
    sendChange({ type: 'hello', openCount: deps.approvals.openCount() });
    socket.on('close', () => {
      off();
      offLive?.();
    });
  });

  // Ping links are /inbox/<id>; the static app reads the item from the query string.
  app.get('/inbox/:id(^[A-Za-z0-9_-]+$)', async (request, reply) => {
    const { id: itemId } = id.parse(request.params);
    return reply.redirect(`/inbox/?item=${encodeURIComponent(itemId)}`, 302);
  });

  await registerUi(app, deps.uiDir ?? null);
  return app;
}



/** Chats (BUILD-PLAN.md section 3, Chats and Handoff). Keyed by CloudCLI session id: a chat becomes a thread lazily. */
function registerChatRoutes(app: FastifyInstance, deps: HttpDeps): void {
  const chats = () => {
    if (!deps.chats || !deps.handoffs) {
      throw Object.assign(new Error('chats are not available here'), { statusCode: 404 });
    }
    return { chats: deps.chats, handoffs: deps.handoffs };
  };
  const session = z.object({ sessionId: z.string().min(1).max(200) });
  const handoffId = z.object({ id: z.string().min(1).max(200) });
  const agent = z.enum(['claude', 'codex']);
  const selection = z.object({ model: z.string().max(200).nullable(), effort: z.string().max(50).nullable(), permissionMode: z.string().min(1).max(50) });
  const attachment = z.object({ path: z.string().min(1).max(2048), name: z.string().max(300), mimeType: z.string().max(200), size: z.number().int().min(0) });

  app.get('/api/chats', async (request) => {
    const { q } = z.object({ q: z.string().max(200).default('') }).parse(request.query);
    return chats().chats.list(q);
  });

  app.get('/api/chats/catalog', async () => chats().chats.catalog());

  const many = z.object({ sessionIds: z.array(z.string().min(1).max(200)).min(1).max(500) });
  app.put('/api/chats/pins', async (request) => {
    const body = z.object({ folder: z.string().min(1).max(2048).nullable(), pinned: z.boolean() }).parse(request.body);
    return chats().chats.pin(body.folder, body.pinned);
  });
  app.put('/api/chats/sort', async (request) => chats().chats.setSort(z.object({ sort: z.enum(['recent', 'az']) }).parse(request.body).sort));
  app.get('/api/chats/hidden', async () => ({ chats: await chats().chats.hidden() }));
  app.post('/api/chats/hide', async (request) => chats().chats.hide(many.parse(request.body).sessionIds));
  app.post('/api/chats/unhide', async (request) => chats().chats.unhide(many.parse(request.body).sessionIds));
  app.post('/api/chats/delete', async (request) => chats().chats.remove(many.parse(request.body).sessionIds));

  // History pictures (chat-images.ts): only ids a history page handed out, never a path.
  app.get('/api/chat-images/:file', async (request, reply) => {
    const { file } = z.object({ file: z.string().regex(/^[0-9a-f]{32}(\.[a-z]{3,4})?$/) }).parse(request.params);
    const image = deps.chatImages?.get(file.slice(0, 32)) ?? null;
    if (!image) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'image not found; reload the chat' } });
    }
    return reply.type(image.type).header('cache-control', 'private, max-age=86400').send(image.bytes);
  });

  app.post('/api/chats', async (request) => {
    const body = z.object({
      folder: z.string().min(1).max(2048).nullable(),
      agent,
      model: z.string().max(200).optional(),
      effort: z.string().max(50).optional(),
      permissionMode: z.string().max(50).optional(),
      message: z.string().trim().min(1).max(100_000),
      attachments: z.array(attachment).max(10).default([]),
    }).parse(request.body);
    const folder = body.folder === null ? null : body.folder.replace(/^~(?=$|\/)/, os.homedir());
    return chats().chats.start({ ...body, folder });
  });

  app.get('/api/chats/:sessionId', async (request) => chats().chats.view(session.parse(request.params).sessionId));

  app.get('/api/chats/:sessionId/messages', async (request) => {
    const { sessionId } = session.parse(request.params);
    const { limit, offset } = z.object({ limit: z.coerce.number().int().min(1).max(200).default(60), offset: z.coerce.number().int().min(0).default(0) })
      .parse(request.query);
    return chats().chats.history(sessionId, limit, offset);
  });

  app.post('/api/chats/:sessionId/messages', async (request) => {
    const { sessionId } = session.parse(request.params);
    const body = z.object({
      content: z.string().max(100_000),
      attachments: z.array(attachment).max(10).default([]),
      force: z.boolean().default(false),
      selection: selection.optional(),
      // While the agent works: into its turn (Claude) or queued for the run's end, instead of "busy".
      queue: z.boolean().default(false),
    }).refine((value) => value.content.trim().length > 0 || value.attachments.length > 0, 'write a message or attach a file').parse(request.body);
    return chats().chats.send(sessionId, body);
  });

  app.post('/api/chats/:sessionId/stop', async (request) => chats().chats.stop(session.parse(request.params).sessionId));

  app.put('/api/chats/:sessionId/selection', async (request) => {
    const { sessionId } = session.parse(request.params);
    return chats().chats.setSelection(sessionId, selection.parse(request.body));
  });

  app.post('/api/chats/:sessionId/clear-context', async (request) => chats().chats.clearContext(session.parse(request.params).sessionId));

  app.post('/api/chats/:sessionId/scheduled', async (request) => {
    const { sessionId } = session.parse(request.params);
    const body = z.object({ content: z.string().trim().min(1).max(100_000), at: z.iso.datetime({ offset: true }) }).parse(request.body);
    return chats().chats.schedule(sessionId, body);
  });

  app.delete('/api/chats/scheduled/:id', async (request) => chats().chats.cancelScheduled(handoffId.parse(request.params).id));
  app.delete('/api/chats/queued/:id', async (request) => chats().chats.cancelQueued(handoffId.parse(request.params).id));
  app.post('/api/chats/:sessionId/queue/send', async (request) => chats().chats.flushQueue(session.parse(request.params).sessionId));

  app.post('/api/chats/:sessionId/handoffs', async (request) => {
    const { sessionId } = session.parse(request.params);
    const body = z.object({ toAgent: agent }).and(selection).parse(request.body);
    return chats().handoffs.start(sessionId, body);
  });

  app.put('/api/handoffs/:id', async (request) => {
    const { id } = handoffId.parse(request.params);
    const { summary } = z.object({ summary: z.string().trim().min(1).max(50_000) }).parse(request.body);
    return chats().handoffs.edit(id, summary);
  });

  app.post('/api/handoffs/:id/send', async (request) => chats().handoffs.send(handoffId.parse(request.params).id));

  app.post('/api/handoffs/:id/discard', async (request) => chats().handoffs.discard(handoffId.parse(request.params).id));

  // A file for the composer, sent as the raw body (no multipart parser needed); CloudCLI stores it.
  app.register(async (scope) => {
    scope.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: MAX_ATTACHMENT_BYTES },
      (_request, body, done) => done(null, body));
    scope.post('/api/attachments', async (request) => {
      const name = decodeURIComponent(String(request.headers['x-file-name'] ?? 'file'));
      const mimeType = String(request.headers['x-file-type'] ?? 'application/octet-stream').slice(0, 200);
      const bytes = request.body as Buffer;
      if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
        throw Object.assign(new Error('send the file as the request body (application/octet-stream)'), { statusCode: 400 });
      }
      return chats().chats.upload(name, mimeType, bytes);
    });
  });
}

/** Board (BUILD-PLAN.md section 3, Board). Moving a card to Ready hands it to the dispatcher, which watches board changes. */
function registerBoardRoutes(app: FastifyInstance, deps: HttpDeps): void {
  const boards = () => {
    if (!deps.boards || !deps.orchestrator) {
      throw Object.assign(new Error('boards are not available here'), { statusCode: 404 });
    }
    return { boards: deps.boards, orchestrator: deps.orchestrator };
  };
  const id = z.object({ id: z.string().min(1).max(200) });
  const column = z.enum(['draft', 'ready', 'picked_up', 'needs_you', 'done']);
  const stages = z.array(z.enum(['spec', 'build', 'review', 'research'])).min(1).max(6);
  const role = z.object({
    role: z.enum(['orchestrator', 'spec', 'build', 'review', 'research']),
    agent: z.enum(['claude', 'codex']),
    model: z.string().max(200).nullable(),
    effort: z.string().max(50).nullable(),
    permissionMode: z.string().min(1).max(50),
    allowedTools: z.array(z.string().max(100)).max(30),
  });

  app.get('/api/boards', async () => boards().boards.list());

  app.post('/api/boards', async (request) => {
    const body = z.object({ name: z.string().trim().min(1).max(100), folder: z.string().min(1).max(2048), cardPrefix: z.string().max(6).optional() }).parse(request.body);
    return boards().boards.create({ ...body, folder: body.folder.replace(/^~(?=$|\/)/, os.homedir()) });
  });

  app.get('/api/boards/:id', async (request) => {
    const { id: boardId } = id.parse(request.params);
    return { board: boards().boards.detail(boardId), cards: boards().boards.cards(boardId) };
  });

  app.patch('/api/boards/:id', async (request) => {
    const { id: boardId } = id.parse(request.params);
    const body = z.object({
      name: z.string().trim().min(1).max(100).optional(),
      instructions: z.string().max(20_000).optional(),
      contextPaths: z.array(z.string().max(1024)).max(30).optional(),
      approvableScripts: z.array(z.string().max(1024)).max(20).optional(),
      maxWorkers: z.number().int().min(1).max(8).optional(),
      autoBuildAfterSpec: z.boolean().optional(),
      rememberDecisions: z.boolean().optional(),
      onPlanLimit: z.enum(['pause', 'other_agent']).optional(),
      roles: z.array(role).max(5).optional(),
    }).strict().parse(request.body);
    return boards().boards.update(boardId, body);
  });

  app.delete('/api/boards/:id', async (request) => {
    boards().boards.archive(id.parse(request.params).id);
    return { ok: true };
  });

  app.delete('/api/boards/:id/decisions/:decisionId', async (request) => {
    const { id: boardId, decisionId } = z.object({ id: z.string(), decisionId: z.coerce.number().int() }).parse(request.params);
    boards().boards.forget(boardId, decisionId);
    return { ok: true };
  });

  app.post('/api/boards/:id/cards', async (request) => {
    const { id: boardId } = id.parse(request.params);
    const body = z.object({
      title: z.string().trim().min(1).max(200),
      body: z.string().max(20_000).default(''),
      pipeline: stages.default(['build']),
      deps: z.array(z.string().max(200)).max(20).default([]),
      column: z.enum(['draft', 'ready']).default('draft'),
    }).parse(request.body);
    return boards().boards.createCard(boardId, body, 'user');
  });

  app.patch('/api/cards/:id', async (request) => {
    const { id: cardId } = id.parse(request.params);
    const body = z.object({
      title: z.string().trim().min(1).max(200).optional(),
      body: z.string().max(20_000).optional(),
      pipeline: stages.optional(),
      deps: z.array(z.string().max(200)).max(20).optional(),
      column: column.optional(),
      position: z.number().finite().optional(),
    }).strict().parse(request.body);
    return boards().boards.updateCard(cardId, body, 'user');
  });

  app.delete('/api/cards/:id', async (request) => {
    boards().boards.deleteCard(id.parse(request.params).id);
    return { ok: true };
  });

  app.get('/api/cards/:id/events', async (request) => boards().boards.events(id.parse(request.params).id));

  app.post('/api/boards/:id/orchestrator', async (request) => {
    const { id: boardId } = id.parse(request.params);
    const body = z.object({
      content: z.string().trim().min(1).max(100_000),
      attachments: z.array(z.object({ path: z.string().min(1).max(2048), name: z.string().max(300), mimeType: z.string().max(200), size: z.number().int().min(0) })).max(10).default([]),
      force: z.boolean().default(false),
    }).parse(request.body);
    return boards().orchestrator.send(boardId, body);
  });
}

/** Dot, reminders, Usage and Accounts (BUILD-PLAN.md section 3, Dot, Usage, Settings). */
function registerDotRoutes(app: FastifyInstance, deps: HttpDeps): void {
  const dot = () => {
    if (!deps.dot) {
      throw Object.assign(new Error('Dot is not available here'), { statusCode: 404 });
    }
    return deps.dot;
  };
  const attachment = z.object({ path: z.string().min(1).max(2048), name: z.string().max(300), mimeType: z.string().max(200), size: z.number().int().min(0) });

  app.get('/api/dot', async () => dot().view());

  app.post('/api/dot/messages', async (request) => {
    const body = z.object({ content: z.string().trim().min(1).max(100_000), attachments: z.array(attachment).max(10).default([]), force: z.boolean().default(false) })
      .parse(request.body);
    return dot().send(body);
  });

  /** Runs the morning check now (it also runs by itself at its time). */
  app.post('/api/dot/morning-check', async () => {
    if (!dot().sessionId()) {
      throw Object.assign(new Error('Talk to Dot once first; the morning check continues that chat.'), { statusCode: 409 });
    }
    return dot().morningCheck();
  });

  app.get('/api/schedules', async () => dot().reminders());

  app.post('/api/schedules', async (request) => {
    const body = z.object({ text: z.string().trim().min(1).max(300), at: z.iso.datetime({ offset: true }), repeat: z.enum(['daily', 'weekdays', 'weekly', 'monthly']).nullable().default(null) })
      .parse(request.body);
    return dot().addReminder(body, 'user');
  });

  app.delete('/api/schedules/:id', async (request) => {
    dot().cancelReminder(z.object({ id: z.string().min(1).max(200) }).parse(request.params).id);
    return { ok: true };
  });

  app.get('/api/usage', async (request) => {
    if (!deps.usage) {
      throw Object.assign(new Error('usage is not available here'), { statusCode: 404 });
    }
    const { period, refresh } = z.object({ period: z.enum(['week', 'month']).default('week'), refresh: z.enum(['1', '0']).default('0') }).parse(request.query);
    return deps.usage.usage(period, refresh === '1');
  });

  app.get('/api/accounts', async () => {
    if (!deps.accounts) {
      throw Object.assign(new Error('accounts are not available here'), { statusCode: 404 });
    }
    return deps.accounts();
  });
}

/**
 * Serves the static hub-ui build (BUILD-PLAN.md section 1, "Hosting the UI"):
 * hashed assets cached for a year, pages always revalidated, and unknown
 * non-API paths get the app's 404 page. API paths keep JSON errors.
 */
async function registerUi(app: FastifyInstance, uiDir: string | null): Promise<void> {
  const built = uiDir !== null && fs.existsSync(path.join(uiDir, 'index.html'));
  if (built) {
    await app.register(fastifyStatic, {
      root: uiDir,
      index: ['index.html'],
      redirect: true,
      wildcard: true,
      dotfiles: 'deny',
      setHeaders: (reply, filePath) => {
        reply.header('cache-control', filePath.includes(`${path.sep}_next${path.sep}static${path.sep}`)
          ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    });
  } else {
    app.get('/', async (_request, reply) => reply.type('text/html; charset=utf-8').send(
      '<!doctype html><meta charset="utf-8"><title>Agent Hub</title><p>hub-helper is running, but the UI isn\'t built yet. '
      + 'Run <code>npm run build</code> in <code>apps/hub-ui</code>, then restart hub-helper.</p>'));
  }
  app.setNotFoundHandler(async (request, reply) => {
    const pathname = request.url.split('?')[0] ?? '';
    if (!built || pathname.startsWith('/api/') || pathname === '/mcp') {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'not found' } });
    }
    return reply.code(404).sendFile('404.html');
  });
}
