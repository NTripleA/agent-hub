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

import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { z } from 'zod';

import { NotApprovableError } from './approvals/approvable.js';
import { ConflictError, NotFoundError, type ApprovalService, type Via } from './approvals/service.js';
import type { HubConfig } from './config.js';
import { getSetting, setSetting, type Db } from './db.js';
import type { HubEvents } from './events.js';
import type { Logger } from './log.js';
import type { McpEndpoint } from './mcp.js';
import { openMedia } from './media.js';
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
};

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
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
    const login = request.headers['tailscale-user-login'];
    if (login !== undefined && (!deps.config.ownerTailscaleLogin || login !== deps.config.ownerTailscaleLogin)) {
      return deny(403, 'this Tailscale user is not the owner');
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

  const id = z.object({ id: z.string().min(1) });

  app.get('/api/health', async () => deps.health());

  app.get('/api/settings', async () => ({
    approvalTimeoutMinutes: getSetting(deps.db, APPROVAL_TIMEOUT_KEY, DEFAULT_APPROVAL_TIMEOUT_MINUTES),
    approvalTimeoutMinutesMax: deps.maxApprovalTimeoutMinutes,
  }));

  app.patch('/api/settings', async (request) => {
    const body = z.object({
      approvalTimeoutMinutes: z.number().int().min(1).max(deps.maxApprovalTimeoutMinutes,
        `must be at most ${deps.maxApprovalTimeoutMinutes} (CloudCLI's own timeout minus 30 minutes)`).optional(),
    }).parse(request.body);
    if (body.approvalTimeoutMinutes !== undefined) {
      setSetting(deps.db, APPROVAL_TIMEOUT_KEY, body.approvalTimeoutMinutes);
    }
    return { approvalTimeoutMinutes: getSetting(deps.db, APPROVAL_TIMEOUT_KEY, DEFAULT_APPROVAL_TIMEOUT_MINUTES) };
  });

  app.get('/api/inbox', async (request) => {
    const { status } = z.object({ status: z.enum(['open', 'snoozed', 'resolved', 'all']).default('open') }).parse(request.query);
    const rows = deps.db.prepare(`SELECT i.*, a.status AS approval_status, a.summary AS approval_summary, a.tool_name, a.agent, a.timeout_at
        FROM inbox_items i LEFT JOIN approvals a ON a.id = i.approval_id
        ${status === 'all' ? '' : 'WHERE i.status = ?'} ORDER BY i.created_at DESC LIMIT 200`).all(...(status === 'all' ? [] : [status]));
    return { items: rows, openCount: deps.approvals.openCount() };
  });

  app.get('/api/inbox/:id', async (request) => {
    const { id: itemId } = id.parse(request.params);
    const item = deps.db.prepare('SELECT * FROM inbox_items WHERE id = ?').get(itemId) as { approval_id: string | null } | undefined;
    if (!item) {
      throw new NotFoundError('inbox item not found');
    }
    const approval = item.approval_id ? deps.approvals.get(item.approval_id) : null;
    const media = deps.db.prepare('SELECT id, ordinal, mime, bytes, duration_ms, width, height FROM inbox_media WHERE item_id = ? ORDER BY ordinal').all(itemId);
    return { item, approval, media };
  });

  app.post('/api/inbox/:id/approve', async (request) => {
    const { id: itemId } = id.parse(request.params);
    const { feedback } = z.object({ feedback: z.string().max(4000).optional() }).parse(request.body ?? {});
    await deps.approvals.approve(itemId, feedback?.trim() || null, via(request));
    return { ok: true };
  });

  app.post('/api/inbox/:id/send-back', async (request) => {
    const { id: itemId } = id.parse(request.params);
    const { feedback } = z.object({ feedback: z.string().trim().min(1).max(4000) }).parse(request.body);
    await deps.approvals.sendBack(itemId, feedback, via(request));
    return { ok: true };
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
    socket.send(JSON.stringify({ type: 'hello', openCount: deps.approvals.openCount() }));
    socket.on('close', off);
  });

  return app;
}
