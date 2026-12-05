/** Labels and URL state for the Board screen. */
import type { Agent, BoardRole, CardColumn, CardView, NeedsYouReason, RoleConfig, StageRole } from '@contract';

export const COLUMNS: Array<{ key: CardColumn; label: string }> = [
  { key: 'draft', label: 'Draft' },
  { key: 'ready', label: 'Ready' },
  { key: 'picked_up', label: 'Picked up' },
  { key: 'needs_you', label: 'Needs you' },
  { key: 'done', label: 'Done' },
];

export const COLUMN_LABEL: Record<CardColumn, string> = Object.fromEntries(COLUMNS.map((column) => [column.key, column.label])) as Record<CardColumn, string>;

export const STAGES: StageRole[] = ['spec', 'build', 'review', 'research'];

export const ROLE_LABEL: Record<BoardRole, string> = {
  orchestrator: 'Orchestrator', spec: 'Spec writer', build: 'Builder', review: 'Reviewer', research: 'Researcher',
};

const DONE_VERB: Record<StageRole, string> = { spec: 'specced', build: 'built', review: 'reviewed', research: 'researched' };

export const SHORT_AGENT: Record<Agent, string> = { claude: 'Claude', codex: 'Codex' };

export const REASON_LABEL: Record<NeedsYouReason, string> = {
  approval: 'Waiting for your approval', review: 'Ready for your review', question: 'Has a question for you', error: 'Stopped', plan_limit: 'Paused: plan limit',
};

/** "spec Claude → build Codex", from the board's roles. */
export function pipelineBadge(card: CardView, roles: RoleConfig[]): string {
  return card.pipeline.map((stage) => `${stage} ${SHORT_AGENT[roles.find((role) => role.role === stage)?.agent ?? 'claude']}`).join(' → ');
}

/** "built Codex · reviewed Claude", for the Done column. */
export function doneLine(card: CardView): string {
  return card.doneStages.map((stage) => `${DONE_VERB[stage.role]} ${SHORT_AGENT[stage.agent]}`).join(' · ');
}

/** "6m", "1h 20m": how long the current stage has been running. */
export function elapsed(since: string | null, now: number): string {
  if (!since) {
    return '';
  }
  const minutes = Math.max(0, Math.floor((now - Date.parse(since)) / 60_000));
  if (minutes < 60) {
    return `${minutes}m`;
  }
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** `?board=<id>&card=<id|new>&settings=1&chat=1`: what's open on the Board screen. */
export type BoardRoute = { board: string | null; card: string | null; settings: boolean };

export function readBoardRoute(): BoardRoute {
  const params = new URLSearchParams(window.location.search);
  return { board: params.get('board'), card: params.get('card'), settings: params.get('settings') === '1' };
}

export function writeBoardRoute(route: BoardRoute, push = false): void {
  const url = new URL(window.location.href);
  for (const key of ['board', 'card', 'settings']) {
    url.searchParams.delete(key);
  }
  if (route.board) {
    url.searchParams.set('board', route.board);
  }
  if (route.card) {
    url.searchParams.set('card', route.card);
  }
  if (route.settings) {
    url.searchParams.set('settings', '1');
  }
  window.history[push ? 'pushState' : 'replaceState'](window.history.state, '', url);
}

/** A position between two neighbours, for dropping a card before another (positions are REAL). */
export function positionBefore(cards: CardView[], beforeId: string | null): number {
  if (cards.length === 0) {
    return 1;
  }
  if (beforeId === null) {
    return (cards.at(-1)?.position ?? 0) + 1;
  }
  const index = cards.findIndex((card) => card.id === beforeId);
  if (index <= 0) {
    return (cards[0]?.position ?? 1) - 1;
  }
  return (cards[index - 1]!.position + cards[index]!.position) / 2;
}
