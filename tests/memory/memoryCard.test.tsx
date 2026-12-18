// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MemorySnapshotPayload } from "../../src/contracts/messages.js";
import { MemoryCard } from "../../src/webview/components/MemoryCard.js";

afterEach(() => {
  cleanup();
});

describe("MemoryCard UI (Phase 09)", () => {
  it("renders stored investigations, stale resume validation details, approved notes, and external research cleanly", () => {
    const onResumeInvestigation = vi.fn();
    const onAddNote = vi.fn();
    const onDeleteInvestigation = vi.fn();
    const onNavigate = vi.fn();

    const snapshot: MemorySnapshotPayload = {
      enabled: true,
      workspaceId: "ws_1",
      workspaceName: "HIVE",
      currentIndexVersion: "3",
      investigations: [
        {
          id: "inv_1",
          sessionId: null,
          workspaceId: "ws_1",
          workspaceName: "HIVE",
          workspaceRootPaths: ["/repo/HIVE"],
          goal: "Trace persistent index pipeline",
          mode: "investigate",
          status: "completed",
          progressSummary: "Completed 2 steps",
          completedSteps: ["searchSymbol", "retrieveImports"],
          findingsSummary: "Indexer updates SQLite version counter.",
          insufficientEvidence: false,
          clarificationRequired: true,
          clarificationPrompt: "Essential evidence changed in src/storage/persistentIndexer.ts.",
          indexVersion: "2",
          runtime: "direct",
          createdAt: "2026-12-18T10:00:00Z",
          updatedAt: "2026-12-18T10:05:00Z",
          lastResumedAt: "2026-12-18T11:00:00Z",
          sources: [],
          toolRuns: [],
        },
      ],
      projectSummary: {
        id: "proj_1",
        workspaceId: "ws_1",
        workspaceName: "HIVE",
        summaryText: "Local-first VS Code companion.",
        architectureNotes: "Strict boundary separation.",
        keyModules: ["storage", "retrieval"],
        indexVersion: "3",
        createdAt: "2026-12-18T09:00:00Z",
        updatedAt: "2026-12-18T09:00:00Z",
      },
      notes: [],
      externalResearch: [
        {
          id: "res_1",
          workspaceId: "ws_1",
          investigationId: null,
          query: "SQLite FTS5",
          sourceTitle: "SQLite FTS5 Extension Docs",
          sourceUrl: "https://www.sqlite.org/fts5.html",
          snippet: "FTS5 virtual table documentation.",
          retrievedAt: "2026-12-18T11:30:00Z",
          publishedAt: null,
          origin: "external_research",
        },
      ],
      lastResumeResult: {
        ok: true,
        investigation: {
          id: "inv_1",
          sessionId: null,
          workspaceId: "ws_1",
          workspaceName: "HIVE",
          workspaceRootPaths: ["/repo/HIVE"],
          goal: "Trace persistent index pipeline",
          mode: "investigate",
          status: "completed",
          progressSummary: "Completed 2 steps",
          completedSteps: [],
          findingsSummary: "",
          insufficientEvidence: false,
          clarificationRequired: true,
          clarificationPrompt: "Essential evidence changed in src/storage/persistentIndexer.ts.",
          indexVersion: "2",
          runtime: "direct",
          createdAt: "2026-12-18T10:00:00Z",
          updatedAt: "2026-12-18T10:05:00Z",
          lastResumedAt: "2026-12-18T11:00:00Z",
          sources: [],
          toolRuns: [],
        },
        workspaceMatched: true,
        workspaceMatchReason: null,
        indexVersionMatched: false,
        previousIndexVersion: "2",
        currentIndexVersion: "3",
        validSources: [
          {
            id: "src_ok",
            investigationId: "inv_1",
            rootId: "root_1",
            rootName: "HIVE",
            relativePath: "src/storage/migrations.ts",
            absolutePath: "/repo/HIVE/src/storage/migrations.ts",
            symbolName: "LATEST_SCHEMA_VERSION",
            symbolKind: "variable",
            startLine: 10,
            endLine: 12,
            fileHash: "abc",
            indexVersion: "2",
            snippetPreview: "LATEST_SCHEMA_VERSION = 5",
            essential: false,
            validationStatus: "valid",
            staleReason: null,
          },
        ],
        staleSources: [
          {
            id: "src_stale",
            investigationId: "inv_1",
            rootId: "root_1",
            rootName: "HIVE",
            relativePath: "src/storage/persistentIndexer.ts",
            absolutePath: "/repo/HIVE/src/storage/persistentIndexer.ts",
            symbolName: "PersistentIndexer",
            symbolKind: "class",
            startLine: 210,
            endLine: 240,
            fileHash: "oldhash",
            indexVersion: "2",
            snippetPreview: "class PersistentIndexer",
            essential: true,
            validationStatus: "modified_hash",
            staleReason: "File content hash changed since investigation was stored.",
          },
        ],
        missingFiles: [],
        modifiedFiles: ["src/storage/persistentIndexer.ts"],
        clarificationRequired: true,
        clarificationPrompt: "Essential evidence changed in src/storage/persistentIndexer.ts.",
        resumeContextSummary: "Resumed context",
        errorMessage: null,
      },
    };

    render(
      <MemoryCard
        snapshot={snapshot}
        resumeResult={snapshot.lastResumeResult}
        onRefresh={vi.fn()}
        onResumeInvestigation={onResumeInvestigation}
        onContinueInvestigation={vi.fn()}
        onDeleteInvestigation={onDeleteInvestigation}
        onAddNote={onAddNote}
        onDeleteNote={vi.fn()}
        onSaveProjectSummary={vi.fn()}
        onDeleteProjectSummary={vi.fn()}
        onDeleteExternalResearch={vi.fn()}
        onRunRetention={vi.fn()}
        onClearAll={vi.fn()}
        onNavigate={onNavigate}
      />
    );

    expect(screen.getAllByText(/Trace persistent index pipeline/i).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/Clarification required:/i)).toBeTruthy();
    expect(screen.getByText(/MODIFIED/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    expect(onResumeInvestigation).toHaveBeenCalledWith("inv_1");

    fireEvent.click(screen.getByRole("button", { name: /src\/storage\/migrations\.ts/i }));
    expect(onNavigate).toHaveBeenCalledWith(
      expect.objectContaining({ relativePath: "src/storage/migrations.ts", startLine: 10 })
    );

    fireEvent.click(screen.getByRole("button", { name: /Approved Notes/i }));
    fireEvent.change(screen.getByPlaceholderText("Approved note title"), {
      target: { value: "Schema rule" },
    });
    fireEvent.change(
      screen.getByPlaceholderText("Explicit architectural decision or constraint approved for memory..."),
      { target: { value: "Keep local memory in SQLite." } }
    );
    fireEvent.click(screen.getByRole("button", { name: /Approve & Save Note/i }));
    expect(onAddNote).toHaveBeenCalledWith({
      title: "Schema rule",
      content: "Keep local memory in SQLite.",
    });

    fireEvent.click(screen.getByRole("button", { name: /External Research/i }));
    expect(screen.getByText("SQLite FTS5 Extension Docs")).toBeTruthy();
    expect(
      screen.getByText(/strictly separated from local codebase evidence/i)
    ).toBeTruthy();
  });
});
