'use client';

/**
 * "Always allow in this chat" and "Always allow everywhere" next to Allow once. Shown only when the hub offers it:
 * never for pushes, pull requests, uploads, installs or changes outside the folder (those always ask).
 */
import type { RememberScope } from '@contract';
import { ruleLabel } from '@/lib/chat';

export function AlwaysAllow({ rules, busy, onPick }: { rules: string[]; busy: boolean; onPick: (scope: RememberScope) => void }) {
  return (
    <div className="always-allow">
      <button type="button" className="btn btn-secondary btn-small" disabled={busy} onClick={() => onPick('thread')}>Always allow in this chat</button>
      <button type="button" className="btn btn-secondary btn-small" disabled={busy} onClick={() => onPick('global')}>Always allow everywhere</button>
      <span className="hint">
        Remembers {rules.map((rule, index) => <span key={rule}>{index > 0 ? ', ' : ''}<code className="md-code">{ruleLabel(rule)}</code></span>)}.
        Settings lists what’s remembered.
      </span>
    </div>
  );
}

/** Why there's no "Always allow" for this one, so the buttons don't just seem to be missing. */
export function AlwaysAllowBlocked({ reason }: { reason: string }) {
  return <p className="hint">No “Always allow” here: {reason.replace(/`([^`]+)`/g, '$1')}. Pushes, installs, network tools and changes outside the folder always ask.</p>;
}
