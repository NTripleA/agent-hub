'use client';

/**
 * The composer (design: Chats). Enter sends, Shift+Enter starts a new line,
 * Tab cycles the permission modes. Attach, token meter, clear context
 * (Claude only), schedule, and the agent and model picker sit underneath.
 */
import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from 'react';

import type { Agent, AttachmentRecord, CatalogResponse, Selection } from '@contract';
import { api, errorMessage } from '@/lib/api';
import { AGENT_LABEL, compactNumber, modeLabel, selectionLabel } from '@/lib/chat';
import { Lightbox } from '../Lightbox';
import { MarkdownInput } from './MarkdownInput';
import { AgentGlyph } from './Timeline';
import { Picker } from './Picker';

type Props = {
  catalog: CatalogResponse | null;
  agent: Agent;
  selection: Selection;
  existing: boolean;
  /** No agent switch (the orchestrator). */
  lockAgent?: boolean;
  running: boolean;
  canStop: boolean;
  tokens: { used: number; total: number } | null;
  supportsClear: boolean;
  /** Why sending is off right now (a handoff is pending, an older session…); null when it's on. */
  blocked: string | null;
  onSend: (content: string, attachments: AttachmentRecord[]) => Promise<boolean>;
  onStop: () => Promise<void>;
  onClear: (() => Promise<void>) | null;
  onSchedule: ((content: string, at: Date) => Promise<void>) | null;
  onSelection: (agent: Agent, selection: Selection) => void;
  /** Keeps what you're writing per chat (this device), so switching chats doesn't lose it. */
  draftKey?: string;
};

const DRAFT_PREFIX = 'hub.draft.';

function readDraft(key: string | undefined): { text: string; attachments: AttachmentRecord[] } {
  if (!key || typeof window === 'undefined') {
    return { text: '', attachments: [] };
  }
  try {
    const stored = JSON.parse(localStorage.getItem(DRAFT_PREFIX + key) ?? 'null') as { text?: unknown; attachments?: unknown } | null;
    return { text: typeof stored?.text === 'string' ? stored.text : '', attachments: Array.isArray(stored?.attachments) ? stored.attachments as AttachmentRecord[] : [] };
  } catch {
    return { text: '', attachments: [] };
  }
}

function localInputValue(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function Composer(props: Props) {
  const { catalog, agent, selection, running, tokens, blocked } = props;
  const [text, setText] = useState(() => readDraft(props.draftKey).text);
  const [attachments, setAttachments] = useState<AttachmentRecord[]>(() => readDraft(props.draftKey).attachments);
  // Saved as you type; an empty box removes the draft.
  useEffect(() => {
    if (!props.draftKey) {
      return;
    }
    if (text.trim() || attachments.length) {
      localStorage.setItem(DRAFT_PREFIX + props.draftKey, JSON.stringify({ text, attachments, savedAt: Date.now() }));
    } else {
      localStorage.removeItem(DRAFT_PREFIX + props.draftKey);
    }
  }, [props.draftKey, text, attachments]);
  const [uploading, setUploading] = useState(0);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [when, setWhen] = useState(() => localInputValue(new Date(Date.now() + 3_600_000)));
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [viewing, setViewing] = useState<string | null>(null);
  const scheduleBox = useRef<HTMLDivElement>(null);
  /** Thumbnails for attached pictures, by stored path (local object URLs, freed when removed or sent). */
  const [previews, setPreviews] = useState<Record<string, string>>({});
  const fileInput = useRef<HTMLInputElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);

  const modes = catalog?.agents.find((entry) => entry.agent === agent)?.permissionModes ?? [];
  // While the agent works you can still send: Claude takes it into its turn, Codex gets it when the run ends.
  const hasContent = text.trim().length > 0 || attachments.length > 0;
  const canSend = !blocked && !sending && uploading === 0 && hasContent;
  const whileWorking = agent === 'claude' ? 'Claude reads it at its next step' : 'sent when Codex finishes';

  // The latest text, files and send handler, for a send that waits on the one before it.
  const latest = useRef({ text, attachments, onSend: props.onSend, blocked, uploading });
  latest.current = { text, attachments, onSend: props.onSend, blocked, uploading };
  const inFlight = useRef(false);
  const again = useRef(false);

  const submit = async (): Promise<void> => {
    if (inFlight.current) {
      // Enter while the previous message is still on its way: send this one right after it.
      again.current = true;
      return;
    }
    const { text: sentText, attachments: sentFiles, onSend, blocked: isBlocked, uploading: pending } = latest.current;
    if (isBlocked || pending > 0 || !(sentText.trim().length > 0 || sentFiles.length > 0)) {
      return;
    }
    inFlight.current = true;
    setSending(true);
    setError(null);
    try {
      if (await onSend(sentText, sentFiles)) {
        // Only what was sent: anything typed or attached while it was on its way stays.
        const rest = (current: string) => (current === sentText ? '' : current.startsWith(sentText) ? current.slice(sentText.length).replace(/^\s+/, '') : current);
        latest.current = { ...latest.current, text: rest(latest.current.text), attachments: latest.current.attachments.filter((file) => !sentFiles.includes(file)) };
        setText(rest);
        setAttachments((current) => current.filter((file) => !sentFiles.includes(file)));
        for (const file of sentFiles) {
          dropPreviews(file.path);
        }
      }
    } catch (failure) {
      again.current = false;
      setError(errorMessage(failure));
    } finally {
      inFlight.current = false;
      setSending(false);
      area.current?.focus();
      if (again.current) {
        again.current = false;
        // After React has applied the text typed meanwhile.
        setTimeout(() => void submit(), 0);
      }
    }
  };

  const cycleMode = () => {
    if (modes.length < 2) {
      return;
    }
    const index = modes.findIndex((mode) => mode.value === selection.permissionMode);
    props.onSelection(agent, { ...selection, permissionMode: modes[(index + 1) % modes.length]!.value });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void submit();
    } else if (event.key === 'Tab' && !event.shiftKey && modes.length > 1) {
      event.preventDefault();
      cycleMode();
    }
  };

  const previewsRef = useRef(previews);
  previewsRef.current = previews;
  useEffect(() => () => Object.values(previewsRef.current).forEach((url) => URL.revokeObjectURL(url)), []);
  const dropPreviews = (path?: string) => {
    setPreviews((current) => {
      const next = { ...current };
      for (const key of path === undefined ? Object.keys(current) : [path]) {
        if (next[key]) {
          URL.revokeObjectURL(next[key]);
          delete next[key];
        }
      }
      return next;
    });
  };

  const addFiles = async (files: FileList | File[] | null) => {
    if (!files) {
      return;
    }
    setError(null);
    for (const file of Array.from(files)) {
      if (file.size > 10 * 1024 * 1024) {
        setError(`${file.name} is over 10 MB, CloudCLI's limit for attachments.`);
        continue;
      }
      setUploading((count) => count + 1);
      try {
        const stored = await api.upload(file);
        setAttachments((current) => [...current, stored]);
        if (file.type.startsWith('image/')) {
          setPreviews((current) => ({ ...current, [stored.path]: URL.createObjectURL(file) }));
        }
      } catch (failure) {
        setError(`${file.name}: ${errorMessage(failure)}`);
      } finally {
        setUploading((count) => count - 1);
      }
    }
    if (fileInput.current) {
      fileInput.current.value = '';
    }
  };

  /** Pictures (or files) pasted from the clipboard: a screenshot, an image copied in a browser. Text pastes as usual. */
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData.files);
    if (files.length === 0 || blocked) {
      return;
    }
    if (!event.clipboardData.getData('text/plain')) {
      event.preventDefault();
    }
    const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');
    void addFiles(files.map((file, index) => (file.name && file.name !== 'image.png'
      ? file : new File([file], `pasted-${stamp}${files.length > 1 ? `-${index + 1}` : ''}.${file.type.split('/')[1] || 'png'}`, { type: file.type }))));
  };

  const hasFiles = (event: DragEvent) => Array.from(event.dataTransfer.types).includes('Files');

  // The schedule popup closes on a click outside it or Escape, like the picker.
  useEffect(() => {
    if (!scheduleOpen) {
      return undefined;
    }
    const onDown = (event: PointerEvent) => {
      const target = event.target as Element;
      if (!scheduleBox.current?.contains(target) && !target.closest('[data-popup-toggle="schedule"]')) {
        setScheduleOpen(false);
      }
    };
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        setScheduleOpen(false);
      }
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [scheduleOpen]);

  const schedule = async () => {
    if (!props.onSchedule || !text.trim()) {
      setError('Write the message to schedule first.');
      return;
    }
    const at = new Date(when);
    if (Number.isNaN(at.getTime()) || at.getTime() <= Date.now()) {
      setError('Pick a time in the future.');
      return;
    }
    setSending(true);
    setError(null);
    try {
      await props.onSchedule(text, at);
      setText('');
      setScheduleOpen(false);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setSending(false);
    }
  };

  const meter = tokens
    ? agent === 'claude'
      ? { text: compactNumber(tokens.used), title: `${tokens.used.toLocaleString()} of ${tokens.total.toLocaleString()} tokens of context in use` }
      : { text: '—', title: `Codex reports a running total, not the context in use: ${tokens.used.toLocaleString()} tokens this session` }
    : null;

  return (
    <div className="composer-wrap">
      {pickerOpen && catalog ? (
        <Picker catalog={catalog} agent={agent} selection={selection} existing={props.existing} lockAgent={props.lockAgent ?? false}
          onClose={() => setPickerOpen(false)}
          onApply={(nextAgent, nextSelection) => {
            setPickerOpen(false);
            props.onSelection(nextAgent, nextSelection);
          }} />
      ) : null}
      {scheduleOpen ? (
        <div role="dialog" aria-label="Schedule this message" className="picker schedule" ref={scheduleBox}>
          <label className="label" htmlFor="schedule-at">Send this message at</label>
          <input id="schedule-at" type="datetime-local" className="input input-wide" value={when} min={localInputValue(new Date())} onChange={(event) => setWhen(event.target.value)} />
          <p className="hint">CloudCLI sends it then, even if this page is closed. If the agent is busy at that time, it waits for the run to end.</p>
          <div className="buttons">
            <button type="button" className="btn btn-primary btn-small" disabled={sending} onClick={() => void schedule()}>Schedule</button>
            <button type="button" className="btn btn-ghost btn-small" onClick={() => setScheduleOpen(false)}>Cancel</button>
          </div>
        </div>
      ) : null}

      <form className={`composer${dragging ? ' dragging' : ''}`} onSubmit={(event) => { event.preventDefault(); void submit(); }}
        onDragOver={(event) => {
          if (hasFiles(event) && !blocked) {
            event.preventDefault();
            setDragging(true);
          }
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            setDragging(false);
          }
        }}
        onDrop={(event) => {
          if (hasFiles(event)) {
            event.preventDefault();
            setDragging(false);
            if (!blocked) {
              void addFiles(event.dataTransfer.files);
            }
          }
        }}>
        <label htmlFor="thread-msg" className="visually-hidden">Message {AGENT_LABEL[agent]}</label>
        {attachments.length > 0 || uploading > 0 ? (
          <div className="attachments">
            {attachments.map((file, index) => (
              <span key={file.path} className={`attachment${previews[file.path] ?? file.previewUrl ? ' has-thumb' : ''}`}>
                {previews[file.path] ?? file.previewUrl ? (
                  <button type="button" className="attachment-open" aria-label={`Preview ${file.name}`} onClick={() => setViewing((previews[file.path] ?? file.previewUrl)!)}>
                    <img src={previews[file.path] ?? file.previewUrl} alt="" className="attachment-thumb" />
                  </button>
                ) : null}
                <span className="attachment-name">{file.name}</span>
                <button type="button" aria-label={`Remove ${file.name}`} onClick={() => {
                  setAttachments(attachments.filter((_, other) => other !== index));
                  dropPreviews(file.path);
                }}>×</button>
              </span>
            ))}
            {uploading > 0 ? <span className="attachment muted">Uploading…</span> : null}
          </div>
        ) : null}
        <MarkdownInput id="thread-msg" ref={area} value={text} onChange={setText} onKeyDown={onKeyDown} onPaste={onPaste}
          placeholder={blocked ?? (running ? `${AGENT_LABEL[agent]} is working… type to add a message (${whileWorking})` : `Message ${AGENT_LABEL[agent]}`)}
          disabled={Boolean(blocked)} />
        <div className="composer-bar">
          <input ref={fileInput} type="file" multiple hidden onChange={(event) => void addFiles(event.target.files)} />
          <button type="button" className="tool-btn" aria-label="Attach file" title="Attach file" disabled={Boolean(blocked)} onClick={() => fileInput.current?.click()}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><path d="M20 11l-8.5 8.5a5 5 0 0 1-7-7L13 4a3.5 3.5 0 0 1 5 5l-8.5 8.5a2 2 0 0 1-3-3L14 7" /></svg>
          </button>
          {meter ? (
            <span className="meter" title={meter.title}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2" aria-hidden="true"><path d="M3 12h4l3-7 4 14 3-7h4" /></svg>
              {meter.text} <span className="muted">{agent === 'claude' ? 'tokens' : 'context'}</span>
            </span>
          ) : null}
          {props.onClear ? (
            <button type="button" className="tool-btn" aria-label="Clear context" title="Clear context: the next message starts fresh; history stays"
              disabled={running || Boolean(blocked)}
              onClick={() => {
                if (window.confirm('Clear the context? Claude keeps the history on screen but remembers nothing before your next message.')) {
                  void props.onClear?.().catch((failure: unknown) => setError(errorMessage(failure)));
                }
              }}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><path d="M16 4l5 5-9 9H7l-3-3z" /><path d="M10 20h10" /></svg>
            </button>
          ) : null}
          <span className="spacer" />
          {props.onSchedule ? (
            <button type="button" className="tool-btn bordered" aria-label="Schedule this message" title="Schedule this message" aria-expanded={scheduleOpen} data-popup-toggle="schedule"
              disabled={Boolean(blocked)} onClick={() => { setPickerOpen(false); setScheduleOpen(!scheduleOpen); }}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><circle cx="12" cy="12" r="8" /><path d="M12 8v4l3 2" /></svg>
            </button>
          ) : null}
          <button type="button" className="select-btn" aria-expanded={pickerOpen} aria-haspopup="dialog" data-popup-toggle="picker" disabled={!catalog || Boolean(blocked)}
            onClick={() => { setScheduleOpen(false); setPickerOpen(!pickerOpen); }}>
            <AgentGlyph agent={agent} />
            <span className="select-label">{selectionLabel(agent, selection, catalog)}</span>
          </button>
          <button type="button" className="mode-btn" title={modes.length > 1 ? 'Change mode (Tab)' : modes[0]?.description} disabled={modes.length < 2 || Boolean(blocked)} onClick={cycleMode}>
            {modeLabel(agent, selection.permissionMode, catalog)}
          </button>
          {running && hasContent ? (
            <button type="submit" className="send" aria-label="Send while it works" title={`Send while it works: ${whileWorking}`} disabled={!canSend}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M4 12l16-8-6 16-2-7z" /></svg>
            </button>
          ) : null}
          {running && props.canStop ? (
            <button type="button" className="send stop" aria-label="Stop" title="Stop" onClick={() => void props.onStop().catch((failure: unknown) => setError(errorMessage(failure)))}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2" /></svg>
            </button>
          ) : running && hasContent ? null : (
            <button type="submit" className="send" aria-label="Send" disabled={!canSend}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M4 12l16-8-6 16-2-7z" /></svg>
            </button>
          )}
        </div>
        <div className="composer-hint">Enter to send · Shift+Enter for a new line{modes.length > 1 ? ' · Tab to change modes' : ''} · Paste or drop images</div>
      </form>
      {error ? <p className="form-error" role="alert">{error}</p> : null}
      {viewing ? <Lightbox url={viewing} alt="Attached picture, full size" onClose={() => setViewing(null)} /> : null}
    </div>
  );
}
