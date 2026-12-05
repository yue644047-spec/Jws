import type { ReactNode } from 'react';

function renderInline(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)\s]+\))/gu;
  let last = 0;
  let key = 0;
  for (const match of text.matchAll(pattern)) {
    const idx = match.index ?? 0;
    if (idx > last) parts.push(text.slice(last, idx));
    const token = match[0];
    if (token.startsWith('`') && token.endsWith('`')) {
      parts.push(<code key={key++} className="md-inline-code mono">{token.slice(1, -1)}</code>);
    } else if (token.startsWith('**') && token.endsWith('**')) {
      parts.push(<strong key={key++}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith('[')) {
      const m = /^\[([^\]]+)\]\(([^)\s]+)\)$/u.exec(token);
      if (m?.[1] && m[2]) {
        if (/^https?:\/\//iu.test(m[2])) {
          parts.push(
            <a key={key++} className="link-btn" href={m[2]} target="_blank" rel="noreferrer noopener">
              {m[1]}
            </a>,
          );
        } else {
          parts.push(
            <span key={key++} className="md-rel-link" title={m[2]}>
              {m[1]} <code className="md-inline-code mono">{m[2]}</code>
            </span>,
          );
        }
      } else {
        parts.push(token);
      }
    }
    last = idx + token.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

export function MarkdownView({ content }: { content: string }) {
  const lines = content.replace(/\r\n/gu, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let key = 0;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();

    if (trimmed.startsWith('```')) {
      const lang = trimmed.slice(3).trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !(lines[i]?.trim() ?? '').startsWith('```')) {
        codeLines.push(lines[i] ?? '');
        i++;
      }
      i++;
      blocks.push(
        <pre key={key++} className="md-code-block mono" data-lang={lang || undefined}>
          <code>{codeLines.join('\n')}</code>
        </pre>,
      );
      continue;
    }

    if (!trimmed) {
      i++;
      continue;
    }

    if (/^---+$|^\*\*\*+$/u.test(trimmed)) {
      blocks.push(<hr key={key++} className="md-hr" />);
      i++;
      continue;
    }

    const heading = /^(#{1,4})\s+(.+)$/u.exec(trimmed);
    if (heading?.[1] && heading[2]) {
      const level = heading[1].length;
      blocks.push(
        <div key={key++} className={`md-h md-h${level}`}>
          {renderInline(heading[2])}
        </div>,
      );
      i++;
      continue;
    }

    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && (lines[i]?.trim() ?? '').startsWith('>')) {
        quoteLines.push((lines[i]?.trim() ?? '').replace(/^>\s?/u, ''));
        i++;
      }
      blocks.push(
        <blockquote key={key++} className="md-quote">
          {quoteLines.map((q, qi) => (
            <div key={qi}>{renderInline(q)}</div>
          ))}
        </blockquote>,
      );
      continue;
    }

    if (/^[-*+]\s+/u.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/u.test(lines[i]?.trim() ?? '')) {
        items.push((lines[i]?.trim() ?? '').replace(/^[-*+]\s+/u, ''));
        i++;
      }
      blocks.push(
        <ul key={key++} className="md-list">
          {items.map((it, li) => (
            <li key={li}>{renderInline(it)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    if (/^\d+\.\s+/u.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/u.test(lines[i]?.trim() ?? '')) {
        items.push((lines[i]?.trim() ?? '').replace(/^\d+\.\s+/u, ''));
        i++;
      }
      blocks.push(
        <ol key={key++} className="md-list">
          {items.map((it, li) => (
            <li key={li}>{renderInline(it)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    if (trimmed.includes('|') && i + 1 < lines.length && /^\|?[\s:|-]+\|[\s:|-]*$/u.test(lines[i + 1]?.trim() ?? '')) {
      const parseRow = (row: string) =>
        row.replace(/^\|/u, '').replace(/\|$/u, '').split('|').map(c => c.trim());
      const headers = parseRow(trimmed);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && (lines[i]?.includes('|') ?? false)) {
        const r = lines[i]?.trim() ?? '';
        if (!r) break;
        rows.push(parseRow(r));
        i++;
      }
      blocks.push(
        <div key={key++} className="md-table-wrap">
          <table className="crypto-table">
            <thead>
              <tr>{headers.map((h, hi) => <th key={hi}>{renderInline(h)}</th>)}</tr>
            </thead>
            <tbody>
              {rows.map((r, ri) => (
                <tr key={ri}>{r.map((c, ci) => <td key={ci}>{renderInline(c)}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    const paraLines: string[] = [];
    while (
      i < lines.length &&
      (lines[i]?.trim() ?? '') !== '' &&
      !/^(#{1,4}\s+|```|>\s?|[-*+]\s+|\d+\.\s+|---+$|\*\*\*+$)/u.test(lines[i]?.trim() ?? '')
    ) {
      paraLines.push(lines[i]?.trim() ?? '');
      i++;
    }
    blocks.push(
      <p key={key++} className="md-p">
        {renderInline(paraLines.join(' '))}
      </p>,
    );
  }

  return <div className="md-body">{blocks}</div>;
}
