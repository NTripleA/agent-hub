/**
 * Options for every message the hub sends to a session (chat.send).
 *
 * - The session's own permission mode, always re-asserted with
 *   enforcePermissionMode (BUILD-PLAN.md section 1: otherwise `default`
 *   after `plan` stays in plan mode).
 * - For Claude, the hub's own tools are pre-allowed. They file things for
 *   you to look at, or change the board, and run nothing, so prompting for
 *   them would only add a step before the real decision. request_approval is
 *   Codex-only, so it isn't on the list. Everything else keeps prompting,
 *   except the file tools a board role pre-allows ("Board rules").
 */
export const HUB_TOOLS_ALLOWED_FOR_CLAUDE = [
  'mcp__agent-hub__request_review',
  'mcp__agent-hub__ask_user',
  'mcp__agent-hub__report_result',
  // Board tools (orchestrator): they change only the board, which you see and can undo; they do nothing for other sessions.
  'mcp__agent-hub__list_cards',
  'mcp__agent-hub__get_card',
  'mcp__agent-hub__create_card',
  'mcp__agent-hub__update_card',
  'mcp__agent-hub__move_card',
  'mcp__agent-hub__remember_decision',
  // Dot's tools: reminders and reading the inbox and boards.
  'mcp__agent-hub__board_status',
  'mcp__agent-hub__list_inbox',
  'mcp__agent-hub__schedule_reminder',
  'mcp__agent-hub__list_reminders',
  'mcp__agent-hub__cancel_reminder',
] as const;

/**
 * Tools a board role may pre-allow ("Board rules", BUILD-PLAN.md section 1). Shell access is never on the list:
 * CloudCLI matches allowed tools by exact name, so allowing `Bash` would allow every command, push included.
 */
export const ALLOWABLE_TOOLS = ['Read', 'Glob', 'Grep', 'LS', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'TodoWrite', 'WebSearch', 'WebFetch'] as const;

export function hubSendOptions(agent: 'claude' | 'codex', permissionMode: string | null, allowedTools: readonly string[] = []): Record<string, unknown> {
  const extra = allowedTools.filter((tool) => (ALLOWABLE_TOOLS as readonly string[]).includes(tool));
  return {
    permissionMode: permissionMode ?? (agent === 'codex' ? 'acceptEdits' : 'default'),
    enforcePermissionMode: true,
    ...(agent === 'claude'
      ? { toolsSettings: { allowedTools: [...HUB_TOOLS_ALLOWED_FOR_CLAUDE, ...extra], disallowedTools: [], skipPermissions: false } }
      : {}),
  };
}

/** A session row's allowlist (thread_sessions.allowed_tools_json). */
export function allowedToolsOf(row: { allowed_tools_json?: string | null } | null | undefined): string[] {
  try {
    const parsed = JSON.parse(row?.allowed_tools_json ?? '[]') as unknown;
    return Array.isArray(parsed) ? parsed.filter((tool): tool is string => typeof tool === 'string') : [];
  } catch {
    return [];
  }
}
