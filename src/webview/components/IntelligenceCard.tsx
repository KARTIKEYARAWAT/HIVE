import { useState, type JSX } from "react";
import type {
  CallHierarchyResult,
  ChangeImpactResult,
  DependencyGraphResult,
  FeatureTraceResult,
  NavigationSourceReference,
  SelectedCodeAnalysisResult,
  VerifiableAnswerPayload,
} from "../../contracts/messages.js";
import { VerifiableAnswerView } from "./VerifiableAnswerView.js";

export interface IntelligenceCardProps {
  readonly traceResult: FeatureTraceResult | null;
  readonly callHierarchyResult: CallHierarchyResult | null;
  readonly dependencyGraphResult: DependencyGraphResult | null;
  readonly changeImpactResult: ChangeImpactResult | null;
  readonly selectionResult: SelectedCodeAnalysisResult | null;
  readonly verifiableAnswer?: VerifiableAnswerPayload | null;
  readonly onTraceFeature: (query: string) => void;
  readonly onCallHierarchy: (symbolName: string, relativePath?: string) => void;
  readonly onDependencyGraph: (relativePath: string) => void;
  readonly onChangeImpact: (symbolName: string, relativePath?: string) => void;
  readonly onAnalyzeSelection: () => void;
  readonly onVerifiableInvestigate?: (query: string) => void;
  readonly onRevalidateEvidence?: (answer: VerifiableAnswerPayload) => void;
  readonly onNavigate: (reference: NavigationSourceReference) => void;
}

type ActiveAnalysisView = "trace" | "hierarchy" | "impact" | "graph" | "selection" | "verifiable";

export function IntelligenceCard({
  traceResult,
  callHierarchyResult,
  dependencyGraphResult,
  changeImpactResult,
  selectionResult,
  verifiableAnswer = null,
  onTraceFeature,
  onCallHierarchy,
  onDependencyGraph,
  onChangeImpact,
  onAnalyzeSelection,
  onVerifiableInvestigate,
  onRevalidateEvidence,
  onNavigate,
}: IntelligenceCardProps): JSX.Element {
  const [symbolOrQuery, setSymbolOrQuery] = useState("");
  const [filePathInput, setFilePathInput] = useState("");
  const [activeView, setActiveView] = useState<ActiveAnalysisView>("trace");

  const trimmedQuery = symbolOrQuery.trim();
  const trimmedPath = filePathInput.trim();

  const renderRefButton = (
    ref: NavigationSourceReference,
    label?: string
  ): JSX.Element => (
    <button
      type="button"
      onClick={() => onNavigate(ref)}
      className="rounded border border-hive-border px-1.5 py-0.5 text-left text-[11px] text-hive-fg hover:underline"
    >
      {label ?? `${ref.relativePath}:L${ref.startLine}`}
    </button>
  );

  return (
    <section
      aria-label="Codebase Intelligence & Impact"
      className="rounded border border-hive-border bg-hive-surface p-3"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-hive-muted">
          Codebase Intelligence
        </h2>
        <span className="rounded border border-hive-border px-1.5 py-0.5 text-[11px] text-hive-muted">
          Static Graph · 0 LLM
        </span>
      </div>

      <div className="flex flex-col gap-1.5">
        <input
          type="text"
          value={symbolOrQuery}
          onChange={(e) => setSymbolOrQuery(e.target.value)}
          placeholder="Symbol, route (/api/orders), or feature..."
          className="w-full rounded border border-hive-border bg-hive-input p-1.5 text-xs text-hive-fg"
        />
        <input
          type="text"
          value={filePathInput}
          onChange={(e) => setFilePathInput(e.target.value)}
          placeholder="Optional relative file path (e.g. src/orders/controller.ts)"
          className="w-full rounded border border-hive-border bg-hive-input p-1.5 text-xs text-hive-fg"
        />

        <div className="flex flex-wrap gap-1.5">
          <button
            type="button"
            disabled={!trimmedQuery}
            onClick={() => {
              setActiveView("trace");
              onTraceFeature(trimmedQuery);
            }}
            className="rounded border border-hive-border bg-hive-button px-2 py-1 text-[11px] text-hive-button-fg disabled:opacity-50"
          >
            Trace Layers
          </button>
          <button
            type="button"
            disabled={!trimmedQuery}
            onClick={() => {
              setActiveView("hierarchy");
              onCallHierarchy(trimmedQuery, trimmedPath || undefined);
            }}
            className="rounded border border-hive-border px-2 py-1 text-[11px] text-hive-fg disabled:opacity-50"
          >
            Call Hierarchy
          </button>
          <button
            type="button"
            disabled={!trimmedQuery}
            onClick={() => {
              setActiveView("impact");
              onChangeImpact(trimmedQuery, trimmedPath || undefined);
            }}
            className="rounded border border-hive-border px-2 py-1 text-[11px] text-hive-fg disabled:opacity-50"
          >
            Change Impact
          </button>
          <button
            type="button"
            disabled={!trimmedPath}
            onClick={() => {
              setActiveView("graph");
              onDependencyGraph(trimmedPath);
            }}
            className="rounded border border-hive-border px-2 py-1 text-[11px] text-hive-fg disabled:opacity-50"
          >
            Import Graph
          </button>
          <button
            type="button"
            onClick={() => {
              setActiveView("selection");
              onAnalyzeSelection();
            }}
            className="rounded border border-hive-border px-2 py-1 text-[11px] text-hive-fg"
          >
            Analyze Selection
          </button>
          {onVerifiableInvestigate && (
            <button
              type="button"
              disabled={!trimmedQuery}
              onClick={() => {
                setActiveView("verifiable");
                onVerifiableInvestigate(trimmedQuery);
              }}
              className="rounded border border-hive-accent px-2 py-1 text-[11px] text-hive-accent hover:bg-hive-accent hover:text-white disabled:opacity-50"
            >
              Verifiable Answer
            </button>
          )}
        </div>
      </div>

      {activeView === "verifiable" && verifiableAnswer && (
        <div className="mt-2 border-t border-hive-border pt-2">
          <VerifiableAnswerView
            answer={verifiableAnswer}
            onNavigate={onNavigate}
            {...(onRevalidateEvidence ? { onRevalidate: onRevalidateEvidence } : {})}
          />
        </div>
      )}

      {activeView === "trace" && traceResult && (
        <div className="mt-2 space-y-1.5 border-t border-hive-border pt-2 text-xs">
          <div className="font-medium text-hive-fg">
            Layer Trace: {traceResult.query} ({traceResult.hops.length} hops)
          </div>
          {traceResult.hops.map((hop) => (
            <div key={`${hop.stepIndex}-${hop.edgeKind}-${hop.sourceRef.startLine}`} className="rounded border border-hive-border p-1.5 text-[11px]">
              <div className="flex flex-wrap items-center gap-1">
                <span className="font-semibold">
                  {hop.stepIndex}. {hop.fromLayer} -&gt; {hop.toLayer}
                </span>
                <span className="rounded border border-hive-border px-1 text-[10px] text-hive-muted">
                  {hop.certainty}
                </span>
              </div>
              <div className="mt-0.5 text-hive-fg/90">{hop.reason}</div>
              <div className="mt-1 flex flex-wrap items-center gap-1.5">
                {renderRefButton(hop.sourceRef)}
                {hop.targetRef && renderRefButton(hop.targetRef, `Target: ${hop.targetRef.relativePath}:L${hop.targetRef.startLine}`)}
              </div>
            </div>
          ))}
          {traceResult.warnings.length > 0 && (
            <div className="text-[11px] text-hive-muted">{traceResult.warnings.join(" | ")}</div>
          )}
        </div>
      )}

      {activeView === "hierarchy" && callHierarchyResult && (
        <div className="mt-2 space-y-1.5 border-t border-hive-border pt-2 text-xs">
          <div className="font-medium text-hive-fg">
            Call Hierarchy: {callHierarchyResult.targetSymbol} (Callers:{" "}
            {callHierarchyResult.incomingCallers.length}, Callees:{" "}
            {callHierarchyResult.outgoingCallees.length})
          </div>
          {callHierarchyResult.incomingCallers.map((caller, idx) => (
            <div key={`caller-${idx}`} className="flex items-center justify-between gap-2 text-[11px]">
              <span>
                ← {caller.symbolName} [{caller.certainty}]
              </span>
              {renderRefButton({
                ...(caller.rootId ? { rootId: caller.rootId } : {}),
                ...(caller.rootName ? { rootName: caller.rootName } : {}),
                relativePath: caller.relativePath,
                startLine: caller.startLine,
                endLine: caller.endLine,
              })}
            </div>
          ))}
          {callHierarchyResult.outgoingCallees.map((callee, idx) => (
            <div key={`callee-${idx}`} className="flex items-center justify-between gap-2 text-[11px]">
              <span>
                → {callee.symbolName} [{callee.certainty}]
              </span>
              {renderRefButton({
                ...(callee.rootId ? { rootId: callee.rootId } : {}),
                ...(callee.rootName ? { rootName: callee.rootName } : {}),
                relativePath: callee.relativePath,
                startLine: callee.startLine,
                endLine: callee.endLine,
              })}
            </div>
          ))}
          {callHierarchyResult.incompleteNotes.length > 0 && (
            <div className="text-[11px] text-hive-muted">
              {callHierarchyResult.incompleteNotes.join(" ")}
            </div>
          )}
        </div>
      )}

      {activeView === "impact" && changeImpactResult && (
        <div className="mt-2 space-y-1.5 border-t border-hive-border pt-2 text-xs">
          <div className="font-medium text-hive-fg">
            Impact for {changeImpactResult.targetSymbol} ({changeImpactResult.completenessStatus})
          </div>
          <div className="text-[11px] text-hive-muted">
            Callers: {changeImpactResult.directCallers.length} · Dependent modules:{" "}
            {changeImpactResult.dependentModules.length} · Affected features:{" "}
            {changeImpactResult.affectedFeatures.length} · Relevant tests:{" "}
            {changeImpactResult.relevantTests.length}
          </div>
          {changeImpactResult.relevantTests.map((t) => (
            <div key={t.testFile} className="flex items-center justify-between gap-2 text-[11px]">
              <span>
                Test: {t.testFile} [{t.certainty}]
              </span>
              {renderRefButton(t.sourceRef, "Open Test")}
            </div>
          ))}
          {changeImpactResult.affectedFeatures.map((f, i) => (
            <div key={`feat-${i}`} className="flex items-center justify-between gap-2 text-[11px]">
              <span>
                [{f.layer}] {f.name} ({f.certainty})
              </span>
              {renderRefButton(f.sourceRef)}
            </div>
          ))}
          {changeImpactResult.completenessNotes.length > 0 && (
            <div className="text-[11px] text-hive-muted">
              Caveats: {changeImpactResult.completenessNotes.join(" ")}
            </div>
          )}
        </div>
      )}

      {activeView === "graph" && dependencyGraphResult && (
        <div className="mt-2 space-y-1.5 border-t border-hive-border pt-2 text-xs">
          <div className="font-medium text-hive-fg">
            Dependencies: {dependencyGraphResult.rootFile}
          </div>
          <div className="text-[11px] text-hive-muted">
            Outbound imports: {dependencyGraphResult.outboundImports.length} · Inbound dependents:{" "}
            {dependencyGraphResult.inboundDependents.length} · Unresolved:{" "}
            {dependencyGraphResult.unresolvedSpecifiers.length}
          </div>
          {dependencyGraphResult.inboundDependents.map((dep, i) => (
            <div key={`in-${i}`} className="text-[11px] text-hive-fg">
              ← {dep.sourcePath} (depth {dep.depth}, {dep.certainty})
            </div>
          ))}
          {dependencyGraphResult.unresolvedSpecifiers.length > 0 && (
            <div className="text-[11px] text-hive-muted">
              External / unresolved: {dependencyGraphResult.unresolvedSpecifiers.join(", ")}
            </div>
          )}
        </div>
      )}

      {activeView === "selection" && selectionResult && (
        <div className="mt-2 space-y-1.5 border-t border-hive-border pt-2 text-xs">
          <div className="font-medium text-hive-fg">
            Selection: {selectionResult.relativePath ?? "None"}
            {selectionResult.startLine ? `:L${selectionResult.startLine}-${selectionResult.endLine}` : ""}
          </div>
          <div className="text-[11px] text-hive-muted">
            Symbols: {selectionResult.enclosingSymbols.map((s) => s.symbolName).join(", ") || "none"} ·
            Callers: {selectionResult.callers.length} · Callees: {selectionResult.callees.length} ·
            Roles: {selectionResult.architecturalRoles.length}
          </div>
          {selectionResult.notes.length > 0 && (
            <div className="text-[11px] text-hive-muted">{selectionResult.notes.join(" ")}</div>
          )}
        </div>
      )}
    </section>
  );
}
