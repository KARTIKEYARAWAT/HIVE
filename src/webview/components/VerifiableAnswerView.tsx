import { memo, useState, type JSX } from "react";
import type {
  NavigationSourceReference,
  VerifiableAnswerPayload,
} from "../../contracts/messages.js";
import { CodeEvidenceBlock, CodeEvidenceSkeleton } from "./CodeEvidenceBlock.js";
import { ExecutionFlowTrace } from "./ExecutionFlowTrace.js";

export interface VerifiableAnswerViewProps {
  readonly answer: VerifiableAnswerPayload;
  readonly onNavigate: (reference: NavigationSourceReference) => void;
  readonly onRevalidate?: (answer: VerifiableAnswerPayload) => void;
}

const INITIAL_EVIDENCE_RENDER_LIMIT = 5;

export const VerifiableAnswerView = memo(function VerifiableAnswerView({
  answer,
  onNavigate,
  onRevalidate,
}: VerifiableAnswerViewProps): JSX.Element {
  const [showAllEvidence, setShowAllEvidence] = useState(false);

  const visibleEvidence = showAllEvidence
    ? answer.evidence
    : answer.evidence.slice(0, INITIAL_EVIDENCE_RENDER_LIMIT);
  const hiddenCount = answer.evidence.length - visibleEvidence.length;
  const isInitialLoading = answer.stage === "initial_matches";

  return (
    <section
      aria-label="Verifiable Answer"
      className="flex flex-col gap-2.5 rounded border border-hive-border bg-hive-surface p-2.5 text-xs text-hive-fg"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hive-border pb-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-semibold text-hive-fg">Verifiable Investigation</span>
          <span className="rounded border border-hive-border px-1 text-[10px] text-hive-muted">
            {answer.stage} · {answer.durationMs}ms
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-hive-muted">
          <span>
            VERIFIED: {answer.validationSummary.verifiedCount} · INFERRED:{" "}
            {answer.validationSummary.inferredCount} · UNVERIFIED:{" "}
            {answer.validationSummary.unverifiedCount} · STALE:{" "}
            {answer.validationSummary.staleCount}
          </span>
          {onRevalidate && answer.evidence.length > 0 && (
            <button
              type="button"
              onClick={() => onRevalidate(answer)}
              className="rounded border border-hive-border px-1.5 py-0.5 text-[10px] text-hive-fg hover:border-hive-accent"
            >
              Revalidate All
            </button>
          )}
        </div>
      </div>

      {/* 1. Direct answer */}
      <div>
        <h3 className="text-[11px] font-semibold uppercase tracking-wide text-hive-muted">
          Direct answer
        </h3>
        <p className="mt-0.5 text-xs leading-relaxed text-hive-fg">
          {answer.sections.directAnswer}
        </p>
      </div>

      {/* 2. Execution flow */}
      {answer.flowNodes.length > 0 && (
        <div>
          <h3 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-hive-muted">
            Execution flow
          </h3>
          <ExecutionFlowTrace nodes={answer.flowNodes} onNavigate={onNavigate} />
        </div>
      )}

      {/* 3. Code evidence */}
      <div>
        <h3 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-hive-muted">
          Code evidence ({answer.evidence.length})
        </h3>
        {isInitialLoading ? (
          <CodeEvidenceSkeleton />
        ) : visibleEvidence.length === 0 ? (
          <p className="text-[11px] text-hive-muted">No verified source blocks attached.</p>
        ) : (
          <div className="flex flex-col gap-2">
            {visibleEvidence.map((ev, idx) => (
              <CodeEvidenceBlock
                key={ev.evidenceId}
                evidence={ev}
                defaultExpanded={idx === 0}
                onNavigate={onNavigate}
                {...(onRevalidate ? { onRevalidate: () => onRevalidate(answer) } : {})}
              />
            ))}
            {hiddenCount > 0 && (
              <button
                type="button"
                onClick={() => setShowAllEvidence(true)}
                className="self-start rounded border border-hive-border px-2 py-0.5 text-[11px] text-hive-fg hover:border-hive-accent"
              >
                Show {hiddenCount} more evidence block(s)
              </button>
            )}
          </div>
        )}
      </div>

      {/* 4. Explanation (grounded non-code-repeating claims / narrative) */}
      {answer.sections.explanation.trim().length > 0 && (
        <div>
          <h3 className="text-[11px] font-semibold uppercase tracking-wide text-hive-muted">
            Explanation
          </h3>
          <p className="mt-0.5 whitespace-pre-wrap text-xs leading-relaxed text-hive-fg">
            {answer.sections.explanation}
          </p>
          {answer.claims.length > 0 && (
            <ul className="mt-1 space-y-0.5">
              {answer.claims.slice(0, 6).map((claim) => (
                <li key={claim.claimId} className="text-[10px] text-hive-muted">
                  <span className="font-semibold text-hive-fg">[{claim.status}]</span>{" "}
                  {claim.statement}{" "}
                  {claim.evidenceIds.length > 0 && (
                    <span className="font-mono">({claim.evidenceIds.join(", ")})</span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* 5. Uncertainties */}
      {answer.sections.uncertainties.length > 0 && (
        <div>
          <h3 className="text-[11px] font-semibold uppercase tracking-wide text-hive-warn">
            Uncertainties
          </h3>
          <ul className="mt-0.5 list-disc space-y-0.5 pl-4 text-[11px] text-hive-warn">
            {answer.sections.uncertainties.map((item, i) => (
              <li key={i}>{item}</li>
            ))}
          </ul>
        </div>
      )}

      {/* 6. Suggested next investigation */}
      {answer.sections.suggestedNext && (
        <div className="border-t border-hive-border pt-1.5">
          <h3 className="text-[11px] font-semibold uppercase tracking-wide text-hive-muted">
            Suggested next investigation
          </h3>
          <p className="mt-0.5 text-[11px] text-hive-fg">{answer.sections.suggestedNext}</p>
        </div>
      )}
    </section>
  );
});
