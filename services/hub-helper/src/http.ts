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
import path from 'node:path';

import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { z } from 'zod';

import { NotApprovableError } from './approvals/approvable.js';
import { ConflictError, NotFoundError, type ApprovalService, type Via } from './approvals/service.js';
import type { HubConfig } from './config.js';
import type { HubChange, KeepAwakeState, SettingsResponse } from './contract.js';
import { getSetting, setSetting, type Db } from './db.js';
import type { HubEvents } from './events.js';
import { CATEGORIES, inboxDetail, listInbox } from './inbox.js';
import type { Logger } from './log.js';
import type { McpEndpoint } from './mcp.js';
import { KEEP_AWAKE_KEY as KEEP_AWAKE_SETTING } from './keep-awake.js';
import { openMedia } from './media.js';
import type { PeaksService } from './peaks.js';
import type { ThreadService } from './threads.js';

export type HealthSource = () => Record<string, unknown>;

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
};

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

/** Who sent the request, for `decided_via`: the phone arrives through tailscale serve. */
function via(request: FastifyRequest): Via {
  return request.headers['tailscale-user-login'] ? 'phone' : 'desktop';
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
      return send(status, 'BAD_REQUEST', (error as Error).message);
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
    telegram: { configured: deps.telegram?.configured ?? false },
  });

  app.get('/api/settings', async () => settings());

  app.patch('/api/settings', async (request) => {
    const body = z.object({
      approvalTimeoutMinutes: z.number().int().min(1).max(deps.maxApprovalTimeoutMinutes,
        `must be at most ${deps.maxApprovalTimeoutMinutes} (CloudCLI's own timeout minus 30 minutes)`).optional(),
      keepAwake: z.boolean().optional(),
    }).strict().parse(request.body);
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
    const { feedback } = z.object({ feedback: z.string().max(4000).optional() }).parse(request.body ?? {});
    const { queued } = await deps.approvals.approve(itemId, feedback?.trim() || null, via(request));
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
    const { allow, message } = z.object({ allow: z.boolean(), message: z.string().max(2000).optional() }).parse(request.body);
    return deps.approvals.answerLive(approvalId, allow, message ?? null, via(request));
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
    const off = deps.events.onChange((change) => {
      if (socket.readyState === socket.OPEN) {
        socket.send(JSON.stringify(change));
      }
    });
    const hello: HubChange = { type: 'hello', openCount: deps.approvals.openCount() };
    socket.send(JSON.stringify(hello));
    socket.on('close', off);
  });

  // Ping links are /inbox/<id>; the static app reads the item from the query string.
  app.get('/inbox/:id(^[A-Za-z0-9_-]+$)', async (request, reply) => {
    const { id: itemId } = id.parse(request.params);
    return reply.redirect(`/inbox/?item=${encodeURIComponent(itemId)}`, 302);
  });

  await registerUi(app, deps.uiDir ?? null);
  return app;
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
