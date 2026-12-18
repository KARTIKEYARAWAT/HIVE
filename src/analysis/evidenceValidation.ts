import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";
import type { FastInvestigationResult, StructuredTraceHop } from "./fastInvestigationEngine.js";
import type { CertaintyTier } from "./compactContextBuilder.js";
import type {
  NavigationSourceReference,
  SupportedLanguage,
  VerifiedEvidenceRecord,
  EvidenceVerificationStatus,
  ExecutionFlowNodeItem,
  GroundedClaimItem,
  VerifiableAnswerPayload,
} from "../contracts/messages.js";
import type { HiveIndexRepository } from "../storage/hiveIndexRepository.js";
import { computeContentHash } from "../storage/persistentIndexer.js";
import { isSensitiveRelativePath, normalizeFsPath } from "../workspace/fileFilter.js";
import type { WorkspaceRoot } from "../workspace/types.js";

const DEFAULT_EXCERPT_LIMIT_LINES = 45;

export function inferLanguageFromPath(relativePath: string): SupportedLanguage | "sql" | "text" {
  const lower = relativePath.toLowerCase();
  if (lower.endsWith(".tsx")) return "tsx";
  if (lower.endsWith(".ts") || lower.endsWith(".mts") || lower.endsWith(".cts")) return "typescript";
  if (lower.endsWith(".jsx")) return "jsx";
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) return "javascript";
  if (lower.endsWith(".java")) return "java";
  if (lower.endsWith(".py") || lower.endsWith(".pyi")) return "python";
  if (lower.endsWith(".sql")) return "sql";
  return "text";
}

export function mapCertaintyTierToStatus(tier: CertaintyTier | string): EvidenceVerificationStatus {
  if (tier === "directly_established" || tier === "confirmed" || tier === "VERIFIED") {
    return "VERIFIED";
  }
  if (tier === "strongly_inferred" || tier === "probable" || tier === "ambiguous" || tier === "INFERRED") {
    return "INFERRED";
  }
  if (tier === "STALE") {
    return "STALE";
  }
  return "UNVERIFIED";
}

function stableEvidenceId(parts: readonly string[]): string {
  return `ev_${createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 10)}`;
}

export interface RawClaimInput {
  readonly claimId?: string;
  readonly statement: string;
  readonly citedEvidenceIds?: readonly string[];
  readonly claimedFilePath?: string;
  readonly claimedSymbol?: string;
  readonly claimedLine?: number;
  readonly claimedRelation?: string;
  readonly origin?: "deterministic" | "llm";
}

export interface EvidenceValidationDeps {
  readonly getRoots: () => readonly WorkspaceRoot[];
  readonly getRepository: () => HiveIndexRepository | undefined;
}

export class EvidenceValidator {
  private readonly getRoots: () => readonly WorkspaceRoot[];
  private readonly getRepository: () => HiveIndexRepository | undefined;

  constructor(deps: EvidenceValidationDeps) {
    this.getRoots = deps.getRoots;
    this.getRepository = deps.getRepository;
  }

  private resolveRootForRef(ref: {
    readonly rootId?: string;
    readonly rootName?: string;
  }): WorkspaceRoot | undefined {
    const roots = this.getRoots();
    if (ref.rootId) {
      const byId = roots.find((r) => r.id === ref.rootId);
      if (byId) return byId;
    }
    if (ref.rootName) {
      const matches = roots.filter((r) => r.name === ref.rootName);
      if (matches.length === 1) return matches[0];
    }
    return roots.length === 1 ? roots[0] : undefined;
  }

  private resolveSafePath(root: WorkspaceRoot, relativePath: string): string | null {
    const cleanRel = relativePath.replace(/\\/g, "/");
    if (cleanRel.trim() === "" || path.isAbsolute(cleanRel) || isSensitiveRelativePath(cleanRel)) {
      return null;
    }
    const resolved = path.resolve(root.rootPath, cleanRel);
    const normRoot = path.resolve(root.rootPath);
    if (resolved !== normRoot && !resolved.startsWith(normRoot + path.sep)) {
      return null;
    }
    return resolved;
  }

  async validateEvidenceRecord(record: VerifiedEvidenceRecord): Promise<VerifiedEvidenceRecord> {
    if (isSensitiveRelativePath(record.relativePath)) {
      return {
        ...record,
        status: "UNVERIFIED",
        excerpt: "[Redacted sensitive path]",
        statusReason: "Sensitive file path is excluded from evidence inspection.",
      };
    }

    const root = this.resolveRootForRef(record);
    if (!root) {
      return {
        ...record,
        status: "UNVERIFIED",
        statusReason: "Workspace root could not be uniquely resolved for revalidation.",
      };
    }

    const absPath = this.resolveSafePath(root, record.relativePath);
    if (!absPath) {
      return {
        ...record,
        status: "UNVERIFIED",
        statusReason: "Evidence path escapes workspace containment or is invalid.",
      };
    }

    const repo = this.getRepository();
    const snap = repo && !repo.isClosed() ? repo.getIndexSnapshot() : null;

    let diskText: string;
    try {
      const stat = await fs.stat(absPath);
      if (!stat.isFile()) {
        return {
          ...record,
          status: "STALE",
          statusReason: "Referenced path is no longer a regular file on disk.",
        };
      }
      diskText = await fs.readFile(absPath, "utf8");
    } catch {
      // Check if file was renamed/moved by matching contentHash inside index
      if (snap && record.contentHash) {
        const renamed = snap.files.find((f) => f.contentHash === record.contentHash);
        if (renamed) {
          return {
            ...record,
            status: "STALE",
            statusReason: `Original path "${record.relativePath}" missing; matching content hash exists at "${renamed.relativePath}".`,
          };
        }
      }
      return {
        ...record,
        status: "STALE",
        statusReason: `Source file "${record.relativePath}" does not exist on disk (deleted or moved).`,
      };
    }

    const currentHash = computeContentHash(diskText);
    const lines = diskText.split(/\r?\n/);

    if (record.contentHash && currentHash !== record.contentHash) {
      return {
        ...record,
        status: "STALE",
        statusReason: `File content changed since evidence capture (indexed ${record.contentHash.slice(0, 8)} != disk ${currentHash.slice(0, 8)}).`,
      };
    }

    if (
      !Number.isInteger(record.startLine) ||
      !Number.isInteger(record.endLine) ||
      record.startLine < 1 ||
      record.endLine < record.startLine ||
      record.startLine > lines.length
    ) {
      return {
        ...record,
        status: "UNVERIFIED",
        statusReason: `Requested line range L${record.startLine}-L${record.endLine} is invalid for ${lines.length}-line file.`,
      };
    }

    const clampedEnd = Math.min(lines.length, record.endLine);
    const slice = lines
      .slice(record.startLine - 1, Math.min(clampedEnd, record.startLine + DEFAULT_EXCERPT_LIMIT_LINES - 1))
      .join("\n");

    // Check indexed symbol consistency if symbolName is specified
    let symbolVerified = true;
    let symbolMismatchReason: string | null = null;
    if (record.symbolName && snap) {
      const candidates = snap.symbolsByNameLower.get(record.symbolName.toLowerCase()) ?? [];
      const matchingFileSym = candidates.find((s) => {
        const f = snap.fileById.get(s.fileId);
        return f?.relativePath === record.relativePath;
      });
      if (!matchingFileSym) {
        symbolVerified = false;
        symbolMismatchReason = `Symbol "${record.symbolName}" not found in "${record.relativePath}" in current SQLite index.`;
      } else if (
        matchingFileSym.endLine < record.startLine ||
        matchingFileSym.startLine > clampedEnd
      ) {
        symbolVerified = false;
        symbolMismatchReason = `Symbol "${record.symbolName}" moved to L${matchingFileSym.startLine}-L${matchingFileSym.endLine}.`;
      }
    } else if (record.symbolName) {
      // Without repository snapshot, require symbol token in the excerpt or adjacent lines
      if (!slice.includes(record.symbolName)) {
        symbolVerified = false;
        symbolMismatchReason = `Symbol token "${record.symbolName}" absent from target range L${record.startLine}-L${clampedEnd}.`;
      }
    }

    if (!symbolVerified) {
      return {
        ...record,
        status: record.contentHash ? "STALE" : "UNVERIFIED",
        statusReason: symbolMismatchReason ?? "Symbol could not be verified at cited range.",
      };
    }

    // Never elevate an explicit UNVERIFIED deterministic gap or INFERRED link via disk presence alone
    const nextStatus: EvidenceVerificationStatus =
      record.status === "UNVERIFIED"
        ? "UNVERIFIED"
        : record.status === "INFERRED"
          ? "INFERRED"
          : "VERIFIED";

    return {
      ...record,
      endLine: clampedEnd,
      excerpt: record.excerpt && record.excerpt.trim().length > 0 ? record.excerpt : slice,
      contentHash: currentHash,
      status: nextStatus,
      statusReason:
        nextStatus === "VERIFIED"
          ? "Directly verified against disk file, range bounds, and SHA-256 hash."
          : nextStatus === "INFERRED"
            ? record.statusReason ?? "Source lines verified; relationship link is inferred."
            : record.statusReason ?? "Insufficient structural evidence.",
    };
  }

  async validateAllEvidence(
    records: readonly VerifiedEvidenceRecord[]
  ): Promise<readonly VerifiedEvidenceRecord[]> {
    return Promise.all(records.map((r) => this.validateEvidenceRecord(r)));
  }

  validateClaimsAgainstEvidence(
    claims: readonly RawClaimInput[],
    validatedEvidence: readonly VerifiedEvidenceRecord[]
  ): readonly GroundedClaimItem[] {
    const byId = new Map(validatedEvidence.map((ev) => [ev.evidenceId, ev]));

    return claims.map((claim, idx) => {
      const claimId = claim.claimId ?? `claim_${idx + 1}`;
      const matchedRecords: VerifiedEvidenceRecord[] = [];
      for (const eid of claim.citedEvidenceIds ?? []) {
        const found = byId.get(eid);
        if (found) matchedRecords.push(found);
      }

      // If claim cites file path or symbol without explicit IDs, match conservatively against validatedEvidence
      if (matchedRecords.length === 0 && (claim.claimedFilePath || claim.claimedSymbol)) {
        for (const ev of validatedEvidence) {
          const pathMatch =
            !claim.claimedFilePath || ev.relativePath === claim.claimedFilePath.replace(/\\/g, "/");
          const symMatch =
            !claim.claimedSymbol ||
            ev.symbolName?.toLowerCase() === claim.claimedSymbol.toLowerCase();
          const lineMatch =
            claim.claimedLine === undefined ||
            (claim.claimedLine >= ev.startLine && claim.claimedLine <= ev.endLine);
          if (pathMatch && symMatch && lineMatch) {
            matchedRecords.push(ev);
          }
        }
      }

      if (matchedRecords.length === 0) {
        return {
          claimId,
          statement: claim.statement,
          evidenceIds: [],
          status: "UNVERIFIED",
          supportNote:
            claim.claimedFilePath || claim.claimedSymbol
              ? `No retrieved evidence verifies ${claim.claimedFilePath ?? claim.claimedSymbol}${claim.claimedLine ? `:L${claim.claimedLine}` : ""}.`
              : "Claim lacks cited evidence IDs.",
        };
      }

      // Explicitly check whether claimed file, symbol, or line conflicts with retrieved evidence
      for (const ev of matchedRecords) {
        if (
          claim.claimedFilePath &&
          ev.relativePath !== claim.claimedFilePath.replace(/\\/g, "/")
        ) {
          return {
            claimId,
            statement: claim.statement,
            evidenceIds: [ev.evidenceId],
            status: "UNVERIFIED",
            supportNote: `Claimed file "${claim.claimedFilePath}" mismatches retrieved file "${ev.relativePath}".`,
          };
        }
        if (
          claim.claimedLine !== undefined &&
          (claim.claimedLine < ev.startLine || claim.claimedLine > ev.endLine)
        ) {
          return {
            claimId,
            statement: claim.statement,
            evidenceIds: [ev.evidenceId],
            status: "UNVERIFIED",
            supportNote: `Claimed line L${claim.claimedLine} falls outside retrieved evidence range L${ev.startLine}-L${ev.endLine}.`,
          };
        }
        if (
          claim.claimedSymbol &&
          ev.symbolName &&
          ev.symbolName.toLowerCase() !== claim.claimedSymbol.toLowerCase() &&
          !ev.excerpt.includes(claim.claimedSymbol)
        ) {
          return {
            claimId,
            statement: claim.statement,
            evidenceIds: [ev.evidenceId],
            status: "UNVERIFIED",
            supportNote: `Claimed symbol "${claim.claimedSymbol}" is not present in evidence ${ev.evidenceId}.`,
          };
        }
        if (
          claim.claimedRelation &&
          ev.relationshipType &&
          ev.relationshipType !== claim.claimedRelation &&
          claim.origin === "llm" &&
          ev.status !== "VERIFIED"
        ) {
          return {
            claimId,
            statement: claim.statement,
            evidenceIds: [ev.evidenceId],
            status: "UNVERIFIED",
            supportNote: `Claimed relation "${claim.claimedRelation}" is not directly verified by ${ev.relationshipType}.`,
          };
        }
      }

      if (matchedRecords.some((ev) => ev.status === "STALE")) {
        return {
          claimId,
          statement: claim.statement,
          evidenceIds: matchedRecords.map((ev) => ev.evidenceId),
          status: "STALE",
          supportNote: "Supporting source evidence changed on disk or index since collection.",
        };
      }

      if (matchedRecords.every((ev) => ev.status === "UNVERIFIED")) {
        return {
          claimId,
          statement: claim.statement,
          evidenceIds: matchedRecords.map((ev) => ev.evidenceId),
          status: "UNVERIFIED",
          supportNote: "Supporting evidence itself is marked UNVERIFIED.",
        };
      }

      // LLM-origin assumptions are never promoted to VERIFIED; valid VERIFIED or INFERRED backing maps LLM claims to INFERRED unless conflicted/stale.
      const allVerified = matchedRecords.every((ev) => ev.status === "VERIFIED");
      const anyGrounded = matchedRecords.some(
        (ev) => ev.status === "VERIFIED" || ev.status === "INFERRED"
      );
      const status: EvidenceVerificationStatus =
        claim.origin === "llm"
          ? anyGrounded
            ? "INFERRED"
            : "UNVERIFIED"
          : allVerified
            ? "VERIFIED"
            : anyGrounded
              ? "INFERRED"
              : "UNVERIFIED";

      return {
        claimId,
        statement: claim.statement,
        evidenceIds: matchedRecords.map((ev) => ev.evidenceId),
        status,
        supportNote:
          status === "VERIFIED"
            ? `Directly supported by ${matchedRecords.map((e) => e.evidenceId).join(", ")}.`
            : `Inferred across ${matchedRecords.map((e) => e.evidenceId).join(", ")}; review cited lines.`,
      };
    });
  }

  async buildVerifiableAnswer(options: {
    readonly answerId: string;
    readonly result: FastInvestigationResult;
    readonly stageOverride?: VerifiableAnswerPayload["stage"];
  }): Promise<VerifiableAnswerPayload> {
    const { answerId, result } = options;
    const rawEvidence: VerifiedEvidenceRecord[] = [];
    const seenKeys = new Set<string>();

    for (const item of result.contextBundle.items) {
      if (isSensitiveRelativePath(item.relativePath)) continue;
      const key = `${item.rootId ?? ""}:${item.relativePath}:${item.startLine}:${item.endLine}:${item.symbolName ?? ""}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      const id = stableEvidenceId([
        item.relativePath,
        String(item.startLine),
        String(item.endLine),
        item.symbolName ?? "",
      ]);
      const highlightLine = item.startLine;
      rawEvidence.push({
        evidenceId: id,
        ...(item.rootId ? { rootId: item.rootId } : {}),
        ...(item.rootName ? { rootName: item.rootName } : {}),
        relativePath: item.relativePath,
        language: inferLanguageFromPath(item.relativePath),
        symbolName: item.symbolName,
        symbolType: item.symbolType,
        startLine: item.startLine,
        endLine: item.endLine,
        highlightedLines: [highlightLine],
        excerpt: item.snippet,
        contentHash: item.sourceVersionOrHash,
        evidenceCategory:
          item.relationshipType === "definition"
            ? "definition"
            : item.relationshipType.includes("trace") || item.relationshipType.includes("controller") || item.relationshipType.includes("service")
              ? "architecture_hop"
              : "source_match",
        relationshipType: item.relationshipType,
        status: mapCertaintyTierToStatus(item.certaintyStatus),
        statusReason: null,
      });
    }

    // Validate all evidence live against filesystem & index hashes
    const validatedEvidence = await this.validateAllEvidence(rawEvidence);
    const evByPathLine = new Map<string, VerifiedEvidenceRecord>();
    for (const ev of validatedEvidence) {
      evByPathLine.set(`${ev.relativePath}:${ev.startLine}`, ev);
      if (!evByPathLine.has(ev.relativePath)) {
        evByPathLine.set(ev.relativePath, ev);
      }
    }

    // Build compact ExecutionFlowNodeItem chain with linked evidenceIds & clickable NavigationSourceReference
    const flowNodes = buildExecutionFlowNodes(result.traceHops, validatedEvidence, evByPathLine);

    // Derive deterministic claims bound to evidence IDs + check any LLM explanation text
    const rawClaims: RawClaimInput[] = [];
    for (const hop of result.traceHops) {
      const matchedEv =
        (hop.sourceRef &&
          (evByPathLine.get(`${hop.sourceRef.relativePath}:${hop.sourceRef.startLine}`) ??
            evByPathLine.get(hop.sourceRef.relativePath))) ??
        undefined;
      rawClaims.push({
        statement: `${hop.fromLayer} -> ${hop.toLayer}: ${hop.reason}`,
        ...(matchedEv ? { citedEvidenceIds: [matchedEv.evidenceId] } : {}),
        ...(hop.sourceRef ? { claimedFilePath: hop.sourceRef.relativePath, claimedLine: hop.sourceRef.startLine } : {}),
        claimedRelation: hop.edgeKind,
        origin: "deterministic",
      });
    }
    if (rawClaims.length === 0 && validatedEvidence.length > 0) {
      for (const ev of validatedEvidence.slice(0, 6)) {
        rawClaims.push({
          statement: `Located ${ev.symbolName ?? ev.relativePath} (${ev.symbolType}) at ${ev.relativePath}:L${ev.startLine}-L${ev.endLine}`,
          citedEvidenceIds: [ev.evidenceId],
          claimedFilePath: ev.relativePath,
          ...(ev.symbolName ? { claimedSymbol: ev.symbolName } : {}),
          claimedLine: ev.startLine,
          origin: "deterministic",
        });
      }
    }
    if (result.metrics.modelCallsCount > 0 && result.explanationText.trim().length > 0) {
      // Associate LLM narrative claim with all supporting evidence IDs so it stays marked INFERRED/UNVERIFIED
      const topIds = validatedEvidence.filter((e) => e.status === "VERIFIED").map((e) => e.evidenceId);
      rawClaims.push({
        statement: result.explanationText.split(/\r?\n/)[0] ?? result.explanationText,
        citedEvidenceIds: topIds,
        origin: "llm",
      });
    }

    const claims = this.validateClaimsAgainstEvidence(rawClaims, validatedEvidence);

    const uncertainties: string[] = [
      ...result.unverifiedGaps,
      ...validatedEvidence
        .filter((e) => e.status === "STALE" || e.status === "UNVERIFIED")
        .map((e) => `${e.relativePath}:L${e.startLine} [${e.status}] — ${e.statusReason ?? ""}`),
    ];
    if (result.ambiguousMatches.length > 0) {
      uncertainties.push(...result.ambiguousMatches);
    }

    const directAnswer =
      result.insufficientEvidence
        ? `Insufficient verified evidence in the indexed workspace to answer "${result.query}" reliably.`
        : result.explanationText.split(/\r?\n/).slice(0, 2).join(" ").trim() ||
          `Located ${validatedEvidence.length} code evidence block(s) across ${new Set(validatedEvidence.map((e) => e.relativePath)).size} file(s).`;

    const suggestedNext =
      uncertainties.length > 0
        ? "Inspect any flagged STALE/UNVERIFIED steps or run Workspace Scan if files changed recently."
        : flowNodes.length > 0
          ? `Click a node above to open ${flowNodes[flowNodes.length - 1]?.label ?? "the target implementation"} or run Change Impact on the main symbol.`
          : null;

    const verifiedCount = validatedEvidence.filter((e) => e.status === "VERIFIED").length;
    const inferredCount = validatedEvidence.filter((e) => e.status === "INFERRED").length;
    const unverifiedCount = validatedEvidence.filter((e) => e.status === "UNVERIFIED").length;
    const staleCount = validatedEvidence.filter((e) => e.status === "STALE").length;

    return {
      answerId,
      query: result.query,
      intent: result.plan.intent,
      stage:
        options.stageOverride ??
        (result.status === "cancelled" ? "cancelled" : "validated"),
      evidence: validatedEvidence,
      flowNodes,
      claims,
      sections: {
        directAnswer,
        explanation: result.explanationText,
        uncertainties: Array.from(new Set(uncertainties)),
        suggestedNext,
      },
      validationSummary: {
        verifiedCount,
        inferredCount,
        unverifiedCount,
        staleCount,
        totalClaims: claims.length,
        unsupportedClaims: claims.filter((c) => c.status === "UNVERIFIED").length,
      },
      durationMs: Math.round(result.metrics.totalLatencyMs),
    };
  }
}

function findMatchingEvidenceId(
  ref: NavigationSourceReference | null,
  evByPathLine: ReadonlyMap<string, VerifiedEvidenceRecord>
): string | null {
  if (!ref) return null;
  const exact = evByPathLine.get(`${ref.relativePath}:${ref.startLine}`);
  if (exact) return exact.evidenceId;
  return evByPathLine.get(ref.relativePath)?.evidenceId ?? null;
}

function buildExecutionFlowNodes(
  hops: readonly StructuredTraceHop[],
  evidence: readonly VerifiedEvidenceRecord[],
  evByPathLine: ReadonlyMap<string, VerifiedEvidenceRecord>
): readonly ExecutionFlowNodeItem[] {
  const nodes: ExecutionFlowNodeItem[] = [];
  if (hops.length === 0) {
    // Fallback compact node list from primary evidence definitions when trace hops aren't present
    for (let i = 0; i < Math.min(4, evidence.length); i += 1) {
      const ev = evidence[i]!;
      nodes.push({
        nodeId: `flow_${i + 1}`,
        layer: ev.symbolType,
        label: ev.symbolName ?? path.posix.basename(ev.relativePath),
        relationToNext: i < Math.min(4, evidence.length) - 1 ? "related_evidence" : null,
        status: ev.status,
        evidenceId: ev.evidenceId,
        sourceRef: {
          ...(ev.rootId ? { rootId: ev.rootId } : {}),
          ...(ev.rootName ? { rootName: ev.rootName } : {}),
          relativePath: ev.relativePath,
          startLine: ev.startLine,
          endLine: ev.endLine,
          symbolName: ev.symbolName,
          symbolKind: ev.symbolType,
        },
      });
    }
    return nodes;
  }

  for (let i = 0; i < hops.length; i += 1) {
    const hop = hops[i]!;
    const srcStatus = mapCertaintyTierToStatus(hop.certainty);
    if (i === 0) {
      nodes.push({
        nodeId: `flow_src_${i}`,
        layer: hop.fromLayer,
        label: hop.sourceRef?.symbolName ?? hop.sourceRef?.relativePath ?? hop.fromLayer,
        relationToNext: hop.edgeKind,
        status: srcStatus,
        evidenceId: findMatchingEvidenceId(hop.sourceRef, evByPathLine),
        sourceRef: hop.sourceRef,
      });
    } else if (nodes.length > 0) {
      const prev = nodes[nodes.length - 1]!;
      nodes[nodes.length - 1] = {
        ...prev,
        relationToNext: hop.edgeKind,
      };
    }

    nodes.push({
      nodeId: `flow_tgt_${i}`,
      layer: hop.toLayer,
      label:
        hop.targetRef?.symbolName ??
        (hop.targetRef ? path.posix.basename(hop.targetRef.relativePath) : hop.reason.slice(0, 48)),
      relationToNext: null,
      status: srcStatus,
      evidenceId: findMatchingEvidenceId(hop.targetRef, evByPathLine),
      sourceRef: hop.targetRef,
    });
  }

  return nodes;
}

export function normalizeRootComparisonKey(p: string): string {
  const norm = normalizeFsPath(p);
  return process.platform === "win32" ? norm.toLowerCase() : norm;
}
