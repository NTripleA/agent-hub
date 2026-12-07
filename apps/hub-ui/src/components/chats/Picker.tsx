'use client';

/**
 * Agent and model (design: Chats, the picker above the composer). Models and
 * effort levels come from CloudCLI's catalog; "Billed to" is read-only, from
 * each agent's login. Picking the other agent in an existing chat is a
 * handoff (BUILD-PLAN.md section 5); everything else just changes the
 * selection.
 */
import { useEffect, useRef, useState } from 'react';

import type { Agent, CatalogResponse, Selection } from '@contract';
import { AGENT_LABEL } from '@/lib/chat';

type Props = {
  catalog: CatalogResponse;
  agent: Agent;
  selection: Selection;
  /** An existing chat: a different agent means a handoff. */
  existing: boolean;
  lockAgent?: boolean;
  onApply: (agent: Agent, selection: Selection) => void;
  onClose: () => void;
};

export function Picker({ catalog, agent, selection, existing, lockAgent = false, onApply, onClose }: Props) {
  const [draftAgent, setDraftAgent] = useState<Agent>(agent);
  const [draft, setDraft] = useState<Selection>(selection);
  const dialog = useRef<HTMLDivElement>(null);
  const entry = catalog.agents.find((candidate) => candidate.agent === draftAgent);
  const model = entry?.models.find((option) => option.value === draft.model) ?? null;
  const efforts = model?.efforts ?? entry?.models[0]?.efforts ?? [];

  useEffect(() => {
    dialog.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    // A click anywhere outside closes it too (nothing changes, as with Escape), so typing goes back to the message box.
    const onDown = (event: PointerEvent) => {
      const target = event.target as Element;
      if (!dialog.current?.contains(target) && !target.closest('[data-popup-toggle="picker"]')) {
        onClose();
      }
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onDown);
    };
  }, [onClose]);

  const chooseAgent = (next: Agent) => {
    setDraftAgent(next);
    if (next !== draftAgent) {
      const nextEntry = catalog.agents.find((candidate) => candidate.agent === next);
      setDraft({ model: null, effort: null, permissionMode: nextEntry?.defaultPermissionMode ?? (next === 'codex' ? 'acceptEdits' : 'default') });
    }
  };

  const chooseModel = (value: string | null) => {
    const option = entry?.models.find((candidate) => candidate.value === value);
    setDraft((current) => ({
      ...current,
      model: value,
      effort: option && current.effort && option.efforts.includes(current.effort) ? current.effort : null,
    }));
  };

  const switching = existing && draftAgent !== agent;

  return (
    <div ref={dialog} role="dialog" aria-label="Agent and model" className="picker">
      <div className="picker-group" hidden={lockAgent}>
        <div className="label">Agent</div>
        <div role="radiogroup" aria-label="Agent" className="seg seg-2">
          {catalog.agents.map((option) => (
            <button key={option.agent} type="button" role="radio" aria-checked={draftAgent === option.agent} onClick={() => chooseAgent(option.agent)}>
              {option.label}
            </button>
          ))}
        </div>
      </div>

      <div className="picker-group">
        <div className="label">Model <span className="muted">· listed by your {AGENT_LABEL[draftAgent]} install</span></div>
        <div role="radiogroup" aria-label="Model" className="model-list">
          {entry?.models.some((option) => option.value === 'default') ? null : (
            <button type="button" role="radio" aria-checked={draft.model === null} onClick={() => chooseModel(null)}>
              <span>Default</span><span className="muted small">what {AGENT_LABEL[draftAgent]} picks</span>
            </button>
          )}
          {entry?.models.map((option) => (
            <button key={option.value} type="button" role="radio" title={option.description}
              aria-checked={draft.model === option.value || (option.value === 'default' && draft.model === null)} onClick={() => chooseModel(option.value)}>
              <span className="mono">{option.value}</span><span className="muted small">{option.label}</span>
            </button>
          ))}
        </div>
      </div>

      {efforts.length > 0 ? (
        <div className="picker-group">
          <div className="label">Reasoning effort</div>
          <div role="radiogroup" aria-label="Reasoning effort" className="seg seg-wrap">
            <button type="button" role="radio" aria-checked={draft.effort === null} onClick={() => setDraft({ ...draft, effort: null })}>
              default{model?.defaultEffort ? ` (${model.defaultEffort})` : ''}
            </button>
            {efforts.map((effort) => (
              <button key={effort} type="button" role="radio" aria-checked={draft.effort === effort} onClick={() => setDraft({ ...draft, effort })}>{effort}</button>
            ))}
          </div>
        </div>
      ) : null}

      <div className="picker-cols">
        <div className="picker-group">
          <div className="label">Billed to</div>
          <div className="readonly" title={entry?.billedTo.detail ?? undefined}>
            {entry?.billedTo.label ?? 'Unknown'}
            {entry?.billedTo.detail ? <span className="muted small">{entry.billedTo.detail}</span> : null}
          </div>
        </div>
        <div className="picker-group">
          <div className="label">Permissions</div>
          <div role="radiogroup" aria-label="Permissions" className="mode-list">
            {entry?.permissionModes.map((option) => (
              <button key={option.value} type="button" role="radio" aria-checked={draft.permissionMode === option.value} title={option.description}
                onClick={() => setDraft({ ...draft, permissionMode: option.value })}>
                {option.label}
              </button>
            ))}
          </div>
        </div>
      </div>
      <p className="hint">{entry?.permissionModes.find((option) => option.value === draft.permissionMode)?.description}</p>

      <p className="hint">
        {existing
          ? 'Switching agent starts a linked session from a handoff summary you can read first. Switching back resumes the earlier session.'
          : 'You can switch agent later; the chat keeps going from a handoff summary.'}
      </p>
      <div className="buttons">
        <button type="button" className="btn btn-primary btn-small" onClick={() => onApply(draftAgent, draft)}>
          {switching ? `Switch to ${AGENT_LABEL[draftAgent]}` : 'Done'}
        </button>
        <button type="button" className="btn btn-ghost btn-small" onClick={onClose}>Cancel</button>
      </div>
    </div>
  );
}
