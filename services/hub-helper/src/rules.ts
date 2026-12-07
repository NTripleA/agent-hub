/**
 * Remembered permissions ("Always allow"): the rules, where they apply, and
 * which approvals may offer them (BUILD-PLAN.md section 18, "Fewer prompts").
 * What a rule covers is in approvals/policy.ts.
 */
import type { PermissionRuleView } from './contract.js';
import { iso, newId, type Db } from './db.js';
import { rulesFor } from './approvals/policy.js';

/** The hub-only mode "Auto · hub checks": sent to CloudCLI as `default`, and the hub answers the prompts. */
export const HUB_AUTO = 'hub_auto';

/** The mode CloudCLI gets for a hub mode. */
export function cloudcliMode(mode: string): string {
  return mode === HUB_AUTO ? 'default' : mode;
}

/** Rules that apply in a thread: its own, and every global one. */
export function storedRules(db: Db, threadId: string | null): string[] {
  return (db.prepare(`SELECT rule FROM permission_rules WHERE scope = 'global' OR (scope = 'thread' AND thread_id = ?) ORDER BY created_at`)
    .all(threadId ?? '') as Array<{ rule: string }>).map((row) => row.rule);
}

export function addRules(db: Db, scope: 'thread' | 'global', threadId: string | null, rules: string[], now: number): void {
  const insert = db.prepare(`INSERT INTO permission_rules (id, scope, thread_id, rule, created_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT DO NOTHING`);
  for (const rule of rules) {
    insert.run(newId(now), scope, scope === 'thread' ? threadId : null, rule, iso(now));
  }
}

export function listRules(db: Db): PermissionRuleView[] {
  return (db.prepare(`SELECT r.id, r.scope, r.rule, r.created_at, t.title AS thread_title FROM permission_rules r
      LEFT JOIN threads t ON t.id = r.thread_id ORDER BY r.scope DESC, t.title, r.rule`).all() as
    Array<{ id: string; scope: 'thread' | 'global'; rule: string; created_at: string; thread_title: string | null }>)
    .map((row) => ({ id: row.id, scope: row.scope, rule: row.rule, createdAt: row.created_at, threadTitle: row.thread_title }));
}

export function removeRule(db: Db, id: string): boolean {
  return db.prepare('DELETE FROM permission_rules WHERE id = ?').run(id).changes > 0;
}

type OfferRow = { source: string; agent: string; tool_name: string; input_json: string; thread_session_id: string | null; status: string };

/**
 * The rules "Always allow" would remember for this approval, or why it isn't offered. Nothing at all (both null) for
 * Codex requests (always pushes, pull requests, uploads or installs), chats the hub didn't start, and decided approvals.
 */
export function rememberInfo(db: Db, row: OfferRow): { offer: { rules: string[] } | null; blocked: string | null } {
  const none = { offer: null, blocked: null };
  if (row.source !== 'live_prompt' || row.agent !== 'claude' || !row.thread_session_id || !['live', 'waiting'].includes(row.status)) {
    return none;
  }
  const folder = (db.prepare('SELECT t.folder FROM thread_sessions s JOIN threads t ON t.id = s.thread_id WHERE s.id = ?')
    .get(row.thread_session_id) as { folder: string } | undefined)?.folder ?? null;
  let input: unknown = null;
  try {
    input = JSON.parse(row.input_json);
  } catch {
    return none;
  }
  const result = rulesFor({ toolName: row.tool_name, input, folder });
  return 'rules' in result ? { offer: { rules: result.rules }, blocked: null } : { offer: null, blocked: result.gated };
}

export function rememberOffer(db: Db, row: OfferRow): { rules: string[] } | null {
  return rememberInfo(db, row).offer;
}
