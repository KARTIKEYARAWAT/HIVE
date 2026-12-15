import { useState, type FormEvent, type JSX } from "react";
import type {
  AgentInvestigationState,
  InvestigationMode,
  NavigationSourceReference,
} from "../../contracts/messages.js";

export interface AgentCardProps {
  readonly state: AgentInvestigationState | null;
  readonly onInvestigate: (query: string, mode: InvestigationMode) => void;
  readonly onCancel: (runId?: string) => void;
  readonly onNavigate: (reference: NavigationSourceReference) => void;
}

export function AgentCard({
  state,
  onInvestigate,
  onCancel,
  onNavigate,
}: AgentCardProps): JSX.Element {
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<InvestigationMode>("investigate");
  const isRunning = state?.status === "running";

  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const trimmed = query.trim();
    if (trimmed.length === 0 || isRunning) {
      return;
    }
    onInvestigate(trimmed, mode);
  };

  return (
    <section
      aria-label="Code Investigation"
      className="rounded border border-hive-border bg-hive-surface p-3"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-hive-muted">
          Investigation &amp; Agent
        </h2>
        {state && (
          <span className="rounded border border-hive-border px-1.5 py-0.5 text-[11px] text-hive-muted">
            {state.status} · {state.durationMs} ms
          </span>
        )}
      </div>

      <form onSubmit={handleSubmit} className="flex flex-col gap-2">
        <div className="flex flex-wrap gap-1.5">
          {(["search", "explain", "investigate"] as const).map((option) => (
            <button
              key={option}
              type="button"
              disabled={isRunning}
              onClick={() => setMode(option)}
              className={`rounded border px-2 py-0.5 text-[11px] ${
                mode === option
                  ? "border-hive-accent bg-hive-accent text-white"
                  : "border-hive-border text-hive-muted hover:text-hive-fg"
              }`}
            >
              {option === "search"
                ? "Search (0 LLM)"
                : option === "explain"
                  ? "Explain (1 call)"
                  : "Trace Flow (ADK)"}
            </button>
          ))}
        </div>

        <div className="flex gap-1.5">
          <input
            type="text"
            aria-label="Investigation query"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Trace UI action to backend service or explain symbol..."
            className="min-w-0 flex-1 rounded border border-hive-border bg-transparent px-2 py-1 text-xs text-hive-fg focus:outline-none"
          />
          {isRunning ? (
            <button
              type="button"
              onClick={() => onCancel(state?.runId)}
              className="rounded border border-hive-border px-2.5 py-1 text-xs text-hive-fg hover:opacity-90"
            >
              Cancel
            </button>
          ) : (
            <button
              type="submit"
              disabled={query.trim().length === 0}
              className="rounded bg-hive-accent px-2.5 py-1 text-xs font-medium text-white disabled:opacity-50"
            >
              Run
            </button>
          )}
        </div>
      </form>

      {state && (
        <div className="mt-3 flex flex-col gap-2 border-t border-hive-border pt-2">
          {state.steps.length > 0 && (
            <ul aria-label="Execution trace" className="flex flex-col gap-1">
              {state.steps.map((step) => (
                <li
                  key={step.id}
                  className="flex items-center justify-between gap-2 text-[11px] text-hive-muted"
                >
                  <span className="truncate font-mono">
                    [{step.status}] {step.name}: {step.summary}
                  </span>
                  {step.durationMs !== undefined && (
                    <span className="shrink-0">{step.durationMs}ms</span>
                  )}
                </li>
              ))}
            </ul>
          )}

          {state.errorMessage && (
            <p role="alert" className="rounded border border-hive-border p-2 text-xs text-hive-fg">
              {state.errorMessage}
            </p>
          )}

          {state.modelText && (
            <pre className="whitespace-pre-wrap rounded border border-hive-border bg-black/10 p-2 text-xs text-hive-fg">
              {state.modelText}
            </pre>
          )}

          {state.evidence.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {state.evidence.slice(0, 6).map((item, index) => (
                <button
                  key={`${item.relativePath}:${item.startLine}:${index}`}
                  type="button"
                  onClick={() =>
                    onNavigate({
                      ...(item.rootId !== undefined ? { rootId: item.rootId } : {}),
                      ...(item.rootName !== undefined ? { rootName: item.rootName } : {}),
                      relativePath: item.relativePath,
                      startLine: item.startLine,
                      endLine: item.endLine,
                      symbolName: item.symbolName,
                    })
                  }
                  className="rounded border border-hive-border px-1.5 py-0.5 font-mono text-[11px] text-hive-fg hover:border-hive-accent"
                >
                  {item.relativePath}:L{item.startLine}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
