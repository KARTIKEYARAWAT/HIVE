import type { JSX } from "react";
import type { PlannedCapability } from "../../contracts/messages.js";

interface CapabilitiesListProps {
  readonly capabilities: readonly PlannedCapability[];
}

export function CapabilitiesList({ capabilities }: CapabilitiesListProps): JSX.Element {
  return (
    <section
      aria-labelledby="architecture-heading"
      className="rounded border border-hive-border bg-hive-surface p-3"
    >
      <h2 id="architecture-heading" className="text-xs font-semibold uppercase tracking-wider text-hive-muted">
        Architecture Modules
      </h2>

      {capabilities.length === 0 ? (
        <p className="mt-2 text-xs text-hive-muted">No module metadata received yet.</p>
      ) : (
        <ul className="mt-2 space-y-2">
          {capabilities.map((cap) => (
            <li
              key={cap.id}
              className="rounded border border-hive-border bg-hive-bg p-2"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-hive-fg">{cap.name}</span>
                <span
                  className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium uppercase ${
                    cap.status === "active"
                      ? "bg-hive-accent text-hive-accentFg"
                      : "bg-hive-badgeBg text-hive-badgeFg"
                  }`}
                >
                  {cap.status === "active" ? cap.phase : "Planned"}
                </span>
              </div>
              <p className="mt-1 text-[11px] text-hive-muted">{cap.description}</p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
