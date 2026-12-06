/**
 * Hub sessions: CloudCLI sessions hub-helper started, which therefore get a
 * `hub_ref`, the hub tools, and the 15-minute approval interrupt.
 * M1 has only what the approval flow needs: start a thread and look up its folder.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { ConflictError } from './approvals/service.js';
import type { CloudCliRest } from './cloudcli/rest.js';
import type { SessionChannel } from './cloudcli/socket.js';
import { iso, newId, type Clock, type Db } from './db.js';
import type { Logger } from './log.js';
import { cloudcliMode, storedRules } from './rules.js';
import { allowedToolsOf, hubSendOptions } from './session-options.js';

export type Agent = 'claude' | 'codex';

export type StartThreadInput = {
  folder: string;
  agent: Agent;
  model?: string | undefined;
  effort?: string | undefined;
  permissionMode?: string | undefined;
  message: string;
  title?: string | undefined;
  kind?: 'chat' | 'worker' | 'orchestrator' | 'dot';
  cardId?: string | null;
  /** Board role this session plays, and its "Board rules" allowlist (Claude only). */
  role?: string | null;
  allowedTools?: string[];
  /** Replaces the default first message (preamble + message), for workers whose preamble the dispatcher builds. */
  rawMessage?: boolean;
};

export type StartedThread = { threadId: string; threadSessionId: string; cloudcliSessionId: string; hubRef: string };

export type ThreadSessionRow = {
  id: string;
  thread_id: string;
  ordinal: number;
  cloudcli_session_id: string;
  agent: Agent;
  model: string | null;
  effort: string | null;
  permission_mode: string | null;
  started_from_handoff_id: string | null;
  role: string | null;
  allowed_tools_json: string;
  hub_ref: string;
  preamble_sent: number;
  hub_tools: number;
  created_at: string;
  last_active_at: string | null;
};

export type ThreadRow = { id: string; kind: string; title: string; folder: string; card_id: string | null; active_session_id: string | null; created_at: string; updated_at: string };

/** Modes that skip the permission callback, so nothing could be gated (BUILD-PLAN.md section 1). Hub sessions never use them. */
/**
 * Modes that skip the permission callback, so nothing could be gated. Never used by hub sessions. Claude's own `auto`
 * isn't here: you can pick it for a chat, knowing the hub can't stop anything in it (chats.ts says so in the picker);
 * boards never offer it (boards.ts roleModes).
 */
export const UNGATED_MODES = ['bypassPermissions'];

export function defaultMode(agent: Agent): string {
  return agent === 'codex' ? 'acceptEdits' : 'default';
}

export function realFolder(folder: string): string {
  let real: string;
  try {
    real = fs.realpathSync(folder);
  } catch {
    throw new ConflictError(`folder not found: ${folder}`);
  }
  if (!fs.statSync(real).isDirectory()) {
    throw new ConflictError(`not a folder: ${real}`);
  }
  return real;
}

/** The `.mcp.json` entry for the hub tools (BUILD-PLAN.md section 12, D1). The token comes from the agent's environment. */
export function hubMcpEntry(mcpUrl: string) {
  return { type: 'http', url: mcpUrl, headers: { Authorization: 'Bearer ${HUB_MCP_TOKEN}' } };
}

/**
 * Makes the hub tools available to Claude sessions in `folder` without
 * touching global config: writes `.mcp.json` with only the `agent-hub` entry,
 * and keeps it out of git through `.git/info/exclude`. An existing
 * `.mcp.json` is never modified: unless it already has the same entry, the
 * folder is refused.
 */
export function ensureClaudeMcpConfig(folder: string, mcpUrl: string): 'written' | 'present' {
  const file = path.join(folder, '.mcp.json');
  const wanted = hubMcpEntry(mcpUrl);
  if (fs.existsSync(file)) {
    let existing: { mcpServers?: Record<string, unknown> } | null = null;
    try {
      existing = JSON.parse(fs.readFileSync(file, 'utf8')) as { mcpServers?: Record<string, unknown> };
    } catch {
      existing = null;
    }
    if (existing?.mcpServers && JSON.stringify(existing.mcpServers['agent-hub']) === JSON.stringify(wanted)
      && Object.keys(existing.mcpServers).length === 1) {
      return 'present';
    }
    throw new ConflictError(`${file} already exists and isn't the hub's; hub-helper won't edit it. Start this session in another folder or remove that file.`);
  }
  fs.writeFileSync(file, `${JSON.stringify({ mcpServers: { 'agent-hub': wanted } }, null, 2)}\n`, { flag: 'wx' });
  const exclude = path.join(folder, '.git', 'info', 'exclude');
  if (fs.existsSync(path.dirname(exclude))) {
    const current = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
    if (!current.split('\n').includes('/.mcp.json')) {
      fs.appendFileSync(exclude, `${current.endsWith('\n') || current === '' ? '' : '\n'}# Agent Hub tools (not committed)\n/.mcp.json\n`);
    }
  }
  return 'written';
}

/**
 * For chats: like ensureClaudeMcpConfig, but a folder with its own `.mcp.json`
 * is fine. The chat runs without the hub tools instead of being refused
 * (live prompts still reach the Inbox; only request_review and friends are missing).
 */
export function claudeMcpConfigForChat(folder: string, mcpUrl: string): 'written' | 'present' | 'foreign' {
  try {
    return ensureClaudeMcpConfig(folder, mcpUrl);
  } catch (error) {
    if (error instanceof ConflictError) {
      return 'foreign';
    }
    throw error;
  }
}

/** The first lines every hub session reads: its hub_ref and the gate rules. */
export function sessionPreamble(agent: Agent, hubRef: string): string {
  const common = [
    'You are running in an Agent Hub session.',
    `Your hub_ref is ${hubRef}. Pass it to every agent-hub tool call.`,
  ];
  const codex = [
    'Before you push, open a pull request, upload anything, or do anything outside this folder: call the agent-hub request_approval tool',
    'with the exact command and a one-line reason, then end your turn. Do not try the action yourself. You will get the result as your next message.',
    'Only `git push`, `gh pr create` and this board\'s registered upload scripts can be approved this way.',
    'Your sandbox has no network: to add or install dependencies, call request_install with exact versions (or from_lockfile) and end your turn.',
    'For anything else, ask with ask_user.',
  ];
  const claude = ['Gated actions (push, pull requests, uploads) will ask for permission; wait for the answer.'];
  return [...common, ...(agent === 'codex' ? codex : claude)].join('\n');
}

export class ThreadService {
  constructor(
    private readonly db: Db,
    private readonly rest: Pick<CloudCliRest, 'createSession'> & Partial<Pick<CloudCliRest, 'session' | 'activeModel'>>,
    private readonly channel: SessionChannel,
    private readonly mcpUrl: string,
    private readonly log: Logger,
    private readonly clock: Clock = Date.now,
  ) {}

  async start(input: StartThreadInput, extraOptions: Record<string, unknown> = {}): Promise<StartedThread> {
    const folder = realFolder(input.folder);
    const kind = input.kind ?? 'chat';
    let hubTools = true;
    if (input.agent === 'claude' && kind === 'chat') {
      hubTools = claudeMcpConfigForChat(folder, this.mcpUrl) !== 'foreign';
    } else if (input.agent === 'claude') {
      // Workers need the hub tools to report back, so they still refuse a folder with its own .mcp.json.
      ensureClaudeMcpConfig(folder, this.mcpUrl);
    }
    const permissionMode = input.permissionMode ?? defaultMode(input.agent);
    if (UNGATED_MODES.includes(permissionMode)) {
      throw new ConflictError(`${permissionMode} skips permission prompts, so nothing could be gated; hub sessions don't use it`);
    }
    const title = input.title ?? input.message.split('\n')[0]?.slice(0, 80) ?? 'Hub session';
    const { sessionId } = await this.rest.createSession({
      provider: input.agent, projectPath: folder, initialMessage: title,
      ...(input.model ? { model: input.model } : {}), ...(input.effort ? { effort: input.effort } : {}), permissionMode: cloudcliMode(permissionMode),
    });

    const now = iso(this.clock());
    const threadId = newId(this.clock());
    const threadSessionId = newId(this.clock());
    const hubRef = `hub_${randomBytes(12).toString('hex')}`;
    this.db.transaction(() => {
      this.db.prepare(`INSERT INTO threads (id, kind, title, folder, card_id, active_session_id, created_at, updated_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(threadId, kind, title, folder, input.cardId ?? null, threadSessionId, now, now);
      this.db.prepare(`INSERT INTO thread_sessions (id, thread_id, ordinal, cloudcli_session_id, agent, role, model, effort, permission_mode,
                         allowed_tools_json, hub_ref, hub_tools, created_at, last_active_at)
                       VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(threadSessionId, threadId, sessionId, input.agent, input.role ?? null, input.model ?? null, input.effort ?? null, permissionMode,
          JSON.stringify(input.allowedTools ?? []), hubRef, hubTools ? 1 : 0, now, now);
    })();

    const first = input.rawMessage ? input.message.replaceAll('{{HUB_PREAMBLE}}', sessionPreamble(input.agent, hubRef))
      : `${sessionPreamble(input.agent, hubRef)}\n\n${input.message}`;
    await this.channel.sendMessage(sessionId, first, {
      ...(input.model ? { model: input.model } : {}), ...(input.effort ? { effort: input.effort } : {}),
      ...hubSendOptions(input.agent, permissionMode, input.allowedTools ?? [], folder),
      ...extraOptions,
    });
    this.log.info('hub session started', { threadId, agent: input.agent });
    return { threadId, threadSessionId, cloudcliSessionId: sessionId, hubRef };
  }

  /**
   * Wraps a CloudCLI session the hub didn't start in a chat thread (BUILD-PLAN.md section 2: a session found in Chats
   * becomes a thread lazily, on first send, handoff or schedule). Its next hub message carries the preamble.
   */
  async adopt(cloudcliSessionId: string): Promise<ThreadSessionRow> {
    const existing = this.sessionRow(cloudcliSessionId);
    if (existing) {
      return existing;
    }
    if (!this.rest.session) {
      throw new ConflictError('adopting sessions is not available here');
    }
    const details = await this.rest.session(cloudcliSessionId);
    if (details.provider !== 'claude' && details.provider !== 'codex') {
      throw new ConflictError(`the hub works with Claude Code and Codex sessions, not ${details.provider}`);
    }
    const agent = details.provider;
    const folderPath = details.project?.fullPath ?? details.project?.path;
    if (!folderPath) {
      throw new ConflictError('CloudCLI doesn\'t know this session\'s folder');
    }
    const folder = realFolder(folderPath);
    const hubTools = agent === 'claude' ? claudeMcpConfigForChat(folder, this.mcpUrl) !== 'foreign' : true;
    const current = this.rest.activeModel ? await this.rest.activeModel(agent, cloudcliSessionId).catch(() => null) : null;
    const mode = current?.permissionMode && !UNGATED_MODES.includes(current.permissionMode) ? current.permissionMode : defaultMode(agent);

    const now = iso(this.clock());
    const threadId = newId(this.clock());
    const threadSessionId = newId(this.clock());
    const hubRef = `hub_${randomBytes(12).toString('hex')}`;
    this.db.transaction(() => {
      this.db.prepare(`INSERT INTO threads (id, kind, title, folder, active_session_id, created_at, updated_at) VALUES (?, 'chat', ?, ?, ?, ?, ?)`)
        .run(threadId, (details.summary || 'Chat').slice(0, 200), folder, threadSessionId, now, now);
      this.db.prepare(`INSERT INTO thread_sessions (id, thread_id, ordinal, cloudcli_session_id, agent, model, effort, permission_mode, hub_ref,
                         preamble_sent, hub_tools, created_at, last_active_at)
                       VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`)
        .run(threadSessionId, threadId, cloudcliSessionId, agent, current?.model ?? null, current?.effort ?? null, mode, hubRef, hubTools ? 1 : 0, now, now);
    })();
    this.log.info('session adopted into a chat thread', { threadId, agent });
    return this.sessionRow(cloudcliSessionId)!;
  }

  /** A new linked session in an existing thread (a forward handoff, section 5). It becomes the thread's active session. */
  async addSession(threadId: string, input: {
    agent: Agent; model: string | null; effort: string | null; permissionMode: string; handoffId?: string | null; role?: string | null; allowedTools?: string[];
  }): Promise<ThreadSessionRow> {
    const thread = this.thread(threadId);
    if (!thread) {
      throw new ConflictError('thread not found');
    }
    if (UNGATED_MODES.includes(input.permissionMode)) {
      throw new ConflictError(`${input.permissionMode} skips permission prompts; hub sessions don't use it`);
    }
    const folder = realFolder(thread.folder);
    const hubTools = input.agent === 'claude' ? claudeMcpConfigForChat(folder, this.mcpUrl) !== 'foreign' : true;
    const { sessionId } = await this.rest.createSession({
      provider: input.agent, projectPath: folder, initialMessage: thread.title,
      ...(input.model ? { model: input.model } : {}), ...(input.effort ? { effort: input.effort } : {}), permissionMode: cloudcliMode(input.permissionMode),
    });
    const now = iso(this.clock());
    const id = newId(this.clock());
    const ordinal = ((this.db.prepare('SELECT MAX(ordinal) AS n FROM thread_sessions WHERE thread_id = ?').get(threadId) as { n: number | null }).n ?? 0) + 1;
    this.db.prepare(`INSERT INTO thread_sessions (id, thread_id, ordinal, cloudcli_session_id, agent, role, model, effort, permission_mode,
                       allowed_tools_json, hub_ref, started_from_handoff_id, preamble_sent, hub_tools, created_at, last_active_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`)
      .run(id, threadId, ordinal, sessionId, input.agent, input.role ?? null, input.model, input.effort, input.permissionMode,
        JSON.stringify(input.allowedTools ?? []), `hub_${randomBytes(12).toString('hex')}`, input.handoffId ?? null, hubTools ? 1 : 0, now, now);
    return this.sessionRow(sessionId)!;
  }

  setActiveSession(threadId: string, threadSessionId: string): void {
    this.db.prepare('UPDATE threads SET active_session_id = ?, updated_at = ? WHERE id = ?').run(threadSessionId, iso(this.clock()), threadId);
  }

  /**
   * Sends a message as the hub: the preamble once (adopted and linked sessions haven't seen their hub_ref), the
   * session's stored selection, and the hub's send options.
   */
  async send(row: ThreadSessionRow, content: string, extra: Record<string, unknown> = {}): Promise<void> {
    const text = row.preamble_sent ? content : `${sessionPreamble(row.agent, row.hub_ref)}\n\n${content}`;
    // Right after a run ends CloudCLI can still say it's in progress for a moment (seen live): try again for up to 3 s.
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.channel.sendMessage(row.cloudcli_session_id, text, this.sendOptions(row, extra));
        break;
      } catch (error) {
        if ((error as { code?: string }).code !== 'RUN_IN_PROGRESS' || attempt >= 6) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    this.db.prepare('UPDATE thread_sessions SET preamble_sent = 1, last_active_at = ? WHERE id = ?').run(iso(this.clock()), row.id);
    this.db.prepare('UPDATE threads SET updated_at = ? WHERE id = ?').run(iso(this.clock()), row.thread_id);
  }

  /** chat.send options for this session: its model and effort, plus the hub's permission settings. */
  sendOptions(row: ThreadSessionRow, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      ...(row.model ? { model: row.model } : {}), ...(row.effort ? { effort: row.effort } : {}),
      ...hubSendOptions(row.agent, row.permission_mode, allowedToolsOf(row), this.thread(row.thread_id)?.folder ?? null, storedRules(this.db, row.thread_id)),
      ...extra,
    };
  }

  setSelection(threadSessionId: string, selection: { model: string | null; effort: string | null; permissionMode: string }): void {
    if (UNGATED_MODES.includes(selection.permissionMode)) {
      throw new ConflictError(`${selection.permissionMode} skips permission prompts; hub sessions don't use it`);
    }
    this.db.prepare('UPDATE thread_sessions SET model = ?, effort = ?, permission_mode = ? WHERE id = ?')
      .run(selection.model, selection.effort, selection.permissionMode, threadSessionId);
  }

  sessionRow(cloudcliSessionId: string): ThreadSessionRow | null {
    return (this.db.prepare('SELECT * FROM thread_sessions WHERE cloudcli_session_id = ?').get(cloudcliSessionId) as ThreadSessionRow | undefined) ?? null;
  }

  sessionById(threadSessionId: string): ThreadSessionRow | null {
    return (this.db.prepare('SELECT * FROM thread_sessions WHERE id = ?').get(threadSessionId) as ThreadSessionRow | undefined) ?? null;
  }

  sessionsOf(threadId: string): ThreadSessionRow[] {
    return this.db.prepare('SELECT * FROM thread_sessions WHERE thread_id = ? ORDER BY ordinal').all(threadId) as ThreadSessionRow[];
  }

  thread(threadId: string): ThreadRow | null {
    return (this.db.prepare('SELECT * FROM threads WHERE id = ?').get(threadId) as ThreadRow | undefined) ?? null;
  }

  folderFor(threadSessionId: string): string | null {
    return (this.db.prepare(`SELECT t.folder FROM thread_sessions s JOIN threads t ON t.id = s.thread_id WHERE s.id = ?`)
      .get(threadSessionId) as { folder: string } | undefined)?.folder ?? null;
  }

  sessionByHubRef(hubRef: string): { id: string; thread_id: string; cloudcli_session_id: string; agent: Agent } | null {
    return (this.db.prepare('SELECT id, thread_id, cloudcli_session_id, agent FROM thread_sessions WHERE hub_ref = ?').get(hubRef) as
      { id: string; thread_id: string; cloudcli_session_id: string; agent: Agent } | undefined) ?? null;
  }
}
