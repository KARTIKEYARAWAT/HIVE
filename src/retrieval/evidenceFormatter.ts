import type { NormalizedQuery, RetrievedEvidence } from "./types.js";

/**
 * Formats retrieved source evidence into a compact, citation-preserving RAG prompt block.
 */
export function formatEvidenceContext(
  query: NormalizedQuery,
  evidence: readonly RetrievedEvidence[],
  insufficientEvidence: boolean,
  insufficiencyReason: string | null
): string {
  if (insufficientEvidence || evidence.length === 0) {
    return [
      `# HIVE Retrieval Context`,
      `Query: ${query.normalized} (intent: ${query.intent})`,
      `Status: INSUFFICIENT_EVIDENCE`,
      `Reason: ${insufficiencyReason ?? "No relevant evidence found."}`,
    ].join("\n");
  }

  const blocks = evidence.map((item, idx) => {
    const symbolPart =
      item.symbolName !== null
        ? ` | symbol: ${item.symbolName}${item.symbolKind !== null ? ` (${item.symbolKind})` : ""}`
        : "";
    const methodsPart = item.matchedMethods.join("+");
    const header = `[${idx + 1}] ${item.relativePath}:L${item.startLine}-L${item.endLine}${symbolPart} | method: ${methodsPart} | score: ${item.score.toFixed(2)}`;
    const reason = `Reason: ${item.rankingExplanation}`;
    return `${header}\n${reason}\n\`\`\`\n${item.snippet}\n\`\`\``;
  });

  return [
    `# HIVE Retrieval Context`,
    `Query: ${query.normalized} (intent: ${query.intent})`,
    `Evidence items: ${evidence.length}`,
    "",
    ...blocks,
  ].join("\n");
}
