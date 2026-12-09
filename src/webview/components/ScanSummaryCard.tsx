import type { JSX } from "react";
import type {
  SupportedLanguage,
  WorkspaceScanSummary,
} from "../../contracts/messages.js";

export interface LiveScanProgress {
  readonly state: WorkspaceScanSummary["state"];
  readonly filesDiscovered: number;
  readonly filesProcessed: number;
  readonly filesExcluded: number;
  readonly currentRoot: string | null;
  readonly message: string;
}

interface ScanSummaryCardProps {
  readonly summary: WorkspaceScanSummary | null;
  readonly liveProgress: LiveScanProgress | null;
  readonly onScan: () => void;
  readonly onCancelScan: () => void;
}

const LANGUAGE_LABELS: Readonly<Record<SupportedLanguage, string>> = {
  typescript: "TypeScript",
  tsx: "TSX",
  javascript: "JavaScript",
  jsx: "JSX",
  python: "Python",
  java: "Java",
};

const LANGUAGE_ORDER: readonly SupportedLanguage[] = [
  "typescript",
  "tsx",
  "javascript",
  "jsx",
  "python",
  "java",
];

export function ScanSummaryCard({
  summary,
  liveProgress,
  onScan,
  onCancelScan,
}: ScanSummaryCardProps): JSX.Element {
  const isScanning = liveProgress?.state === "scanning";
  const activeState = liveProgress?.state ?? summary?.state ?? "idle";

  return (
    <section
      aria-labelledby="scanner-heading"
      className="rounded border border-hive-border bg-hive-surface p-3"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 id="scanner-heading" className="text-xs font-semibold uppercase tracking-wider text-hive-muted">
          Workspace Scanner
        </h2>
        <span className="rounded bg-hive-badgeBg px-1.5 py-0.5 text-[10px] font-medium uppercase text-hive-badgeFg">
          {activeState}
        </span>
      </div>

      {isScanning && liveProgress !== null && (
        <p className="mt-2 text-xs text-hive-muted">
          {liveProgress.message} ({liveProgress.filesProcessed} eligible /{" "}
          {liveProgress.filesDiscovered} discovered)
        </p>
      )}

      {summary === null && !isScanning ? (
        <p className="mt-2 text-xs text-hive-muted">No workspace scan completed yet.</p>
      ) : null}

      {summary !== null && (
        <div className="mt-2 space-y-2.5">
          <div className="grid grid-cols-3 gap-2 text-center">
            <div className="rounded border border-hive-border bg-hive-bg p-1.5">
              <div className="text-sm font-semibold text-hive-fg">{summary.filesProcessed}</div>
              <div className="text-[10px] uppercase text-hive-muted">Eligible</div>
            </div>
            <div className="rounded border border-hive-border bg-hive-bg p-1.5">
              <div className="text-sm font-semibold text-hive-fg">{summary.filesExcluded}</div>
              <div className="text-[10px] uppercase text-hive-muted">Excluded</div>
            </div>
            <div className="rounded border border-hive-border bg-hive-bg p-1.5">
              <div className="text-sm font-semibold text-hive-fg">{summary.durationMs} ms</div>
              <div className="text-[10px] uppercase text-hive-muted">Duration</div>
            </div>
          </div>

          <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-hive-muted">
            <span>
              Discovered: <strong className="font-medium text-hive-fg">{summary.filesDiscovered}</strong>
            </span>
            <span>
              Sensitive skipped:{" "}
              <strong className="font-medium text-hive-fg">{summary.sensitiveExcluded}</strong>
            </span>
            <span>
              Oversized skipped:{" "}
              <strong className="font-medium text-hive-fg">{summary.oversizedExcluded}</strong>
            </span>
            <span>
              Errors: <strong className="font-medium text-hive-fg">{summary.errorCount}</strong>
            </span>
          </div>

          <div className="flex flex-wrap gap-1.5 border-t border-hive-border pt-2">
            {LANGUAGE_ORDER.map((lang) => {
              const count = summary.languageCounts[lang];
              if (count === 0) {
                return null;
              }
              return (
                <span
                  key={lang}
                  className="rounded border border-hive-border bg-hive-bg px-2 py-0.5 text-[11px] text-hive-fg"
                >
                  {LANGUAGE_LABELS[lang]}: <strong>{count}</strong>
                </span>
              );
            })}
          </div>

          {summary.sampleFiles.length > 0 && (
            <ul className="max-h-36 space-y-1 overflow-y-auto border-t border-hive-border pt-2">
              {summary.sampleFiles.map((file) => (
                <li
                  key={`${file.rootName}:${file.relativePath}`}
                  className="flex items-center justify-between gap-2 text-[11px]"
                >
                  <span className="min-w-0 truncate text-hive-fg" title={file.relativePath}>
                    {file.relativePath}
                  </span>
                  <span className="shrink-0 font-mono text-[10px] text-hive-muted">
                    {file.language}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <div className="mt-3 flex flex-wrap gap-1.5 border-t border-hive-border pt-3">
        <button
          type="button"
          onClick={onScan}
          disabled={isScanning}
          className="rounded bg-hive-accent px-2.5 py-1 text-xs font-medium text-hive-accentFg hover:bg-hive-accentHover disabled:opacity-50 focus:outline-none focus:ring-1 focus:ring-hive-accent"
        >
          {isScanning ? "Scanning..." : "Scan Workspace"}
        </button>
        {isScanning && (
          <button
            type="button"
            onClick={onCancelScan}
            className="rounded border border-hive-border bg-hive-bg px-2.5 py-1 text-xs font-medium text-hive-fg hover:border-hive-muted focus:outline-none focus:ring-1 focus:ring-hive-accent"
          >
            Cancel Scan
          </button>
        )}
      </div>
    </section>
  );
}
