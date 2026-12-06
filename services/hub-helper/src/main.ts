/**
 * hub-helper entry point. Startup order matters: nothing listens until the
 * CloudCLI self-test passed (BUILD-PLAN.md D3) and the approval timeouts are
 * known to be safe (section 4).
 */
import path from 'node:path';

import { ApprovalService } from './approvals/service.js';
import { BoardService } from './boards.js';
import { ChatImages } from './chat-images.js';
import { ChatService } from './chats.js';
import { CloudCliTokens, loadCloudCliIdentity, StartupError } from './cloudcli/credentials.js';
import { CloudCliRest } from './cloudcli/rest.js';
import { CloudCliSocket } from './cloudcli/socket.js';
import { loadConfig } from './config.js';
import { getSetting, openDb, setSetting } from './db.js';
import { HubEvents } from './events.js';
import { Dispatcher } from './dispatcher.js';
import { DotService } from './dot.js';
import { HandoffService } from './handoffs.js';
import { APPROVAL_TIMEOUT_KEY, createHttpServer, DEFAULT_APPROVAL_TIMEOUT_MINUTES } from './http.js';
import { KEEP_AWAKE_KEY, KeepAwake, keepAwakeDefault } from './keep-awake.js';
import { LiveSessions } from './live.js';
import { createLogger } from './log.js';
import { findFfmpeg, PeaksService } from './peaks.js';
import { cloudCliConfigStale, maxApprovalTimeoutMinutes, selfTest } from './startup.js';
import { McpEndpoint } from './mcp.js';
import { OrchestratorService } from './orchestrator.js';
import { DEFAULT_TELEGRAM_DELAY_MINUTES, TELEGRAM_DELAY_KEY, TelegramNotifier } from './telegram.js';
import { PowerService } from './power.js';
import { ThreadService } from './threads.js';
import { cloudcliTranscripts, UsageService } from './usage.js';

async function main(): Promise<void> {
  const log = createLogger();
  const config = loadConfig();
  const identity = loadCloudCliIdentity(config.cloudcliEnvPath);
  const maxTimeout = maxApprovalTimeoutMinutes(identity);
  if (!identity.hubMcpToken) {
    throw new StartupError('mcp-token', `HUB_MCP_TOKEN (32+ characters, e.g. \`openssl rand -hex 32\`) is missing from ${identity.envPath}. `
      + 'Agents read it from CloudCLI\'s environment, so it lives there; add it and restart CloudCLI.');
  }
  const mcpToken = identity.hubMcpToken;
  const tokens = new CloudCliTokens(identity);
  const rest = new CloudCliRest(config.cloudcliUrl, tokens);
  await selfTest(rest, identity, config);
  log.info('cloudcli self-test passed', { signingKeySource: identity.secretSource, cloudcliApprovalTimeoutMinutes: identity.approvalTimeoutMs! / 60_000 });

  const db = openDb(config.dbPath);
  const configured = getSetting(db, APPROVAL_TIMEOUT_KEY, DEFAULT_APPROVAL_TIMEOUT_MINUTES);
  if (configured > maxTimeout) {
    log.warn('approval timeout lowered to stay under CloudCLI\'s', { from: configured, to: maxTimeout });
    setSetting(db, APPROVAL_TIMEOUT_KEY, maxTimeout);
  }

  const events = new HubEvents();
  const notifier = new TelegramNotifier(db, config.telegram, config.publicUrl, log);
  const socket = new CloudCliSocket(config.cloudcliUrl, tokens, rest, log);
  const mcpUrl = `http://${config.host === '::1' ? '[::1]' : config.host}:${config.port}/mcp`;
  const threads = new ThreadService(db, rest, socket, mcpUrl, log);
  const boards = new BoardService({ db, events, channel: socket });
  const swept = boards.sweepArchived();
  if (swept > 0) {
    log.info('closed inbox items of archived boards', { count: swept });
  }
  let dispatcher: Dispatcher | null = null;
  // You're "at the hub" while a focused hub page sends its heartbeat; approval pings wait until you leave.
  let lastActiveAt = 0;
  const presence = { mark: () => { lastActiveAt = Date.now(); } };
  const approvals = new ApprovalService({
    db, channel: socket, rest, notifier, events, log,
    pingDelayMinutes: () => getSetting(db, TELEGRAM_DELAY_KEY, DEFAULT_TELEGRAM_DELAY_MINUTES),
    lastActiveAt: () => lastActiveAt,
    onStageApproved: ({ cardId, purpose }) => dispatcher?.onStageApproved(cardId, purpose),
    beforeAction: ({ cardId, cloudcliSessionId }) => dispatcher?.beforeApprovedAction(cardId, cloudcliSessionId),
    timeoutMinutes: () => getSetting(db, APPROVAL_TIMEOUT_KEY, DEFAULT_APPROVAL_TIMEOUT_MINUTES),
    folderFor: (threadSessionId) => threads.folderFor(threadSessionId),
    uploadScriptsFor: (cardId) => {
      if (!cardId) {
        return [];
      }
      const row = db.prepare('SELECT b.approvable_scripts_json AS scripts FROM cards c JOIN boards b ON b.id = c.board_id WHERE c.id = ?').get(cardId) as
        { scripts: string } | undefined;
      return row ? (JSON.parse(row.scripts) as string[]) : [];
    },
  });
  const mcpDeps = { db, approvals, threads, notifier, events, boards, dot: undefined as DotService | undefined };
  const mcp = new McpEndpoint(mcpDeps);
  const live = new LiveSessions(socket);
  let orchestrator: OrchestratorService | null = null;
  let dot: DotService | null = null;
  const chatImages = new ChatImages();
  const chats = new ChatService({
    db, rest, channel: socket, threads, live, events, log, looseRoot: path.join(config.dataDir, 'loose'), images: chatImages,
    prefixFor: (threadId) => orchestrator?.prefixFor(threadId) ?? dot?.prefixFor(threadId) ?? null,
  });
  orchestrator = new OrchestratorService(boards, threads, chats);
  dot = new DotService({ db, threads, chats, boards, notifier, events, log, dataDir: config.dataDir });
  const usage = new UsageService({ db, log, transcripts: cloudcliTranscripts(identity.dbPath) });
  mcpDeps.dot = dot;
  dispatcher = new Dispatcher({ db, boards, threads, channel: socket, live, rest, events, notifier, log });
  const handoffs = new HandoffService({
    db, threads, channel: socket, live, events, log,
    lastTextFromHistory: async (sessionId) => {
      const page = await rest.messages(sessionId, 20, 0);
      return page.messages.filter((message) => message.kind === 'text' && message.role === 'assistant' && message.content?.trim()).at(-1)?.content ?? null;
    },
    guardIdle: (sessionId, force) => chats.guardIdle(sessionId, force),
    activeRow: (sessionId) => chats.activeRow(sessionId),
  });
  handoffs.recover();

  const ffmpeg = findFfmpeg();
  if (!ffmpeg) {
    log.warn('ffmpeg not found: audio plays, but without a waveform');
  }
  const peaks = new PeaksService(db, path.join(config.dataDir, 'peaks'), ffmpeg, log);
  const keepAwake = new KeepAwake(log);
  const power = new PowerService(() => keepAwake.state().active);
  keepAwake.set(getSetting(db, KEEP_AWAKE_KEY, keepAwakeDefault()));
  const telegram = {
    configured: notifier.configured,
    test: async () => {
      const dedupeKey = `test:${Date.now()}`;
      await notifier.notify({ dedupeKey, targetKind: 'inbox_item', targetId: 'test', title: 'Test ping', need: 'Telegram is set up. No action needed.', force: true });
      const row = db.prepare('SELECT status, error FROM notifications WHERE dedupe_key = ?').get(dedupeKey) as { status: string; error: string | null } | undefined;
      return { sent: row?.status === 'sent', error: row?.status === 'sent' ? null : row?.error ?? 'not sent' };
    },
  };

  const app = await createHttpServer({
    config: { ...config, mcpToken }, db, approvals, threads, mcp, events, log, maxApprovalTimeoutMinutes: maxTimeout,
    peaks, keepAwake, telegram, uiDir: config.uiDir, chats, chatImages, presence, handoffs, live, watchSessions: (sessionIds) => socket.subscribe(sessionIds),
    boards, orchestrator, dot, usage,
    accounts: async () => {
      const catalog = await chats.catalog();
      const versions = await Promise.all((['claude', 'codex'] as const).map((agent) => rest.authStatus(agent).catch(() => null)));
      return {
        agents: catalog.agents.map((entry, index) => ({
          agent: entry.agent, label: entry.label, installed: versions[index]?.installed ?? false,
          version: (versions[index] as { installedVersion?: string } | null)?.installedVersion ?? null,
          billedTo: entry.billedTo.label, detail: entry.billedTo.detail, known: entry.billedTo.known,
        })),
      };
    },
    health: async () => ({
      ok: true,
      power: await power.state(),
      cloudcli: {
        url: config.cloudcliUrl,
        socketConnected: socket.connected,
        approvalTimeoutMinutes: identity.approvalTimeoutMs! / 60_000,
        configStale: cloudCliConfigStale(identity),
      },
      approvalTimeoutMinutes: getSetting(db, APPROVAL_TIMEOUT_KEY, DEFAULT_APPROVAL_TIMEOUT_MINUTES),
      telegramConfigured: notifier.configured,
      openInbox: approvals.openCount(),
      keepAwake: keepAwake.state(),
    }),
  });
  await app.listen({ host: config.host, port: config.port });
  socket.start();
  approvals.start();
  dispatcher.start();
  dot.start();
  log.info('hub-helper listening', { url: `http://${config.host}:${config.port}`, approvalTimeoutMinutes: getSetting(db, APPROVAL_TIMEOUT_KEY, DEFAULT_APPROVAL_TIMEOUT_MINUTES) });

  const shutdown = async (signal: string) => {
    log.info('shutting down', { signal });
    dispatcher?.stop();
    dot?.stop();
    approvals.stop();
    keepAwake.stop();
    socket.stop();
    await app.close();
    db.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((error: unknown) => {
  const message = error instanceof StartupError || (error instanceof Error && error.message.startsWith('hub-helper configuration'))
    ? error.message
    : `unexpected error: ${error instanceof Error ? error.stack ?? error.message : String(error)}`;
  process.stderr.write(`hub-helper cannot start: ${message}\n`);
  process.exit(1);
});
