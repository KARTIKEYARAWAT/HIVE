import { useState, type FormEvent, type JSX } from "react";
import type { RetrievalSearchResponse } from "../../contracts/messages.js";

interface SearchCardProps {
  readonly searchResult: RetrievalSearchResponse | null;
  readonly isSearching: boolean;
  readonly onSearch: (query: string) => void;
}

export function SearchCard({
  searchResult,
  isSearching,
  onSearch,
}: SearchCardProps): JSX.Element {
  const [queryText, setQueryText] = useState("");

  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const trimmed = queryText.trim();
    if (trimmed.length > 0) {
      onSearch(trimmed);
    }
  };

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

      {searchResult !== null && searchResult.evidence.length > 0 && (
        <ul className="mt-2 max-h-60 space-y-2 overflow-y-auto">
          {searchResult.evidence.map((item) => (
            <li
              key={`${item.relativePath}:${item.startLine}-${item.endLine}`}
              className="rounded border border-hive-border bg-hive-bg p-2"
            >
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="min-w-0 truncate font-medium text-hive-fg" title={item.relativePath}>
                  {item.relativePath}:L{item.startLine}-L{item.endLine}
                </span>
                <span className="shrink-0 font-mono text-[10px] text-hive-muted">
                  {item.method} ({item.score.toFixed(2)})
                </span>
              </div>
              {item.symbolName !== null && (
                <div className="mt-0.5 text-[11px] text-hive-muted">
                  Symbol: <strong className="font-medium text-hive-fg">{item.symbolName}</strong>
                </div>
              )}
              <pre className="mt-1 max-h-24 overflow-x-auto whitespace-pre-wrap rounded bg-hive-surface p-1.5 font-mono text-[10px] text-hive-fg">
                {item.snippet}
              </pre>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
