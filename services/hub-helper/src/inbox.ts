/**
 * Inbox reads for the UI (BUILD-PLAN.md section 3, Inbox). Writes go through
 * ApprovalService, which owns every state change.
 */
import path from 'node:path';

import type { ApprovalRow } from './approvals/service.js';
import type {
  ApprovalView, InboxCategory, InboxCounts, InboxDetail, InboxListItem, InboxListResponse, InboxMedia, InboxStep,
} from './contract.js';
import type { Db } from './db.js';
import { rememberInfo } from './rules.js';
import { parseQuestions } from './approvals/action.js';

export const CATEGORIES: InboxCategory[] = ['media', 'listing', 'code', 'other'];

/** `active` is what the Needs-you list shows: open items first, then snoozed ones. */
export type InboxFilter = { status: 'open' | 'snoozed' | 'resolved' | 'active' | 'all'; category?: InboxCategory | undefined };

const LIST_COLUMNS = `i.id, i.kind, i.category, i.title, i.subtitle, i.status, i.snoozed_until, i.resolution, i.created_at, i.resolved_at,
  i.card_id, i.thread_id, i.approval_id, a.status AS approval_status, a.summary AS approval_summary, a.tool_name, a.agent, a.timeout_at`;

function statusClause(status: InboxFilter['status']): { sql: string; params: string[] } {
  switch (status) {
    case 'all':
      return { sql: '1 = 1', params: [] };
    case 'active':
      return { sql: "i.status IN ('open', 'snoozed')", params: [] };
    default:
      return { sql: 'i.status = ?', params: [status] };
  }
}

export function listInbox(db: Db, filter: InboxFilter): InboxListResponse {
  const where = statusClause(filter.status);
  const categorySql = filter.category ? ' AND i.category = ?' : '';
  const order = filter.status === 'resolved' ? 'i.resolved_at DESC'
    : "CASE i.status WHEN 'open' THEN 0 WHEN 'snoozed' THEN 1 ELSE 2 END, i.created_at DESC";
  const items = db.prepare(`SELECT ${LIST_COLUMNS} FROM inbox_items i LEFT JOIN approvals a ON a.id = i.approval_id
      WHERE ${where.sql}${categorySql} ORDER BY ${order} LIMIT 200`)
    .all(...where.params, ...(filter.category ? [filter.category] : [])) as InboxListItem[];

  const counts: InboxCounts = { all: 0, media: 0, listing: 0, code: 0, other: 0 };
  const rows = db.prepare(`SELECT i.category AS category, COUNT(*) AS n FROM inbox_items i WHERE ${where.sql} GROUP BY i.category`)
    .all(...where.params) as Array<{ category: InboxCategory; n: number }>;
  for (const row of rows) {
    const key = CATEGORIES.includes(row.category) ? row.category : 'other';
    counts[key] += row.n;
    counts.all += row.n;
  }
  const openCount = (db.prepare("SELECT COUNT(*) AS n FROM inbox_items WHERE status = 'open'").get() as { n: number }).n;
  return { items, openCount, counts };
}

function parseJson<T>(text: string | null, fallback: T): T {
  if (!text) {
    return fallback;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

export function approvalView(row: ApprovalRow, db?: Db): ApprovalView {
  return {
    ...(db ? (({ offer, blocked }) => ({ remember: offer, rememberBlocked: blocked }))(rememberInfo(db, row)) : { remember: null, rememberBlocked: null }),
    questions: parseQuestions(row.tool_name, parseJson<unknown>(row.input_json, null)),
    id: row.id,
    agent: row.agent,
    source: row.source,
    tool_name: row.tool_name,
    input: parseJson<unknown>(row.input_json, null),
    summary: row.summary,
    reason: row.reason,
    status: row.status,
    received_at: row.received_at,
    timeout_at: row.timeout_at,
    decision: row.decision,
    decided_via: row.decided_via,
    feedback: row.feedback,
    result: parseJson<ApprovalView['result']>(row.result_json, null),
    interrupted_at: row.interrupted_at,
    decided_at: row.decided_at,
  };
}

type ItemRow = InboxDetail['item'] & { steps_json: string };

/** Returns null when there's no such item. */
export function inboxDetail(db: Db, id: string, approval: (approvalId: string) => ApprovalRow): InboxDetail | null {
  const row = db.prepare(`SELECT id, kind, category, title, subtitle, status, snoozed_until, resolution, created_at, resolved_at, card_id, thread_id,
      approval_id, body_md, primary_label, feedback, steps_json, cloudcli_session_id,
      (outbox_message IS NOT NULL AND outbox_sent_at IS NULL) AS outbox_pending FROM inbox_items WHERE id = ?`).get(id) as
    (Omit<ItemRow, 'outbox_pending'> & { outbox_pending: number }) | undefined;
  if (!row) {
    return null;
  }
  const { steps_json: stepsJson, outbox_pending: outboxPending, ...rest } = row;
  const item = { ...rest, outbox_pending: outboxPending === 1 };
  const media = (db.prepare('SELECT id, ordinal, path, mime, bytes, duration_ms, width, height FROM inbox_media WHERE item_id = ? ORDER BY ordinal')
    .all(id) as Array<Omit<InboxMedia, 'name' | 'url'> & { path: string }>)
    .map(({ path: filePath, ...rest }) => ({ ...rest, name: path.basename(filePath), url: `/api/media/${rest.id}` }));

  const thread = item.thread_id
    ? db.prepare('SELECT title, folder FROM threads WHERE id = ?').get(item.thread_id) as { title: string; folder: string } | undefined
    : undefined;
  const card = item.card_id ? db.prepare('SELECT key FROM cards WHERE id = ?').get(item.card_id) as { key: string } | undefined : undefined;

  return {
    item: { ...item, steps: parseJson<InboxStep[]>(stepsJson, []) },
    approval: item.approval_id ? approvalView(approval(item.approval_id), db) : null,
    media,
    context: {
      threadTitle: thread?.title ?? null,
      folderName: thread ? path.basename(thread.folder) : null,
      cardKey: card?.key ?? null,
    },
  };
}
