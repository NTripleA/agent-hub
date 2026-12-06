'use client';

/**
 * The chat import folders: Chats lists sessions from these folders and
 * everything inside them (all folders when none are chosen). Used in
 * Settings and in the Chats sidebar's "Choose folders" panel.
 */
import { useState } from 'react';

export function ImportFolders({ roots, suggestions = [], busy, onChange }: {
  roots: string[];
  /** Folders the list already knows, offered while typing. */
  suggestions?: string[];
  busy: boolean;
  onChange: (roots: string[]) => void;
}) {
  const [draft, setDraft] = useState('');
  const offered = suggestions.filter((folder) => !roots.includes(folder));
  return (
    <div className="import-folders">
      {roots.length === 0 ? (
        <p className="muted small" data-testid="roots-empty">All folders (the default)</p>
      ) : (
        <div className="roots">
          {roots.map((root) => (
            <div key={root} className="root-row">
              <span className="mono">{root}</span>
              <button type="button" className="btn btn-ghost btn-small" disabled={busy} onClick={() => onChange(roots.filter((other) => other !== root))}>
                Remove
              </button>
            </div>
          ))}
        </div>
      )}
      <form className="field-row" onSubmit={(event) => {
        event.preventDefault();
        const value = draft.trim();
        if (value) {
          onChange([...roots, value]);
          setDraft('');
        }
      }}>
        <label htmlFor="new-root" className="visually-hidden">Folder to add</label>
        <input id="new-root" className="input input-wide mono" placeholder="~/My Projects" list={offered.length ? 'known-folders' : undefined}
          value={draft} onChange={(event) => setDraft(event.target.value)} />
        {offered.length ? <datalist id="known-folders">{offered.map((folder) => <option key={folder} value={folder} />)}</datalist> : null}
        <button type="submit" className="btn btn-secondary" disabled={busy || !draft.trim()}>Add</button>
      </form>
    </div>
  );
}
