/** Labels and small helpers for the Chats screen. */
import type { Agent, CatalogResponse, ChatMessage, Selection } from '@contract';

export const AGENT_LABEL: Record<Agent, string> = { claude: 'Claude Code', codex: 'Codex' };

export const HANDOFF_MARK = '[Agent Hub handoff]';

/** "158K", "1.2M": the composer's token meter. */
export function compactNumber(value: number): string {
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`;
  }
  if (value >= 1000) {
    return `${Math.round(value / 1000)}K`;
  }
  return String(value);
}

/** "6:03 AM", or "Tue 6:03 AM" for another day. */
export function timeLabel(isoTime: string, now = new Date()): string {
  const when = new Date(isoTime);
  if (Number.isNaN(when.getTime())) {
    return '';
  }
  const time = when.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (when.toDateString() === now.toDateString()) {
    return time;
  }
  const days = (now.getTime() - when.getTime()) / 86_400_000;
  return days < 6 ? `${when.toLocaleDateString([], { weekday: 'short' })} ${time}` : `${when.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${time}`;
}

/** Codex sometimes sends a tool's input as a JSON string. */
export function toolInputObject(input: unknown): Record<string, unknown> | null {
  if (typeof input === 'string') {
    try {
      const parsed = JSON.parse(input) as unknown;
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : { input };
    } catch {
      return { input };
    }
  }
  return input && typeof input === 'object' ? (input as Record<string, unknown>) : null;
}

const str = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value : null);

/** One line per tool call: a verb and what it acted on (design: "edit server/routes/files.js", "run npm test"). */
export function toolSummary(message: ChatMessage): { verb: string; target: string } {
  const name = message.toolName ?? 'tool';
  const input = toolInputObject(message.toolInput) ?? {};
  const file = str(input.file_path) ?? str(input.path) ?? str(input.notebook_path);
  const command = str(input.command) ?? str(input.cmd) ?? (Array.isArray(input.command) ? (input.command as unknown[]).join(' ') : null);
  if (name.startsWith('mcp__agent-hub__')) {
    return { verb: 'hub', target: name.slice('mcp__agent-hub__'.length).replace(/_/g, ' ') };
  }
  if (name.startsWith('mcp__')) {
    return { verb: 'tool', target: name.slice(5).replace(/__/g, ' · ') };
  }
  switch (name) {
    case 'Bash': case 'exec': case 'exec_command': case 'shell': case 'local_shell': case 'BashOutput':
      return { verb: 'run', target: command ?? str(input.input) ?? name };
    case 'Write':
      return { verb: 'write', target: file ?? name };
    case 'Edit': case 'MultiEdit': case 'apply_patch': case 'NotebookEdit':
      return { verb: 'edit', target: file ?? (str(input.input)?.match(/\*\*\* (?:Update|Add|Delete) File: (.+)/)?.[1] ?? name) };
    case 'Read':
      return { verb: 'read', target: file ?? name };
    case 'Grep': case 'Glob':
      return { verb: 'search', target: str(input.pattern) ?? name };
    case 'WebFetch': case 'WebSearch': case 'web_search':
      return { verb: 'web', target: str(input.url) ?? str(input.query) ?? name };
    case 'Task': case 'Agent': case 'spawn_agent':
      return { verb: 'agent', target: str(input.description) ?? str(input.prompt)?.slice(0, 80) ?? name };
    case 'TodoWrite': case 'update_plan':
      return { verb: 'plan', target: 'updated the to-do list' };
    default:
      return { verb: name.toLowerCase(), target: file ?? command ?? '' };
  }
}

export function selectionLabel(agent: Agent, selection: Selection, catalog: CatalogResponse | null): string {
  const entry = catalog?.agents.find((candidate) => candidate.agent === agent);
  const model = entry?.models.find((option) => option.value === selection.model)?.value ?? selection.model ?? 'default model';
  return [AGENT_LABEL[agent], model, selection.effort].filter(Boolean).join(' · ');
}

export function modeLabel(agent: Agent, mode: string, catalog: CatalogResponse | null): string {
  return catalog?.agents.find((entry) => entry.agent === agent)?.permissionModes.find((option) => option.value === mode)?.label ?? mode;
}

/** The URL holds the open chat (`?chat=<session id>`) or a new one (`?new=1&folder=…`), like the Inbox's `?item=`. */
export type ChatRoute = { chat: string | null; isNew: boolean; folder: string | null };

export function readRoute(): ChatRoute {
  const params = new URLSearchParams(window.location.search);
  return { chat: params.get('chat'), isNew: params.get('new') === '1', folder: params.get('folder') };
}

export function writeRoute(route: ChatRoute, push = false): void {
  const url = new URL(window.location.href);
  for (const key of ['chat', 'new', 'folder']) {
    url.searchParams.delete(key);
  }
  if (route.chat) {
    url.searchParams.set('chat', route.chat);
  } else if (route.isNew) {
    url.searchParams.set('new', '1');
    if (route.folder) {
      url.searchParams.set('folder', route.folder);
    }
  }
  if (push) {
    window.history.pushState(window.history.state, '', url);
  } else {
    window.history.replaceState(window.history.state, '', url);
  }
}

/** A remembered permission rule in words: `Bash(git diff:*)` is "git diff", `Edit(//Users/me/x/**)` is "edits in /Users/me/x". */
export function ruleLabel(rule: string): string {
  const bash = /^Bash\((.+):\*\)$/.exec(rule);
  if (bash) {
    return bash[1]!;
  }
  const files = /^(Edit|Read)\(\/(.+)\/\*\*\)$/.exec(rule);
  if (files) {
    return `${files[1] === 'Edit' ? 'edits' : 'reading'} in ${files[2]!.replace(/\\(.)/g, '$1')}`;
  }
  const web = /^WebFetch\(domain:(.+)\)$/.exec(rule);
  if (web) {
    return `fetching from ${web[1]}`;
  }
  return rule;
}
