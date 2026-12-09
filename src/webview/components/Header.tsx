import type { JSX } from "react";

export type ConnectionState = "connecting" | "connected" | "error";

interface HeaderProps {
  readonly connectionState: ConnectionState;
  readonly version: string | undefined;
}

const CONNECTION_LABELS: Readonly<Record<ConnectionState, string>> = {
  connecting: "Connecting",
  connected: "Connected",
  error: "Bridge Error",
};

const CONNECTION_DOT_CLASSES: Readonly<Record<ConnectionState, string>> = {
  connecting: "bg-hive-warn",
  connected: "bg-hive-success",
  error: "bg-hive-error",
};

export function Header({ connectionState, version }: HeaderProps): JSX.Element {
  return (
    <header className="flex items-center justify-between border-b border-hive-border pb-3">
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <h1 className="text-sm font-semibold tracking-wide text-hive-fg">HIVE 3.0</h1>
          <span className="rounded bg-hive-badgeBg px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider text-hive-badgeFg">
            Local-First
          </span>
        </div>
        <p className="mt-0.5 text-xs text-hive-muted">
          AI Coding Companion{version !== undefined ? ` · v${version}` : ""}
        </p>
      </div>

      <div
        className="flex shrink-0 items-center gap-1.5 rounded border border-hive-border bg-hive-surface px-2 py-1 text-[11px] text-hive-fg"
        aria-label={`Bridge status: ${CONNECTION_LABELS[connectionState]}`}
      >
        <span
          className={`inline-block h-2 w-2 rounded-full ${CONNECTION_DOT_CLASSES[connectionState]}`}
          aria-hidden="true"
        />
        <span>{CONNECTION_LABELS[connectionState]}</span>
      </div>
    </header>
  );
}
