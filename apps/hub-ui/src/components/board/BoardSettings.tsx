'use client';

/**
 * Board settings (design: Settings, "<board> orchestrator"): instructions,
 * context files, remembered decisions, agents and models by role, the plan
 * limit policy, and limits and approvals. They apply to the orchestrator and
 * every worker it starts.
 */
import { useState } from 'react';

import type { Agent, BoardDetail, CatalogResponse, RoleConfig } from '@contract';
import { api, errorMessage } from '@/lib/api';
import { ROLE_LABEL } from '@/lib/board';

const MODE_LABEL: Record<string, string> = {
  board_rules: 'Board rules', default: 'Ask before acting', acceptEdits: 'Accept edits', plan: 'Plan only',
};

function modesFor(agent: Agent): string[] {
  return agent === 'claude' ? ['board_rules', 'default', 'acceptEdits', 'plan'] : ['acceptEdits'];
}

export function BoardSettings({ board, catalog, onClose, onChanged, onArchived }: {
  board: BoardDetail; catalog: CatalogResponse | null; onClose: () => void; onChanged: () => void; onArchived: () => void;
}) {
  const [name, setName] = useState(board.name);
  const [instructions, setInstructions] = useState(board.instructions);
  const [contextPaths, setContextPaths] = useState(board.contextPaths);
  const [newPath, setNewPath] = useState('');
  const [scripts, setScripts] = useState(board.approvableScripts);
  const [newScript, setNewScript] = useState('');
  const [roles, setRoles] = useState<RoleConfig[]>(board.roles);
  const [maxWorkers, setMaxWorkers] = useState(board.maxWorkers);
  const [autoBuild, setAutoBuild] = useState(board.autoBuildAfterSpec);
  const [remember, setRemember] = useState(board.rememberDecisions);
  const [onPlanLimit, setOnPlanLimit] = useState(board.onPlanLimit);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const setRole = (index: number, patch: Partial<RoleConfig>) => {
    setRoles(roles.map((role, other) => {
      if (other !== index) {
        return role;
      }
      const next = { ...role, ...patch };
      if (patch.agent && patch.agent !== role.agent) {
        // A new agent starts from its defaults: its own models, a mode it supports.
        next.model = null;
        next.effort = null;
        next.permissionMode = patch.agent === 'claude' ? 'board_rules' : 'acceptEdits';
        next.allowedTools = patch.agent === 'claude' ? ['Read', 'Glob', 'Grep', 'LS', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'TodoWrite'] : [];
      }
      if (patch.model !== undefined) {
        const models = catalog?.agents.find((entry) => entry.agent === next.agent)?.models ?? [];
        const efforts = models.find((model) => model.value === patch.model)?.efforts ?? [];
        if (next.effort && !efforts.includes(next.effort)) {
          next.effort = null;
        }
      }
      return next;
    }));
  };

  const save = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.updateBoard(board.id, {
        name, instructions, contextPaths, approvableScripts: scripts, roles, maxWorkers, autoBuildAfterSpec: autoBuild, rememberDecisions: remember, onPlanLimit,
      });
      setNotice('Saved. The next message and the next worker use these.');
      onChanged();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label="Board settings" className="board-settings">
      <header className="settings-head">
        <div>
          <h2>{board.name} settings</h2>
          <span className="hint">Applies to this board’s orchestrator and every worker it starts. Folder: <span className="mono">{board.folder}</span></span>
        </div>
        <div className="buttons">
          <button type="button" className="btn btn-primary btn-small" disabled={busy} onClick={() => void save()}>Save changes</button>
          <button type="button" className="btn btn-ghost btn-small" onClick={onClose}>Back to the board</button>
        </div>
      </header>
      {error ? <p className="form-error" role="alert">{error}</p> : null}
      {notice ? <p className="status-line done" role="status">{notice}</p> : null}

      <div className="field">
        <label htmlFor="board-name" className="label">Name</label>
        <input id="board-name" className="input input-wide" value={name} onChange={(event) => setName(event.target.value)} />
      </div>

      <div className="field">
        <label htmlFor="board-instructions" className="label">Instructions</label>
        <span className="hint">The orchestrator reads these every time it plans or moves a card; every worker gets them in its brief.</span>
        <textarea id="board-instructions" className="input input-wide card-body" rows={7} value={instructions} onChange={(event) => setInstructions(event.target.value)}
          placeholder="Break work into cards one worker can finish in a session. When you're unsure what I want, ask on the card." />
      </div>

      <div className="field">
        <span className="label">Context</span>
        <span className="hint">Files in the board folder that the orchestrator and workers read first.</span>
        <div className="roots">
          {contextPaths.map((entry) => (
            <div key={entry} className="root-row">
              <span className="mono">{entry}</span>
              <button type="button" className="btn btn-ghost btn-small" onClick={() => setContextPaths(contextPaths.filter((other) => other !== entry))}>Remove</button>
            </div>
          ))}
        </div>
        <div className="field-row">
          <label htmlFor="new-context" className="visually-hidden">File to add</label>
          <input id="new-context" className="input input-wide mono" placeholder="ARCHITECTURE-NOTES.md" value={newPath} onChange={(event) => setNewPath(event.target.value)} />
          <button type="button" className="btn btn-secondary btn-small" disabled={!newPath.trim()}
            onClick={() => { setContextPaths([...contextPaths, newPath.trim()]); setNewPath(''); }}>Add</button>
        </div>
      </div>

      <div className="field">
        <label className="toggle">
          <input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)} />
          <span>Remember decisions I make on this board <span className="muted">· {board.decisions.length} saved</span></span>
        </label>
        {board.decisions.length > 0 ? (
          <ul className="decisions">
            {board.decisions.map((decision) => (
              <li key={decision.id}>
                <span>{decision.text}{decision.sourceCardKey ? <span className="muted"> · {decision.sourceCardKey}</span> : null}</span>
                <button type="button" className="btn btn-ghost btn-small" disabled={busy}
                  onClick={() => api.forgetDecision(board.id, decision.id).then(onChanged, (failure: unknown) => setError(errorMessage(failure)))}>
                  Forget
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      <div className="field">
        <span className="label">Agents and models by role</span>
        <div className="roles-table" role="table" aria-label="Agents and models by role">
          <div role="row" className="roles-row roles-headrow">
            <span role="columnheader">Role</span><span role="columnheader">Agent</span><span role="columnheader">Model</span>
            <span role="columnheader">Effort</span><span role="columnheader">Mode</span><span role="columnheader">Billed to</span>
          </div>
          {roles.map((role, index) => {
            const entry = catalog?.agents.find((candidate) => candidate.agent === role.agent);
            const model = entry?.models.find((option) => option.value === role.model);
            const efforts = model?.efforts ?? entry?.models[0]?.efforts ?? [];
            return (
              <div key={role.role} role="row" className="roles-row">
                <span role="cell">{ROLE_LABEL[role.role]}</span>
                <span role="cell">
                  <select aria-label={`${ROLE_LABEL[role.role]} agent`} className="input" value={role.agent} disabled={role.role === 'orchestrator'}
                    onChange={(event) => setRole(index, { agent: event.target.value as Agent })}>
                    <option value="claude">Claude Code</option>
                    <option value="codex">Codex</option>
                  </select>
                </span>
                <span role="cell">
                  <select aria-label={`${ROLE_LABEL[role.role]} model`} className="input" value={role.model ?? ''} onChange={(event) => setRole(index, { model: event.target.value || null })}>
                    <option value="">default</option>
                    {entry?.models.filter((option) => option.value !== 'default').map((option) => <option key={option.value} value={option.value}>{option.value}</option>)}
                  </select>
                </span>
                <span role="cell">
                  <select aria-label={`${ROLE_LABEL[role.role]} effort`} className="input" value={role.effort ?? ''} onChange={(event) => setRole(index, { effort: event.target.value || null })}>
                    <option value="">default</option>
                    {efforts.map((effort) => <option key={effort} value={effort}>{effort}</option>)}
                  </select>
                </span>
                <span role="cell">
                  <select aria-label={`${ROLE_LABEL[role.role]} mode`} className="input" value={role.permissionMode} onChange={(event) => setRole(index, { permissionMode: event.target.value })}>
                    {modesFor(role.agent).map((mode) => <option key={mode} value={mode}>{MODE_LABEL[mode] ?? mode}</option>)}
                  </select>
                </span>
                <span role="cell" className="muted small" title={entry?.billedTo.detail ?? undefined}>{entry?.billedTo.label ?? '…'}</span>
              </div>
            );
          })}
        </div>
        <span className="hint">
          Board rules: Claude reads and edits files in the board folder without asking ({board.allowableTools.slice(0, 4).join(', ')}…) and asks before everything else,
          commands included. Codex works inside the folder; push, pull requests and uploads wait for you in the Inbox.
        </span>
      </div>

      <fieldset className="field">
        <legend className="label">When a plan limit is hit</legend>
        <label className="toggle"><input type="radio" name="plan-limit" checked={onPlanLimit === 'pause'} onChange={() => setOnPlanLimit('pause')} /><span>Pause the card and tell me</span></label>
        <label className="toggle"><input type="radio" name="plan-limit" checked={onPlanLimit === 'other_agent'} onChange={() => setOnPlanLimit('other_agent')} /><span>Switch to the other agent</span></label>
        <label className="toggle muted"><input type="radio" name="plan-limit" disabled /><span>Switch that role to its API key <span className="small">(not available yet: CloudCLI runs every Claude session with one login)</span></span></label>
      </fieldset>

      <div className="field">
        <span className="label">Limits and approvals</span>
        <div className="field-row">
          <label htmlFor="max-workers">Workers running at once</label>
          <input id="max-workers" className="input" type="number" min={1} max={8} value={maxWorkers} onChange={(event) => setMaxWorkers(Math.max(1, Math.min(8, Number(event.target.value) || 1)))} />
        </div>
        <label className="toggle muted"><input type="checkbox" checked disabled /><span>Move to Needs you before pushing or opening a PR <span className="small">(always on)</span></span></label>
        <label className="toggle muted"><input type="checkbox" checked disabled /><span>Move to Needs you before anything leaves this machine (uploads, posts, emails) <span className="small">(always on)</span></span></label>
        <label className="toggle">
          <input type="checkbox" checked={autoBuild} onChange={(event) => setAutoBuild(event.target.checked)} />
          <span>Start building as soon as I approve a spec <span className="muted small">· otherwise an approved spec waits in Draft until you move it to Ready</span></span>
        </label>
      </div>

      <div className="field">
        <span className="label">Upload scripts Codex may ask to run</span>
        <span className="hint">Codex can only ask to run git push, gh pr create, and these scripts. Each run still waits for your approval.</span>
        <div className="roots">
          {scripts.map((entry) => (
            <div key={entry} className="root-row">
              <span className="mono">{entry}</span>
              <button type="button" className="btn btn-ghost btn-small" onClick={() => setScripts(scripts.filter((other) => other !== entry))}>Remove</button>
            </div>
          ))}
        </div>
        <div className="field-row">
          <label htmlFor="new-script" className="visually-hidden">Script to add</label>
          <input id="new-script" className="input input-wide mono" placeholder="scripts/upload.sh" value={newScript} onChange={(event) => setNewScript(event.target.value)} />
          <button type="button" className="btn btn-secondary btn-small" disabled={!newScript.trim()}
            onClick={() => { setScripts([...scripts, newScript.trim()]); setNewScript(''); }}>Add</button>
        </div>
      </div>

      <div className="field">
        <span className="label">Archive</span>
        <span className="hint">Hides this board and its orchestrator. Its cards and history stay; the project folder isn’t touched.</span>
        <div>
          <button type="button" className="btn btn-secondary btn-small danger-btn" disabled={busy}
            onClick={() => {
              if (window.confirm(`Archive ${board.name}?`)) {
                api.archiveBoard(board.id).then(onArchived, (failure: unknown) => setError(errorMessage(failure)));
              }
            }}>
            Archive this board
          </button>
        </div>
      </div>
    </section>
  );
}
