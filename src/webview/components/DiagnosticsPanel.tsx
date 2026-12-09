import type { JSX } from "react";
import type { DiagnosticEvent } from "../../contracts/messages.js";

interface DiagnosticsPanelProps {
  readonly events: readonly DiagnosticEvent[];
  readonly lastError: string | null;
}

export function DiagnosticsPanel({ events, lastError }: DiagnosticsPanelProps): JSX.Element {
  return (
    <section
      aria-labelledby="diagnostics-heading"
      className="rounded border border-hive-border bg-hive-surface p-3"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 id="diagnostics-heading" className="text-xs font-semibold uppercase tracking-wider text-hive-muted">
          Bridge Diagnostics
        </h2>
        <span className="text-[11px] text-hive-muted">{events.length} recent</span>
      </div>

      {lastError !== null && (
        <div
          role="alert"
          className="mt-2 rounded border border-hive-error bg-hive-bg px-2.5 py-1.5 text-xs text-hive-error"
        >
          {lastError}
        </div>
      )}

      {events.length === 0 ? (
        <p className="mt-2 text-xs text-hive-muted">No diagnostic events recorded yet.</p>
      ) : (
        <ul className="mt-2 space-y-1.5">
          {events.map((event) => (
            <li
              key={event.id}
              className="flex items-start justify-between gap-2 border-b border-hive-border pb-1.5 text-[11px] last:border-b-0 last:pb-0"
            >
              <span className="min-w-0 break-words text-hive-fg">
                <span className="mr-1.5 font-mono uppercase text-hive-muted">[{event.source}]</span>
                {event.message}
              </span>
              <span className="shrink-0 font-mono text-[10px] text-hive-muted">
                {event.timestamp.slice(11, 19)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
