import React from "react";

/**
 * Безопасный рендерер Markdown-отчёта без dangerouslySetInnerHTML (защита от XSS).
 * Подсвечивает 6 разделов отчёта, кликабельные проверенные ссылки и плашки
 * разоблачённых непрочитанных ссылок [⚠️ НЕПРОВЕРЕНО: ...].
 */

interface SectionBlock {
  heading: string | null;
  lines: string[];
}

function splitIntoSections(markdown: string): SectionBlock[] {
  const lines = markdown.split(/\r?\n/);
  const blocks: SectionBlock[] = [];
  let current: SectionBlock = { heading: null, lines: [] };

  for (const line of lines) {
    if (/^##\s+/.test(line)) {
      if (current.heading !== null || current.lines.some((l) => l.trim())) {
        blocks.push(current);
      }
      current = { heading: line.replace(/^##\s+/, "").trim(), lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  if (current.heading !== null || current.lines.some((l) => l.trim())) {
    blocks.push(current);
  }
  return blocks;
}

function isSafeHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function renderInlineTokens(text: string): React.ReactNode[] {
  const tokenRegex =
    /(\[⚠️ НЕПРОВЕРЕНО:[^\]]+\]|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|\*\*([^*]+)\*\*|`([^`]+)`)/g;

  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  let keyCounter = 0;

  for (const match of text.matchAll(tokenRegex)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      nodes.push(text.slice(lastIndex, idx));
    }

    const full = match[0];
    if (full.startsWith("[⚠️ НЕПРОВЕРЕНО:")) {
      nodes.push(
        <span
          key={`unv-${keyCounter++}`}
          className="unverified-badge"
          data-testid="unverified-badge"
        >
          {full}
        </span>
      );
    } else if (match[2] && match[3]) {
      const label = match[2];
      const url = match[3];
      if (isSafeHttpUrl(url)) {
        nodes.push(
          <a
            key={`lnk-${keyCounter++}`}
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            className="verified-link"
          >
            {label} ↗
          </a>
        );
      } else {
        nodes.push(label);
      }
    } else if (match[4]) {
      nodes.push(<strong key={`b-${keyCounter++}`}>{match[4]}</strong>);
    } else if (match[5]) {
      nodes.push(<code key={`c-${keyCounter++}`}>{match[5]}</code>);
    }

    lastIndex = idx + full.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes;
}

function renderLines(lines: string[]): React.ReactNode[] {
  const elements: React.ReactNode[] = [];
  let bulletBuffer: string[] = [];
  let orderedBuffer: string[] = [];
  let keySeq = 0;

  const flushLists = () => {
    if (bulletBuffer.length > 0) {
      elements.push(
        <ul key={`ul-${keySeq++}`}>
          {bulletBuffer.map((item, i) => (
            <li key={i}>{renderInlineTokens(item)}</li>
          ))}
        </ul>
      );
      bulletBuffer = [];
    }
    if (orderedBuffer.length > 0) {
      elements.push(
        <ol key={`ol-${keySeq++}`}>
          {orderedBuffer.map((item, i) => (
            <li key={i}>{renderInlineTokens(item)}</li>
          ))}
        </ol>
      );
      orderedBuffer = [];
    }
  };

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) {
      flushLists();
      continue;
    }

    if (/^###\s+/.test(trimmed)) {
      flushLists();
      elements.push(
        <h3 key={`h3-${keySeq++}`}>{trimmed.replace(/^###\s+/, "")}</h3>
      );
      continue;
    }

    if (/^[-*]\s+/.test(trimmed)) {
      if (orderedBuffer.length > 0) flushLists();
      bulletBuffer.push(trimmed.replace(/^[-*]\s+/, ""));
      continue;
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      if (bulletBuffer.length > 0) flushLists();
      orderedBuffer.push(trimmed.replace(/^\d+\.\s+/, ""));
      continue;
    }

    flushLists();
    elements.push(<p key={`p-${keySeq++}`}>{renderInlineTokens(trimmed)}</p>);
  }

  flushLists();
  return elements;
}

export function MarkdownReport({ markdown }: { markdown: string }) {
  const sections = splitIntoSections(markdown);

  return (
    <div className="report-sections" data-testid="report-markdown">
      {sections.map((sec, idx) => (
        <div key={idx} className="report-section-box">
          {sec.heading && <h2>{sec.heading}</h2>}
          {renderLines(sec.lines)}
        </div>
      ))}
    </div>
  );
}
