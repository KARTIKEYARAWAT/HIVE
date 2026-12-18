import { memo, useState, type JSX } from "react";
import type {
  EvidenceVerificationStatus,
  NavigationSourceReference,
  VerifiedEvidenceRecord,
} from "../../contracts/messages.js";
import { renderHighlightedLine } from "./syntaxHighlight.js";

export interface CodeEvidenceBlockProps {
  readonly evidence: VerifiedEvidenceRecord;
  readonly defaultExpanded?: boolean;
  readonly onNavigate: (reference: NavigationSourceReference) => void;
  readonly onRevalidate?: () => void;
}

const COLLAPSED_MAX_LINES = 24;

const STATUS_BADGE_STYLES: Readonly<Record<EvidenceVerificationStatus, string>> = {
  VERIFIED: "border-emerald-500/40 text-emerald-600 dark:text-emerald-300",
  INFERRED: "border-amber-500/40 text-amber-600 dark:text-amber-300",
  UNVERIFIED: "border-rose-500/40 text-rose-600 dark:text-rose-300",
  STALE: "border-hive-warn text-hive-warn",
};

function toNavRef(evidence: VerifiedEvidenceRecord, lineNumber?: number): NavigationSourceReference {
  const targetLine = lineNumber ?? evidence.startLine;
  return {
    ...(evidence.rootId !== undefined ? { rootId: evidence.rootId } : {}),
    ...(evidence.rootName !== undefined ? { rootName: evidence.rootName } : {}),
    relativePath: evidence.relativePath,
    startLine: targetLine,
    endLine: lineNumber !== undefined ? targetLine : evidence.endLine,
    ...(evidence.startColumn !== undefined ? { startColumn: evidence.startColumn } : {}),
    ...(evidence.endColumn !== undefined ? { endColumn: evidence.endColumn } : {}),
    symbolName: evidence.symbolName,
    symbolKind: evidence.symbolType,
  };
}

export const CodeEvidenceBlock = memo(function CodeEvidenceBlock({
  evidence,
  defaultExpanded = false,
  onNavigate,
  onRevalidate,
}: CodeEvidenceBlockProps): JSX.Element {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [copied, setCopied] = useState(false);

  const rawLines = evidence.excerpt.split(/\r?\n/);
  const isTruncatable = rawLines.length > COLLAPSED_MAX_LINES;
  const visibleLines = expanded ? rawLines : rawLines.slice(0, COLLAPSED_MAX_LINES);
  const highlightedSet = new Set(evidence.highlightedLines ?? [evidence.startLine]);

  const handleCopy = (): void => {
    const clip = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (clip && typeof clip.writeText === "function") {
      void clip.writeText(evidence.excerpt).catch(() => undefined);
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  };

  return (
    <article
      aria-label={`Code evidence ${evidence.relativePath} lines ${evidence.startLine}-${evidence.endLine}`}
      className="rounded border border-hive-border bg-hive-bg text-xs"
    >
      <header className="flex flex-wrap items-center justify-between gap-1.5 border-b border-hive-border bg-hive-surface px-2 py-1.5">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span
            className={`rounded border px-1 py-0 text-[10px] font-semibold ${STATUS_BADGE_STYLES[evidence.status]}`}
            title={evidence.statusReason ?? evidence.status}
          >
            {evidence.status}
          </span>
          <span className="rounded border border-hive-border px-1 py-0 font-mono text-[10px] text-hive-muted">
            {evidence.language}
          </span>
          {evidence.symbolName && (
            <span className="truncate font-semibold text-hive-fg">{evidence.symbolName}</span>
          )}
          <span className="truncate font-mono text-[11px] text-hive-muted">
            {evidence.relativePath}:L{evidence.startLine}-L{evidence.endLine}
          </span>
          {evidence.contentHash && (
            <span className="font-mono text-[10px] text-hive-muted">
              #{evidence.contentHash.slice(0, 7)}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            onClick={handleCopy}
            className="rounded border border-hive-border px-1.5 py-0.5 text-[10px] text-hive-muted hover:text-hive-fg"
          >
            {copied ? "Copied" : "Copy"}
          </button>
          <button
            type="button"
            onClick={() => onNavigate(toNavRef(evidence, evidence.highlightedLines?.[0] ?? evidence.startLine))}
            className="rounded border border-hive-border px-1.5 py-0.5 text-[10px] text-hive-fg hover:border-hive-accent"
          >
            Reveal Line
          </button>
          <button
            type="button"
            onClick={() => onNavigate(toNavRef(evidence))}
            className="rounded border border-hive-accent bg-hive-accent px-1.5 py-0.5 text-[10px] text-white hover:opacity-90"
          >
            Open in VS Code
          </button>
          {isTruncatable && (
            <button
              type="button"
              onClick={() => setExpanded((prev) => !prev)}
              className="rounded border border-hive-border px-1.5 py-0.5 text-[10px] text-hive-muted hover:text-hive-fg"
            >
              {expanded ? "Collapse" : `Expand (${rawLines.length} lines)`}
            </button>
          )}
        </div>
      </header>

      {(evidence.status === "STALE" || evidence.status === "UNVERIFIED") && evidence.statusReason && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-hive-border bg-hive-surface/60 px-2 py-1 text-[11px] text-hive-warn"
        >
          <span>{evidence.statusReason}</span>
          {onRevalidate && (
            <button
              type="button"
              onClick={onRevalidate}
              className="rounded border border-hive-border px-1.5 py-0.5 text-[10px] text-hive-fg hover:border-hive-accent"
            >
              Revalidate
            </button>
          )}
        </div>
      )}

      <div className="overflow-x-auto p-1.5 font-mono text-[11px] leading-5">
        {visibleLines.map((lineText, idx) => {
          const lineNumber = evidence.startLine + idx;
          const isHighlighted = highlightedSet.has(lineNumber);
          return (
            <div
              key={`${evidence.evidenceId}-L${lineNumber}`}
              className={`flex gap-2 px-1 ${isHighlighted ? "bg-hive-accent/15 font-medium" : ""}`}
            >
              <button
                type="button"
                onClick={() => onNavigate(toNavRef(evidence, lineNumber))}
                title={`Jump to line ${lineNumber}`}
                className="w-8 shrink-0 select-none text-right text-[10px] text-hive-muted hover:text-hive-accent"
              >
                {lineNumber}
              </button>
              <code className="whitespace-pre">
                {renderHighlightedLine(lineText, evidence.language)}
              </code>
            </div>
          );
        })}
      </div>
    </article>
  );
});

export function CodeEvidenceSkeleton(): JSX.Element {
  return (
    <div
      aria-label="Loading code evidence"
      className="animate-pulse rounded border border-hive-border bg-hive-surface p-2 text-xs text-hive-muted"
    >
      <div className="h-3 w-48 rounded bg-hive-border/50" />
      <div className="mt-2 h-10 w-full rounded bg-hive-border/30" />
    </div>
  );
}
