/**
 * The Markdown agents write: paragraphs, headings, lists, quotes, fenced code,
 * tables, inline code, bold, italics and links. Built as React elements, never as
 * HTML, so nothing an agent writes can run in the page. Links open only for
 * http(s) and mailto.
 */
import { Fragment, type ReactNode } from 'react';

type Block =
  | { type: 'code'; lang: string; text: string }
  | { type: 'heading'; level: number; text: string }
  | { type: 'list'; ordered: boolean; items: string[] }
  | { type: 'quote'; text: string }
  | { type: 'rule' }
  | { type: 'table'; head: string[]; align: Array<'left' | 'center' | 'right' | null>; rows: string[][] }
  | { type: 'para'; text: string };

const TABLE_RULE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;

/** A row's cells: outer pipes dropped, `\|` kept as a literal pipe. */
function cells(line: string): string[] {
  const inner = line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '');
  return inner.split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, '|'));
}

const isTableStart = (lines: string[], index: number) => lines[index]!.includes('|') && index + 1 < lines.length && TABLE_RULE.test(lines[index + 1]!)
  && lines[index + 1]!.includes('-');

function blocks(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const out: Block[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    const fence = /^\s*(`{3,}|~{3,})\s*([\w+-]*)/.exec(line);
    if (fence) {
      const close = fence[1]!;
      const body: string[] = [];
      index += 1;
      while (index < lines.length && !lines[index]!.trim().startsWith(close)) {
        body.push(lines[index]!);
        index += 1;
      }
      index += 1;
      out.push({ type: 'code', lang: fence[2] ?? '', text: body.join('\n') });
      continue;
    }
    if (!line.trim()) {
      index += 1;
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      out.push({ type: 'heading', level: heading[1]!.length, text: heading[2]! });
      index += 1;
      continue;
    }
    if (/^\s*(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/.test(line)) {
      out.push({ type: 'rule' });
      index += 1;
      continue;
    }
    if (isTableStart(lines, index)) {
      const head = cells(line);
      const align = cells(lines[index + 1]!).map((cell) => (cell.startsWith(':') && cell.endsWith(':') ? 'center' : cell.endsWith(':') ? 'right' : cell.startsWith(':') ? 'left' : null));
      const rows: string[][] = [];
      index += 2;
      while (index < lines.length && lines[index]!.trim() && lines[index]!.includes('|')) {
        rows.push(cells(lines[index]!));
        index += 1;
      }
      out.push({ type: 'table', head, align, rows });
      continue;
    }
    const bullet = /^\s*([-*+]|\d+[.)])\s+/;
    if (bullet.test(line)) {
      const ordered = /^\s*\d/.test(line);
      const items: string[] = [];
      while (index < lines.length && (bullet.test(lines[index]!) || (/^\s{2,}\S/.test(lines[index]!) && items.length > 0))) {
        const current = lines[index]!;
        if (bullet.test(current)) {
          items.push(current.replace(bullet, ''));
        } else {
          items[items.length - 1] += `\n${current.trim()}`;
        }
        index += 1;
      }
      out.push({ type: 'list', ordered, items });
      continue;
    }
    if (/^\s*>/.test(line)) {
      const quoted: string[] = [];
      while (index < lines.length && /^\s*>/.test(lines[index]!)) {
        quoted.push(lines[index]!.replace(/^\s*>\s?/, ''));
        index += 1;
      }
      out.push({ type: 'quote', text: quoted.join('\n') });
      continue;
    }
    const para: string[] = [];
    while (index < lines.length && lines[index]!.trim() && !/^\s*(`{3,}|~{3,})/.test(lines[index]!) && !/^#{1,6}\s/.test(lines[index]!)
      && !(para.length > 0 && bullet.test(lines[index]!)) && !isTableStart(lines, index)) {
      para.push(lines[index]!);
      index += 1;
    }
    out.push({ type: 'para', text: para.join('\n') });
  }
  return out;
}

const SAFE_LINK = /^(https?:|mailto:)/i;

/** Inline spans: `code`, **bold**, *italic* / _italic_, [text](url), and bare https links. */
function inline(text: string, key = 'i'): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(`+)([\s\S]+?)\1|\*\*([\s\S]+?)\*\*|(?<![\w*])\*(?!\s)([^*\n]+?)\*(?!\w)|(?<!\w)_(?!\s)([^_\n]+?)_(?!\w)|\[([^\]\n]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;
  let last = 0;
  let match: RegExpExecArray | null;
  let n = 0;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > last) {
      nodes.push(text.slice(last, match.index));
    }
    const k = `${key}-${n++}`;
    if (match[2] !== undefined) {
      nodes.push(<code key={k} className="md-code">{match[2]}</code>);
    } else if (match[3] !== undefined) {
      nodes.push(<strong key={k}>{inline(match[3], k)}</strong>);
    } else if (match[4] !== undefined || match[5] !== undefined) {
      nodes.push(<em key={k}>{inline((match[4] ?? match[5])!, k)}</em>);
    } else if (match[6] !== undefined) {
      const href = match[7]!;
      nodes.push(SAFE_LINK.test(href)
        ? <a key={k} href={href} target="_blank" rel="noreferrer noopener">{inline(match[6], k)}</a>
        : <Fragment key={k}>{match[6]}</Fragment>);
    } else if (match[8] !== undefined) {
      nodes.push(<a key={k} href={match[8]} target="_blank" rel="noreferrer noopener">{match[8]}</a>);
    }
    last = match.index + match[0].length;
  }
  if (last < text.length) {
    nodes.push(text.slice(last));
  }
  return nodes;
}

function withBreaks(text: string, key: string): ReactNode[] {
  return text.split('\n').flatMap((part, index) => (index === 0 ? inline(part, `${key}-${index}`) : [<br key={`${key}-br${index}`} />, ...inline(part, `${key}-${index}`)]));
}

export function Markdown({ text }: { text: string }) {
  return (
    <div className="md">
      {blocks(text).map((block, index) => {
        const key = `b${index}`;
        switch (block.type) {
          case 'code':
            return <pre key={key} className="code md-pre" data-lang={block.lang || undefined}>{block.text}</pre>;
          case 'heading': {
            const Tag = (`h${Math.min(block.level + 2, 6)}`) as 'h3' | 'h4' | 'h5' | 'h6';
            return <Tag key={key} className="md-h">{inline(block.text, key)}</Tag>;
          }
          case 'list': {
            const Tag = block.ordered ? 'ol' : 'ul';
            return <Tag key={key}>{block.items.map((item, itemIndex) => <li key={itemIndex}>{withBreaks(item, `${key}-${itemIndex}`)}</li>)}</Tag>;
          }
          case 'quote':
            return <blockquote key={key}>{withBreaks(block.text, key)}</blockquote>;
          case 'rule':
            return <hr key={key} />;
          case 'table':
            return (
              <div key={key} className="md-table-wrap">
                <table>
                  <thead><tr>{block.head.map((cell, cellIndex) => <th key={cellIndex} style={{ textAlign: block.align[cellIndex] ?? undefined }}>{inline(cell, `${key}-h${cellIndex}`)}</th>)}</tr></thead>
                  <tbody>
                    {block.rows.map((row, rowIndex) => (
                      <tr key={rowIndex}>
                        {block.head.map((_, cellIndex) => (
                          <td key={cellIndex} style={{ textAlign: block.align[cellIndex] ?? undefined }}>{inline(row[cellIndex] ?? '', `${key}-${rowIndex}-${cellIndex}`)}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          default:
            return <p key={key}>{withBreaks(block.text, key)}</p>;
        }
      })}
    </div>
  );
}
