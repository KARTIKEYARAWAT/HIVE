import { memo, type JSX } from "react";
import type {
  ExecutionFlowNodeItem,
  NavigationSourceReference,
} from "../../contracts/messages.js";

export interface ExecutionFlowTraceProps {
  readonly nodes: readonly ExecutionFlowNodeItem[];
  readonly onNavigate: (reference: NavigationSourceReference) => void;
}

export const ExecutionFlowTrace = memo(function ExecutionFlowTrace({
  nodes,
  onNavigate,
}: ExecutionFlowTraceProps): JSX.Element | null {
  if (nodes.length === 0) {
    return null;
  }

  return (
    <ol
      aria-label="Execution path trace"
      className="flex flex-col items-start gap-0.5 rounded border border-hive-border bg-hive-bg p-2 text-xs"
    >
      {nodes.map((node, index) => {
        const ref = node.sourceRef;
        return (
          <li key={node.nodeId} className="flex w-full flex-col items-start">
            <div className="flex w-full flex-wrap items-center justify-between gap-2 rounded border border-hive-border bg-hive-surface px-2 py-1">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="rounded border border-hive-border px-1 text-[10px] font-mono text-hive-muted">
                  {node.layer}
                </span>
                {ref ? (
                  <button
                    type="button"
                    onClick={() => onNavigate(ref)}
                    className="truncate text-left font-medium text-hive-fg hover:text-hive-accent hover:underline"
                    title={`Open ${ref.relativePath}:L${ref.startLine}`}
                  >
                    {node.label}
                  </button>
                ) : (
                  <span className="truncate font-medium text-hive-warn">{node.label}</span>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {ref && (
                  <button
                    type="button"
                    onClick={() => onNavigate(ref)}
                    className="font-mono text-[10px] text-hive-muted hover:text-hive-accent hover:underline"
                  >
                    {ref.relativePath}:L{ref.startLine}
                  </button>
                )}
                <span className="rounded border border-hive-border px-1 text-[10px] text-hive-muted">
                  {node.status}
                </span>
              </div>
            </div>

            {index < nodes.length - 1 && (
              <div className="ml-4 flex items-center gap-1.5 py-0.5 font-mono text-[10px] text-hive-muted">
                <span>↓</span>
                <span>{node.relationToNext ?? "flows_to"}</span>
              </div>
            )}
          </li>
        );
      })}
    </ol>
  );
});
