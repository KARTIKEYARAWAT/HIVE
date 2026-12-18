import { useState, type FormEvent, type JSX } from "react";
import type {
  InvestigationMemoryRecord,
  InvestigationResumeResult,
  MemorySnapshotPayload,
  NavigationSourceReference,
} from "../../contracts/messages.js";

export interface MemoryCardProps {
  readonly snapshot: MemorySnapshotPayload | null;
  readonly resumeResult: InvestigationResumeResult | null;
  readonly onRefresh: () => void;
  readonly onResumeInvestigation: (investigationId: string) => void;
  readonly onContinueInvestigation: (resumeResult: InvestigationResumeResult) => void;
  readonly onDeleteInvestigation: (investigationId: string) => void;
  readonly onAddNote: (input: {
    readonly title: string;
    readonly content: string;
    readonly investigationId?: string;
  }) => void;
  readonly onDeleteNote: (noteId: string) => void;
  readonly onSaveProjectSummary: (input: {
    readonly summaryText: string;
    readonly architectureNotes?: string;
    readonly keyModules?: readonly string[];
  }) => void;
  readonly onDeleteProjectSummary: (summaryId: string) => void;
  readonly onDeleteExternalResearch: (researchId: string) => void;
  readonly onRunRetention: () => void;
  readonly onClearAll: () => void;
  readonly onNavigate: (reference: NavigationSourceReference) => void;
}

type MemoryTab = "investigations" | "summary" | "notes" | "research";

function formatSourceStatusLabel(status: string): string {
  switch (status) {
    case "valid":
      return "VALID";
    case "moved":
      return "MOVED";
    case "modified_hash":
      return "MODIFIED";
    case "missing_file":
      return "MISSING";
    case "workspace_mismatch":
      return "WS MISMATCH";
    default:
      return "UNVERIFIED";
  }
}

export function MemoryCard({
  snapshot,
  resumeResult,
  onRefresh,
  onResumeInvestigation,
  onContinueInvestigation,
  onDeleteInvestigation,
  onAddNote,
  onDeleteNote,
  onSaveProjectSummary,
  onDeleteProjectSummary,
  onDeleteExternalResearch,
  onRunRetention,
  onClearAll,
  onNavigate,
}: MemoryCardProps): JSX.Element {
  const [tab, setTab] = useState<MemoryTab>("investigations");
  const [expandedInvId, setExpandedInvId] = useState<string | null>(null);
  const [noteTitle, setNoteTitle] = useState("");
  const [noteContent, setNoteContent] = useState("");
  const [summaryText, setSummaryText] = useState(snapshot?.projectSummary?.summaryText ?? "");
  const [archNotes, setArchNotes] = useState(snapshot?.projectSummary?.architectureNotes ?? "");
  const [keyModulesRaw, setKeyModulesRaw] = useState(
    snapshot?.projectSummary?.keyModules.join(", ") ?? ""
  );

  const investigations = snapshot?.investigations ?? [];
  const notes = snapshot?.notes ?? [];
  const research = snapshot?.externalResearch ?? [];
  const activeResume = resumeResult ?? snapshot?.lastResumeResult ?? null;

  const handleNoteSubmit = (e: FormEvent<HTMLFormElement>): void => {
    e.preventDefault();
    const t = noteTitle.trim();
    const c = noteContent.trim();
    if (!t || !c) {
      return;
    }
    onAddNote({ title: t, content: c });
    setNoteTitle("");
    setNoteContent("");
  };

  const handleSummarySubmit = (e: FormEvent<HTMLFormElement>): void => {
    e.preventDefault();
    const text = summaryText.trim();
    if (!text) {
      return;
    }
    const keyModules = keyModulesRaw
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    onSaveProjectSummary({
      summaryText: text,
      ...(archNotes.trim() ? { architectureNotes: archNotes.trim() } : {}),
      keyModules,
    });
  };

  const renderInvestigationItem = (inv: InvestigationMemoryRecord): JSX.Element => {
    const isExpanded = expandedInvId === inv.id;
    return (
      <li key={inv.id} className="rounded border border-hive-border p-2 text-xs">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="truncate font-medium text-hive-fg" title={inv.goal}>
              {inv.goal}
            </div>
            <div className="mt-0.5 text-[11px] text-hive-muted">
              {inv.status} · {inv.sources.length} sources · {inv.toolRuns.length} tools · idx v
              {inv.indexVersion ?? "?"}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => onResumeInvestigation(inv.id)}
              className="rounded border border-hive-border bg-hive-button px-2 py-0.5 text-[11px] text-hive-button-fg hover:opacity-90"
            >
              Resume
            </button>
            <button
              type="button"
              onClick={() => setExpandedInvId(isExpanded ? null : inv.id)}
              className="rounded border border-hive-border px-1.5 py-0.5 text-[11px] text-hive-fg hover:bg-hive-surface"
            >
              {isExpanded ? "Hide" : "Inspect"}
            </button>
            <button
              type="button"
              aria-label={`Delete investigation ${inv.goal}`}
              onClick={() => onDeleteInvestigation(inv.id)}
              className="rounded border border-hive-border px-1.5 py-0.5 text-[11px] text-hive-muted hover:text-hive-fg"
            >
              Delete
            </button>
          </div>
        </div>
        {isExpanded && (
          <div className="mt-2 space-y-1 border-t border-hive-border pt-1.5 text-[11px]">
            <div className="text-hive-muted">{inv.progressSummary}</div>
            {inv.completedSteps.length > 0 && (
              <div>
                <span className="font-semibold">Steps:</span> {inv.completedSteps.join(" -> ")}
              </div>
            )}
            {inv.toolRuns.length > 0 && (
              <div>
                <span className="font-semibold">Tool runs:</span>{" "}
                {inv.toolRuns.map((t) => `${t.toolName}(${t.ok ? "ok" : "err"})`).join(", ")}
              </div>
            )}
            {inv.findingsSummary && (
              <div className="whitespace-pre-wrap text-hive-fg/90">
                {inv.findingsSummary.slice(0, 320)}
              </div>
            )}
          </div>
        )}
      </li>
    );
  };

  return (
    <section
      aria-label="Investigation Memory & Continuity"
      className="rounded border border-hive-border bg-hive-surface p-3"
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-hive-muted">
            Investigation Memory
          </h2>
          <span className="rounded border border-hive-border px-1.5 py-0.5 text-[11px] text-hive-muted">
            {snapshot?.enabled === false
              ? "Disabled"
              : `${investigations.length} saved · idx v${snapshot?.currentIndexVersion ?? "?"}`}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={onRefresh}
            className="rounded border border-hive-border px-2 py-0.5 text-[11px] text-hive-fg hover:opacity-80"
          >
            Refresh Memory
          </button>
          <button
            type="button"
            onClick={onRunRetention}
            className="rounded border border-hive-border px-2 py-0.5 text-[11px] text-hive-fg hover:opacity-80"
          >
            Prune
          </button>
          <button
            type="button"
            onClick={onClearAll}
            className="rounded border border-hive-border px-2 py-0.5 text-[11px] text-hive-muted hover:text-hive-fg"
          >
            Clear All
          </button>
        </div>
      </div>

      <div className="mb-2 flex flex-wrap gap-1 border-b border-hive-border pb-1.5">
        {(
          [
            ["investigations", `Investigations (${investigations.length})`],
            ["summary", "Project Summary"],
            ["notes", `Approved Notes (${notes.length})`],
            ["research", `External Research (${research.length})`],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => setTab(id)}
            className={`rounded px-2 py-0.5 text-[11px] ${
              tab === id
                ? "bg-hive-button text-hive-button-fg"
                : "border border-hive-border text-hive-muted hover:text-hive-fg"
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {activeResume && activeResume.ok && activeResume.investigation && (
        <div
          aria-label="Resumed Investigation Validation"
          className="mb-2 rounded border border-hive-border bg-hive-bg/50 p-2 text-xs"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-hive-fg">
              Resumed: {activeResume.investigation.goal}
            </span>
            <button
              type="button"
              onClick={() => onContinueInvestigation(activeResume)}
              className="rounded border border-hive-border bg-hive-button px-2 py-0.5 text-[11px] text-hive-button-fg hover:opacity-90"
            >
              Continue in Conversation
            </button>
          </div>
          <div className="mt-1 text-[11px] text-hive-muted">
            Workspace: {activeResume.workspaceMatched ? "Matched" : "Mismatch"} · Index:{" "}
            {activeResume.indexVersionMatched
              ? `Unchanged (v${activeResume.currentIndexVersion ?? "?"})`
              : `Updated (was v${activeResume.previousIndexVersion ?? "?"}, now v${activeResume.currentIndexVersion ?? "?"})`}{" "}
            · Valid: {activeResume.validSources.length} · Stale: {activeResume.staleSources.length}
          </div>

          {activeResume.clarificationRequired && activeResume.clarificationPrompt && (
            <div className="mt-1.5 rounded border border-hive-border p-1.5 text-[11px] text-hive-fg">
              <span className="font-semibold">Clarification required:</span>{" "}
              {activeResume.clarificationPrompt}
            </div>
          )}

          {activeResume.validSources.length > 0 && (
            <div className="mt-1.5 space-y-1">
              <div className="text-[11px] font-semibold text-hive-fg">Validated Local Sources:</div>
              {activeResume.validSources.map((src) => (
                <button
                  key={src.id}
                  type="button"
                  onClick={() =>
                    onNavigate({
                      ...(src.rootId ? { rootId: src.rootId } : {}),
                      ...(src.rootName ? { rootName: src.rootName } : {}),
                      relativePath: src.relativePath,
                      startLine: src.validatedStartLine ?? src.startLine,
                      endLine: src.validatedEndLine ?? src.endLine,
                      symbolName: src.validatedSymbolName ?? src.symbolName,
                      symbolKind: src.symbolKind,
                    })
                  }
                  className="mr-1.5 inline-block rounded border border-hive-border px-1.5 py-0.5 text-[11px] text-hive-fg hover:underline"
                >
                  {src.relativePath}:L{src.validatedStartLine ?? src.startLine}-
                  {src.validatedEndLine ?? src.endLine} [{formatSourceStatusLabel(src.validationStatus)}]
                </button>
              ))}
            </div>
          )}

          {activeResume.staleSources.length > 0 && (
            <div className="mt-1.5 space-y-0.5">
              <div className="text-[11px] font-semibold text-hive-muted">
                Stale / Changed References (not reused blindly):
              </div>
              {activeResume.staleSources.map((src) => (
                <div key={src.id} className="text-[11px] text-hive-muted">
                  • {src.relativePath} [{formatSourceStatusLabel(src.validationStatus)}]:{" "}
                  {src.staleReason ?? "Source changed"}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {tab === "investigations" && (
        <ul className="space-y-1.5">
          {investigations.length === 0 ? (
            <li className="text-xs text-hive-muted">
              No investigations recorded yet. Run an investigation or conversation turn to persist
              revalidatable source evidence here.
            </li>
          ) : (
            investigations.map(renderInvestigationItem)
          )}
        </ul>
      )}

      {tab === "summary" && (
        <div className="space-y-2 text-xs">
          {snapshot?.projectSummary ? (
            <div className="rounded border border-hive-border p-2">
              <div className="flex items-center justify-between">
                <span className="font-semibold">{snapshot.projectSummary.workspaceName}</span>
                <button
                  type="button"
                  onClick={() => onDeleteProjectSummary(snapshot.projectSummary!.id)}
                  className="rounded border border-hive-border px-1.5 py-0.5 text-[11px] text-hive-muted hover:text-hive-fg"
                >
                  Delete Summary
                </button>
              </div>
              <p className="mt-1 whitespace-pre-wrap text-hive-fg">
                {snapshot.projectSummary.summaryText}
              </p>
              {snapshot.projectSummary.architectureNotes && (
                <p className="mt-1 text-[11px] text-hive-muted">
                  {snapshot.projectSummary.architectureNotes}
                </p>
              )}
              {snapshot.projectSummary.keyModules.length > 0 && (
                <div className="mt-1 text-[11px] text-hive-muted">
                  Modules: {snapshot.projectSummary.keyModules.join(", ")}
                </div>
              )}
            </div>
          ) : (
            <p className="text-hive-muted">No project summary stored for this workspace yet.</p>
          )}
          <form onSubmit={handleSummarySubmit} className="space-y-1.5">
            <textarea
              value={summaryText}
              onChange={(e) => setSummaryText(e.target.value)}
              placeholder="Summarize workspace purpose and boundaries..."
              rows={2}
              className="w-full rounded border border-hive-border bg-hive-input p-1.5 text-xs text-hive-fg"
            />
            <input
              type="text"
              value={archNotes}
              onChange={(e) => setArchNotes(e.target.value)}
              placeholder="Architecture notes (optional)"
              className="w-full rounded border border-hive-border bg-hive-input p-1.5 text-xs text-hive-fg"
            />
            <input
              type="text"
              value={keyModulesRaw}
              onChange={(e) => setKeyModulesRaw(e.target.value)}
              placeholder="Key modules (comma-separated, e.g. retrieval, storage, agent)"
              className="w-full rounded border border-hive-border bg-hive-input p-1.5 text-xs text-hive-fg"
            />
            <button
              type="submit"
              className="rounded border border-hive-border bg-hive-button px-2.5 py-1 text-xs text-hive-button-fg"
            >
              Save Project Summary
            </button>
          </form>
        </div>
      )}

      {tab === "notes" && (
        <div className="space-y-2 text-xs">
          <form onSubmit={handleNoteSubmit} className="space-y-1.5">
            <input
              type="text"
              value={noteTitle}
              onChange={(e) => setNoteTitle(e.target.value)}
              placeholder="Approved note title"
              className="w-full rounded border border-hive-border bg-hive-input p-1.5 text-xs text-hive-fg"
            />
            <textarea
              value={noteContent}
              onChange={(e) => setNoteContent(e.target.value)}
              placeholder="Explicit architectural decision or constraint approved for memory..."
              rows={2}
              className="w-full rounded border border-hive-border bg-hive-input p-1.5 text-xs text-hive-fg"
            />
            <button
              type="submit"
              className="rounded border border-hive-border bg-hive-button px-2.5 py-1 text-xs text-hive-button-fg"
            >
              Approve &amp; Save Note
            </button>
          </form>
          <ul className="space-y-1.5">
            {notes.length === 0 ? (
              <li className="text-hive-muted">No user-approved notes saved.</li>
            ) : (
              notes.map((n) => (
                <li key={n.id} className="rounded border border-hive-border p-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-hive-fg">{n.title}</span>
                    <button
                      type="button"
                      onClick={() => onDeleteNote(n.id)}
                      className="rounded border border-hive-border px-1.5 py-0.5 text-[11px] text-hive-muted hover:text-hive-fg"
                    >
                      Delete
                    </button>
                  </div>
                  <p className="mt-1 whitespace-pre-wrap text-[11px] text-hive-fg/90">{n.content}</p>
                </li>
              ))
            )}
          </ul>
        </div>
      )}

      {tab === "research" && (
        <div className="space-y-2 text-xs">
          <div className="rounded border border-hive-border p-2 text-[11px] text-hive-muted">
            External internet research is optional and strictly separated from local codebase evidence.
            Local coding features work without internet access.
          </div>
          {research.length === 0 ? (
            <p className="text-hive-muted">No external research records stored.</p>
          ) : (
            <ul className="space-y-1.5">
              {research.map((item) => (
                <li key={item.id} className="rounded border border-hive-border p-2">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="font-medium text-hive-fg">{item.sourceTitle}</div>
                      <div className="truncate text-[11px] text-hive-muted">{item.sourceUrl}</div>
                      <div className="text-[11px] text-hive-muted">
                        Retrieved: {item.retrievedAt}
                        {item.publishedAt ? ` · Published: ${item.publishedAt}` : ""}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => onDeleteExternalResearch(item.id)}
                      className="rounded border border-hive-border px-1.5 py-0.5 text-[11px] text-hive-muted hover:text-hive-fg"
                    >
                      Delete
                    </button>
                  </div>
                  <p className="mt-1 text-[11px] text-hive-fg/90">{item.snippet}</p>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
