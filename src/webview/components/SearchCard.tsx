import { useState, type FormEvent, type JSX } from "react";
import type {
  NavigationOutcome,
  NavigationSourceReference,
  RetrievalEvidenceItem,
  RetrievalSearchResponse,
} from "../../contracts/messages.js";

function fileBasename(relativePath: string): string {
  const parts = relativePath.split("/");
  return parts[parts.length - 1] ?? relativePath;
}

function toNavigationReference(item: RetrievalEvidenceItem): NavigationSourceReference {
  return {
    relativePath: item.relativePath,
    startLine: item.startLine,
    endLine: item.endLine,
    ...(item.rootId !== undefined ? { rootId: item.rootId } : {}),
    ...(item.rootName !== undefined ? { rootName: item.rootName } : {}),
    ...(item.startColumn !== undefined ? { startColumn: item.startColumn } : {}),
    ...(item.endColumn !== undefined ? { endColumn: item.endColumn } : {}),
    symbolName: item.symbolName,
    ...(item.symbolKind !== undefined ? { symbolKind: item.symbolKind } : {}),
  };
}

function detectAmbiguousSymbols(evidence: readonly RetrievalEvidenceItem[]): readonly string[] {
  const counts = new Map<string, Set<string>>();
  for (const item of evidence) {
    if (item.symbolName === null || item.symbolName === "") continue;
    const rootKey = item.rootId ?? item.rootName ?? "";
    const locKey = `${rootKey}:${item.relativePath}:${item.startLine}`;
    const set = counts.get(item.symbolName) ?? new Set<string>();
    set.add(locKey);
    counts.set(item.symbolName, set);
  }
  return Array.from(counts.entries())
    .filter(([, locs]) => locs.size > 1)
    .map(([sym]) => sym);
}

function collectDuplicateRootNames(
  items: readonly { readonly rootId?: string; readonly rootName?: string }[]
): ReadonlySet<string> {
  const idsByName = new Map<string, Set<string>>();
  for (const item of items) {
    if (item.rootName === undefined) continue;
    const ids = idsByName.get(item.rootName) ?? new Set<string>();
    ids.add(item.rootId ?? item.rootName);
    idsByName.set(item.rootName, ids);
  }
  return new Set(
    Array.from(idsByName.entries())
      .filter(([, ids]) => ids.size > 1)
      .map(([name]) => name)
  );
}

function formatRootBadge(
  item: { readonly rootId?: string; readonly rootName?: string },
  duplicateNames: ReadonlySet<string>
): string | null {
  if (item.rootName === undefined) {
    return item.rootId !== undefined ? `[${item.rootId.slice(0, 6)}]` : null;
  }
  if (duplicateNames.has(item.rootName) && item.rootId !== undefined) {
    return `[${item.rootName} · ${item.rootId.slice(0, 6)}]`;
  }
  return `[${item.rootName}]`;
}

interface SearchCardProps {
  readonly searchResult: RetrievalSearchResponse | null;
  readonly isSearching: boolean;
  readonly navigationOutcome: NavigationOutcome | null;
  readonly onSearch: (query: string) => void;
  readonly onNavigate: (reference: NavigationSourceReference) => void;
}

export function SearchCard({
  searchResult,
  isSearching,
  navigationOutcome,
  onSearch,
  onNavigate,
}: SearchCardProps): JSX.Element {
  const [queryText, setQueryText] = useState("");

  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const trimmed = queryText.trim();
    if (trimmed.length > 0) {
      onSearch(trimmed);
    }
  };

  const ambiguousSymbols =
    searchResult !== null ? detectAmbiguousSymbols(searchResult.evidence) : [];
  const duplicateEvidenceRootNames =
    searchResult !== null ? collectDuplicateRootNames(searchResult.evidence) : new Set<string>();
  const duplicateCandidateRootNames =
    navigationOutcome?.candidates !== undefined
      ? collectDuplicateRootNames(navigationOutcome.candidates)
      : new Set<string>();

  return (
    <section
      aria-labelledby="retrieval-heading"
      className="rounded border border-hive-border bg-hive-surface p-3"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 id="retrieval-heading" className="text-xs font-semibold uppercase tracking-wider text-hive-muted">
          Code Retrieval
        </h2>
        {searchResult !== null && (
          <span className="text-[11px] text-hive-muted">
            {searchResult.intent} · {searchResult.totalTokens} tok · {searchResult.durationMs} ms
          </span>
        )}
      </div>

      <form onSubmit={handleSubmit} className="mt-2 flex gap-1.5">
        <input
          type="text"
          value={queryText}
          onChange={(e) => setQueryText(e.target.value)}
          placeholder="Search symbols, paths, imports, or code..."
          aria-label="Code retrieval query"
          className="min-w-0 flex-1 rounded border border-hive-inputBorder bg-hive-inputBg px-2 py-1 text-xs text-hive-inputFg placeholder:text-hive-muted focus:border-hive-accent focus:outline-none"
        />
        <button
          type="submit"
          disabled={isSearching || queryText.trim().length === 0}
          className="rounded bg-hive-accent px-2.5 py-1 text-xs font-medium text-hive-accentFg hover:bg-hive-accentHover disabled:opacity-50 focus:outline-none focus:ring-1 focus:ring-hive-accent"
        >
          {isSearching ? "Searching..." : "Search"}
        </button>
      </form>

      {searchResult !== null && searchResult.insufficientEvidence && (
        <p className="mt-2 rounded border border-hive-warn bg-hive-bg px-2 py-1 text-xs text-hive-warn">
          {searchResult.insufficiencyReason ?? "Insufficient evidence found."}
        </p>
      )}

      {ambiguousSymbols.length > 0 && (
        <p className="mt-2 rounded border border-hive-border bg-hive-bg px-2 py-1 text-[11px] text-hive-muted">
          Multiple matches found for{" "}
          <strong className="font-medium text-hive-fg">{ambiguousSymbols.join(", ")}</strong> — select a result below to open.
        </p>
      )}

      {navigationOutcome !== null && (
        <div
          role={navigationOutcome.ok ? "status" : "alert"}
          className={`mt-2 rounded border px-2 py-1 text-[11px] ${
            navigationOutcome.ok && navigationOutcome.status === "navigated"
              ? "border-hive-border bg-hive-bg text-hive-muted"
              : "border-hive-warn bg-hive-bg text-hive-warn"
          }`}
        >
          <p>{navigationOutcome.message}</p>
          {navigationOutcome.candidates !== undefined && navigationOutcome.candidates.length > 0 && (
            <div className="mt-1 flex flex-wrap gap-1">
              {navigationOutcome.candidates.map((cand) => {
                const candBadge = formatRootBadge(cand, duplicateCandidateRootNames);
                return (
                  <button
                    key={`${cand.rootId ?? cand.rootName ?? ""}:${cand.relativePath}:${cand.startLine}`}
                    type="button"
                    onClick={() => onNavigate(cand)}
                    className="rounded border border-hive-border bg-hive-surface px-1.5 py-0.5 text-[10px] text-hive-fg hover:border-hive-accent"
                  >
                    {candBadge !== null ? `${candBadge} ` : ""}
                    {cand.relativePath}:L{cand.startLine}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {searchResult !== null && searchResult.evidence.length > 0 && (
        <ul className="mt-2 max-h-64 space-y-2 overflow-y-auto">
          {searchResult.evidence.map((item) => {
            const title = item.symbolName ?? fileBasename(item.relativePath);
            const colSuffix = item.startColumn !== undefined ? `:${item.startColumn}` : "";
            const lineLabel = `${item.relativePath}:L${item.startLine}-L${item.endLine}${colSuffix}`;
            const itemBadge = formatRootBadge(item, duplicateEvidenceRootNames);
            return (
              <li
                key={`${item.rootId ?? item.rootName ?? ""}:${item.relativePath}:${item.startLine}-${item.endLine}`}
                className="rounded border border-hive-border bg-hive-bg"
              >
                <button
                  type="button"
                  onClick={() => onNavigate(toNavigationReference(item))}
                  title={`Open ${lineLabel}`}
                  className="block w-full rounded p-2 text-left hover:border-hive-accent hover:bg-hive-surface focus:outline-none focus:ring-1 focus:ring-hive-accent"
                >
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="min-w-0 truncate font-semibold text-hive-fg">
                      {title}
                      {item.symbolKind !== undefined && item.symbolKind !== null && (
                        <span className="ml-1.5 font-normal text-hive-muted">({item.symbolKind})</span>
                      )}
                    </span>
                    <span className="shrink-0 font-mono text-[10px] text-hive-muted">
                      {item.method} ({item.score.toFixed(2)})
                    </span>
                  </div>
                  <div className="mt-0.5 flex items-center justify-between gap-2 text-[11px] text-hive-muted">
                    <span className="min-w-0 truncate" title={lineLabel}>
                      {itemBadge !== null && (
                        <span className="mr-1 font-medium text-hive-fg">{itemBadge}</span>
                      )}
                      {lineLabel}
                    </span>
                    <span className="shrink-0 text-[10px] text-hive-accent">Open</span>
                  </div>
                  <p className="mt-1 truncate text-[10px] text-hive-muted" title={item.rankingExplanation}>
                    {item.rankingExplanation}
                  </p>
                  <pre className="mt-1 max-h-24 overflow-x-auto whitespace-pre-wrap rounded bg-hive-surface p-1.5 font-mono text-[10px] text-hive-fg">
                    {item.snippet}
                  </pre>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
