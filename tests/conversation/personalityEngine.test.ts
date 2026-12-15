import { describe, expect, it } from "vitest";
import {
  ROLLING_HUMOUR_WINDOW_SIZE,
  appendRollingHumour,
  buildPersonalitySystemAppendix,
  computePhraseSimilarity,
  evaluateHumourSuppression,
  extractHumourSignature,
  isRepetitiveHumour,
} from "../../src/conversation/personalityEngine.js";
import type { PersonalityMode } from "../../src/contracts/messages.js";

describe("PersonalityEngine", () => {
  it("builds distinct system instructions for all 5 personality modes with technical accuracy priority", () => {
    const modes: readonly PersonalityMode[] = [
      "best_friend",
      "roast",
      "professional",
      "senior_developer",
      "teaching",
    ];

    const outputs = new Set<string>();
    for (const mode of modes) {
      const personality = {
        mode,
        humourLevel: mode === "professional" ? ("off" as const) : ("low" as const),
      };
      const suppression = evaluateHumourSuppression({
        personality,
        query: "Explain how OrderService validates cart items.",
      });
      const appendix = buildPersonalitySystemAppendix({
        personality,
        suppression,
        activeEditorContext: {
          rootId: "root-1",
          rootName: "HIVE",
          relativePath: "src/services/OrderService.ts",
          cursorLine: 28,
          currentSymbol: {
            name: "validateCart",
            kind: "method",
            startLine: 20,
            endLine: 45,
          },
          selectedCode: null,
        },
      });

      expect(appendix).toContain("Technical accuracy");
      expect(appendix).toContain("Single-pass rule");
      expect(appendix).toContain("src/services/OrderService.ts around line 28");
      expect(appendix).toContain('method "validateCart"');
      outputs.add(appendix);
    }

    expect(outputs.size).toBe(5);
  });

  it("suppresses humour on security, critical debugging, frustration, sensitive topics, and off/professional", () => {
    const active = { mode: "roast" as const, humourLevel: "high" as const };

    expect(
      evaluateHumourSuppression({
        personality: { mode: "roast", humourLevel: "off" },
        query: "Explain this helper",
      }).suppressed
    ).toBe(true);

    expect(
      evaluateHumourSuppression({
        personality: { mode: "professional", humourLevel: "low" },
        query: "Explain this helper",
      }).suppressed
    ).toBe(true);

    expect(
      evaluateHumourSuppression({
        personality: active,
        query: "Is there an SQL injection vulnerability in checkoutRoute?",
      })
    ).toMatchObject({ suppressed: true, reason: "Security-sensitive investigation." });

    expect(
      evaluateHumourSuppression({
        personality: active,
        query: "We have a prod outage and memory leak causing fatal crash",
      })
    ).toMatchObject({ suppressed: true, reason: "Critical production/debugging issue." });

    expect(
      evaluateHumourSuppression({
        personality: active,
        query: "Why does this keep failing? Stuck for hours!!!",
      })
    ).toMatchObject({ suppressed: true, reason: "User frustration or urgency detected." });

    expect(
      evaluateHumourSuppression({
        personality: active,
        query: "Trace OrderController",
        recentMessages: [
          {
            id: "u1",
            sessionId: "s1",
            role: "user",
            modality: "text",
            content: "Worried about a layoff announcement while shipping this",
            timestamp: "2026-12-15T00:00:00.000Z",
            personalityMode: "roast",
            mode: "explain",
            evidence: [],
            status: "completed",
            errorMessage: null,
          },
        ],
      })
    ).toMatchObject({ suppressed: true, reason: "Sensitive topic detected." });

    expect(
      evaluateHumourSuppression({
        personality: active,
        query: "How does OrderService connect to InventoryRepository?",
      })
    ).toEqual({ suppressed: false, reason: null });
  });

  it("tracks a bounded rolling humour history (10-20) and detects repetitive phrasing", () => {
    expect(ROLLING_HUMOUR_WINDOW_SIZE).toBeGreaterThanOrEqual(10);
    expect(ROLLING_HUMOUR_WINDOW_SIZE).toBeLessThanOrEqual(20);

    let history: readonly string[] = [];
    for (let i = 0; i < 20; i += 1) {
      history = appendRollingHumour(history, `Quip number ${i}: another nested callback adventure in module${i}.`);
    }
    expect(history).toHaveLength(ROLLING_HUMOUR_WINDOW_SIZE);

    const repeated = "Ah yes, another callback pyramid staring back at us cleanly in `src/a.ts`.";
    const fresh = "OrderService delegates straight to PostgresPool with minimal ceremony.";
    const signature = extractHumourSignature(repeated);
    expect(signature.length).toBeGreaterThan(10);

    expect(computePhraseSimilarity(repeated, repeated)).toBe(1);
    expect(isRepetitiveHumour("Ah yes, another callback pyramid staring right back at us in `src/b.ts`.", [signature])).toBe(
      true
    );
    expect(isRepetitiveHumour(fresh, [signature])).toBe(false);
  });
});
