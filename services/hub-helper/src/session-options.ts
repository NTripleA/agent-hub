/**
 * Options for every message the hub sends to a session (chat.send).
 *
 * - The session's own permission mode, always re-asserted with
 *   enforcePermissionMode (BUILD-PLAN.md section 1: otherwise `default`
 *   after `plan` stays in plan mode).
 * - For Claude, the hub's own tools are pre-allowed, and only those. They
 *   file things for you to look at and run nothing, so prompting for them
 *   would only add a step before the real decision. request_approval is
 *   Codex-only, so it isn't on the list. Everything else keeps prompting.
 */
export const HUB_TOOLS_ALLOWED_FOR_CLAUDE = [
  'mcp__agent-hub__request_review',
  'mcp__agent-hub__ask_user',
  'mcp__agent-hub__report_result',
] as const;

export function hubSendOptions(agent: 'claude' | 'codex', permissionMode: string | null): Record<string, unknown> {
  return {
    permissionMode: permissionMode ?? (agent === 'codex' ? 'acceptEdits' : 'default'),
    enforcePermissionMode: true,
    ...(agent === 'claude'
      ? { toolsSettings: { allowedTools: [...HUB_TOOLS_ALLOWED_FOR_CLAUDE], disallowedTools: [], skipPermissions: false } }
      : {}),
  };
}
