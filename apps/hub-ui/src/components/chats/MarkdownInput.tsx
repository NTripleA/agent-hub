'use client';

/**
 * The composer's text box, with Markdown shown as you type: **bold** looks
 * bold, `code` and fenced blocks get a code background, headings, lists,
 * quotes and links are marked, and the * # ` symbols fade back.
 *
 * It stays a plain textarea (so what you type is exactly what the agent
 * gets, and undo, IME, spellcheck and paste work as usual). A styled copy of
 * the text sits behind it; the textarea's own text is transparent. Styles
 * never change glyph widths (bold is a stroke, italic a synthetic slant,
 * headings keep the size), so the caret always lines up.
 */
import { forwardRef, useImperativeHandle, useRef, type ClipboardEvent, type KeyboardEvent, type ReactNode } from 'react';

type Props = {
  id: string;
  value: string;
  placeholder?: string;
  disabled?: boolean;
  onChange: (value: string) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  onPaste?: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
};

const INLINE = /(`+)([^`\n]+?)\1|(\*\*|__)(?=\S)([^\n]+?)(?<=\S)\3|(?<![\w*])([*_])(?=\S)([^*_\n]+?)(?<=\S)\5(?![\w*])|(\[)([^\]\n]+)(\]\()([^)\s]*)(\))/g;

function inline(text: string, key: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let n = 0;
  for (const match of text.matchAll(INLINE)) {
    const at = match.index ?? 0;
    if (at > last) {
      out.push(text.slice(last, at));
    }
    const k = `${key}-${n++}`;
    if (match[1] !== undefined) {
      out.push(<span key={k} className="mdi-code"><span className="mdi-mark">{match[1]}</span>{match[2]}<span className="mdi-mark">{match[1]}</span></span>);
    } else if (match[3] !== undefined) {
      out.push(<span key={k} className="mdi-bold"><span className="mdi-mark">{match[3]}</span>{inline(match[4]!, k)}<span className="mdi-mark">{match[3]}</span></span>);
    } else if (match[5] !== undefined) {
      out.push(<span key={k} className="mdi-em"><span className="mdi-mark">{match[5]}</span>{match[6]}<span className="mdi-mark">{match[5]}</span></span>);
    } else {
      out.push(
        <span key={k}><span className="mdi-mark">[</span><span className="mdi-link">{match[8]}</span><span className="mdi-mark">{`](${match[10]})`}</span></span>,
      );
    }
    last = at + match[0].length;
  }
  if (last < text.length) {
    out.push(text.slice(last));
  }
  return out;
}

/** The styled copy: one span per line (newlines kept, so wrapping matches the textarea exactly). */
export function highlight(text: string): ReactNode[] {
  const lines = text.split('\n');
  const out: ReactNode[] = [];
  let fence: string | null = null;
  lines.forEach((line, index) => {
    const key = `l${index}`;
    const end = index < lines.length - 1 ? '\n' : '';
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence !== null || fenceMatch) {
      const closing = fence !== null && fenceMatch && line.trim().startsWith(fence);
      const opening = fence === null;
      if (opening) {
        fence = fenceMatch![1]!;
      } else if (closing) {
        fence = null;
      }
      out.push(<span key={key} className={opening || closing ? 'mdi-code-block mdi-mark' : 'mdi-code-block'}>{line}{end}</span>);
      return;
    }
    const heading = /^(#{1,6}\s)(.*)$/.exec(line);
    if (heading) {
      out.push(<span key={key} className="mdi-h"><span className="mdi-mark">{heading[1]}</span>{inline(heading[2]!, key)}{end}</span>);
      return;
    }
    const quote = /^(\s*>\s?)(.*)$/.exec(line);
    if (quote) {
      out.push(<span key={key} className="mdi-quote"><span className="mdi-mark">{quote[1]}</span>{inline(quote[2]!, key)}{end}</span>);
      return;
    }
    const bullet = /^(\s*(?:[-*+]|\d+[.)])\s)(.*)$/.exec(line);
    if (bullet) {
      out.push(<span key={key}><span className="mdi-bullet">{bullet[1]}</span>{inline(bullet[2]!, key)}{end}</span>);
      return;
    }
    if (/^\s*(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/.test(line) || /^\s*\|.*\|\s*$/.test(line)) {
      out.push(<span key={key} className={line.includes('|') ? 'mdi-table' : 'mdi-mark'}>{line}{end}</span>);
      return;
    }
    out.push(<span key={key}>{inline(line, key)}{end}</span>);
  });
  // A trailing newline needs something after it, or the copy is a line shorter than the textarea.
  out.push('​');
  return out;
}

export const MarkdownInput = forwardRef<HTMLTextAreaElement, Props>(function MarkdownInput(props, ref) {
  const area = useRef<HTMLTextAreaElement>(null);
  const mirror = useRef<HTMLDivElement>(null);
  useImperativeHandle(ref, () => area.current!, []);
  return (
    <div className="md-input">
      <div ref={mirror} className="md-mirror" aria-hidden="true">{highlight(props.value)}</div>
      <textarea id={props.id} ref={area} rows={2} value={props.value} placeholder={props.placeholder} disabled={props.disabled} spellCheck
        onChange={(event) => props.onChange(event.target.value)} onKeyDown={props.onKeyDown} onPaste={props.onPaste}
        onScroll={(event) => {
          if (mirror.current) {
            mirror.current.scrollTop = event.currentTarget.scrollTop;
          }
        }} />
    </div>
  );
});
