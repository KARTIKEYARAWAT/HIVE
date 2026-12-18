// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IntelligenceCard } from "../../src/webview/components/IntelligenceCard.js";

afterEach(() => {
  cleanup();
});

describe("IntelligenceCard UI (Phase 10)", () => {
  it("renders cross-layer traces, change impact caveats, and triggers deterministic analysis & source navigation", () => {
    const onTraceFeature = vi.fn();
    const onChangeImpact = vi.fn();
    const onAnalyzeSelection = vi.fn();
    const onNavigate = vi.fn();

    render(
      <IntelligenceCard
        traceResult={{
          query: "CheckoutButton",
          entryNodes: [],
          hops: [
            {
              stepIndex: 1,
              fromLayer: "frontend_api",
              toLayer: "express_route",
              edgeKind: "http_route_match",
              certainty: "confirmed",
              confidence: 0.9,
              reason: "POST /api/orders matches backend route POST /api/orders",
              sourceRef: { relativePath: "src/client/CheckoutButton.tsx", startLine: 4 },
              targetRef: { relativePath: "src/server/ordersRouter.ts", startLine: 9 },
              evidenceSnippet: "fetch('/api/orders', { method: 'POST' })",
            },
          ],
          warnings: [],
        }}
        callHierarchyResult={null}
        dependencyGraphResult={null}
        changeImpactResult={null}
        selectionResult={null}
        onTraceFeature={onTraceFeature}
        onCallHierarchy={vi.fn()}
        onDependencyGraph={vi.fn()}
        onChangeImpact={onChangeImpact}
        onAnalyzeSelection={onAnalyzeSelection}
        onNavigate={onNavigate}
      />
    );

    expect(screen.getByText(/Layer Trace: CheckoutButton \(1 hops\)/i)).toBeTruthy();
    expect(screen.getByText(/confirmed/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "src/client/CheckoutButton.tsx:L4" }));
    expect(onNavigate).toHaveBeenCalledWith({
      relativePath: "src/client/CheckoutButton.tsx",
      startLine: 4,
    });

    fireEvent.change(screen.getByPlaceholderText(/Symbol, route/i), {
      target: { value: "placeOrder" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Trace Layers" }));
    expect(onTraceFeature).toHaveBeenCalledWith("placeOrder");

    fireEvent.click(screen.getByRole("button", { name: "Change Impact" }));
    expect(onChangeImpact).toHaveBeenCalledWith("placeOrder", undefined);

    fireEvent.click(screen.getByRole("button", { name: "Analyze Selection" }));
    expect(onAnalyzeSelection).toHaveBeenCalledTimes(1);
  });
});
