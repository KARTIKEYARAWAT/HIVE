import type { JSX } from "react";
import type { HiveSettings, WorkspaceStatus } from "../../contracts/messages.js";

interface WorkspaceCardProps {
  readonly status: WorkspaceStatus | null;
  readonly settings: HiveSettings | null;
  readonly lastPingLatency: string | null;
  readonly onRefresh: () => void;
  readonly onPing: () => void;
  readonly onOpenSettings: () => void;
  readonly onShowLogs: () => void;
}

export function WorkspaceCard({
  status,
  settings,
  lastPingLatency,
  onRefresh,
  onPing,
  onOpenSettings,
  onShowLogs,
}: WorkspaceCardProps): JSX.Element {
  return (
    <section
      aria-labelledby="workspace-heading"
      className="rounded border border-hive-border bg-hive-surface p-3"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 id="workspace-heading" className="text-xs font-semibold uppercase tracking-wider text-hive-muted">
          Workspace
        </h2>
        {status !== null && (
          <span className="text-[11px] text-hive-muted">
            {status.folderCount} {status.folderCount === 1 ? "folder" : "folders"}
          </span>
        )}
      </div>

      {status === null ? (
        <p className="mt-2 text-xs text-hive-muted">Waiting for extension host snapshot...</p>
      ) : (
        <div className="mt-2 space-y-2">
          <div>
            <p className="truncate text-sm font-medium text-hive-fg">{status.workspaceName}</p>
            <p className="mt-0.5 text-xs text-hive-muted">{status.phase}</p>
          </div>

          {status.folders.length > 0 && (
            <ul className="space-y-1 border-t border-hive-border pt-2">
              {status.folders.map((folder) => (
                <li key={folder.uri} className="truncate text-xs text-hive-fg" title={folder.uri}>
                  <span className="font-medium">{folder.name}</span>
                  <span className="ml-1.5 text-hive-muted">{folder.uri}</span>
                </li>
              ))}
            </ul>
          )}

          {settings !== null && (
            <div className="flex flex-wrap gap-x-4 gap-y-1 border-t border-hive-border pt-2 text-[11px] text-hive-muted">
              <span>
                Log level: <strong className="font-medium text-hive-fg">{settings.logLevel}</strong>
              </span>
              <span>
                Auto-refresh:{" "}
                <strong className="font-medium text-hive-fg">
                  {settings.autoRefreshOnFocus ? "On" : "Off"}
                </strong>
              </span>
              {lastPingLatency !== null && (
                <span>
                  Last pong: <strong className="font-medium text-hive-fg">{lastPingLatency}</strong>
                </span>
              )}
            </div>
          )}
        </div>
      )}

      <div className="mt-3 flex flex-wrap gap-1.5 border-t border-hive-border pt-3">
        <button
          type="button"
          onClick={onRefresh}
          className="rounded bg-hive-accent px-2.5 py-1 text-xs font-medium text-hive-accentFg hover:bg-hive-accentHover focus:outline-none focus:ring-1 focus:ring-hive-accent"
        >
          Refresh
        </button>
        <button
          type="button"
          onClick={onPing}
          className="rounded border border-hive-border bg-hive-bg px-2.5 py-1 text-xs font-medium text-hive-fg hover:border-hive-muted focus:outline-none focus:ring-1 focus:ring-hive-accent"
        >
          Ping Host
        </button>
        <button
          type="button"
          onClick={onOpenSettings}
          className="rounded border border-hive-border bg-hive-bg px-2.5 py-1 text-xs font-medium text-hive-fg hover:border-hive-muted focus:outline-none focus:ring-1 focus:ring-hive-accent"
        >
          Settings
        </button>
        <button
          type="button"
          onClick={onShowLogs}
          className="rounded border border-hive-border bg-hive-bg px-2.5 py-1 text-xs font-medium text-hive-fg hover:border-hive-muted focus:outline-none focus:ring-1 focus:ring-hive-accent"
        >
          Logs
        </button>
      </div>
    </section>
  );
}
