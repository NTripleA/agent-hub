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
import { hubSendOptions } from './session-options.js';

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
};

export type StartedThread = { threadId: string; threadSessionId: string; cloudcliSessionId: string; hubRef: string };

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

/** The first lines every hub session reads: its hub_ref and the gate rules. */
export function sessionPreamble(agent: Agent, hubRef: string): string {
  const common = [
    'You are running in an Agent Hub session.',
    `Your hub_ref is ${hubRef}. Pass it to every agent-hub tool call.`,
  ];
  const codex = [
    'Before you push, open a pull request, upload anything, or do anything outside this folder: call the agent-hub request_approval tool',
    'with the exact command and a one-line reason, then end your turn. Do not try the action yourself. You will get the result as your next message.',
    'Only `git push`, `gh pr create` and this board\'s registered upload scripts can be approved; for anything else, ask with ask_user.',
  ];
  const claude = ['Gated actions (push, pull requests, uploads) will ask for permission; wait for the answer.'];
  return [...common, ...(agent === 'codex' ? codex : claude)].join('\n');
}

export class ThreadService {
  constructor(
    private readonly db: Db,
    private readonly rest: Pick<CloudCliRest, 'createSession'>,
    private readonly channel: SessionChannel,
    private readonly mcpUrl: string,
    private readonly log: Logger,
    private readonly clock: Clock = Date.now,
  ) {}

  async start(input: StartThreadInput): Promise<StartedThread> {
    let folder: string;
    try {
      folder = fs.realpathSync(input.folder);
    } catch {
      throw new ConflictError(`folder not found: ${input.folder}`);
    }
    if (!fs.statSync(folder).isDirectory()) {
      throw new ConflictError(`not a folder: ${folder}`);
    }
    if (input.agent === 'claude') {
      ensureClaudeMcpConfig(folder, this.mcpUrl);
    }
    const permissionMode = input.permissionMode ?? (input.agent === 'codex' ? 'acceptEdits' : 'default');
    if (['bypassPermissions', 'auto'].includes(permissionMode)) {
      throw new ConflictError(`${permissionMode} skips permission prompts, so nothing could be gated; hub sessions don't use it`);
    }
    const title = input.title ?? input.message.split('\n')[0]?.slice(0, 80) ?? 'Hub session';
    const { sessionId } = await this.rest.createSession({
      provider: input.agent, projectPath: folder, initialMessage: title,
      ...(input.model ? { model: input.model } : {}), ...(input.effort ? { effort: input.effort } : {}), permissionMode,
    });

    const now = iso(this.clock());
    const threadId = newId(this.clock());
    const threadSessionId = newId(this.clock());
    const hubRef = `hub_${randomBytes(12).toString('hex')}`;
    this.db.transaction(() => {
      this.db.prepare(`INSERT INTO threads (id, kind, title, folder, card_id, active_session_id, created_at, updated_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(threadId, input.kind ?? 'chat', title, folder, input.cardId ?? null, threadSessionId, now, now);
      this.db.prepare(`INSERT INTO thread_sessions (id, thread_id, ordinal, cloudcli_session_id, agent, model, effort, permission_mode, hub_ref, created_at)
                       VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`)
        .run(threadSessionId, threadId, sessionId, input.agent, input.model ?? null, input.effort ?? null, permissionMode, hubRef, now);
    })();

    await this.channel.sendMessage(sessionId, `${sessionPreamble(input.agent, hubRef)}\n\n${input.message}`, {
      ...(input.model ? { model: input.model } : {}), ...(input.effort ? { effort: input.effort } : {}),
      ...hubSendOptions(input.agent, permissionMode),
    });
    this.log.info('hub session started', { threadId, agent: input.agent });
    return { threadId, threadSessionId, cloudcliSessionId: sessionId, hubRef };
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
