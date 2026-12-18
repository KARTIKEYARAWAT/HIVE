import type { HiveIndexRepository } from "../storage/hiveIndexRepository.js";
import type { StoredArchitectureNodeRecord } from "../storage/types.js";
import { expandNaturalLanguageConceptHints, splitIdentifierParts, stemQueryToken } from "./queryNormalizer.js";
import type { NormalizedQuery, RetrievalCandidate } from "./types.js";

export interface LocalTextEmbedder {
  readonly name: string;
  readonly dimensions: number;
  embed(text: string): Float32Array;
}

function fnv1aHash(str: string, seed = 2166136261): number {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h;
}

function l2Normalize(vec: Float32Array): Float32Array {
  let normSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const v = vec[i] ?? 0;
    normSq += v * v;
  }
  if (normSq <= 1e-12) {
    return vec;
  }
  const inv = 1 / Math.sqrt(normSq);
  for (let i = 0; i < vec.length; i += 1) {
    vec[i] = (vec[i] ?? 0) * inv;
  }
  return vec;
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  let dot = 0;
  for (let i = 0; i < len; i += 1) {
    dot += (a[i] ?? 0) * (b[i] ?? 0);
  }
  return dot;
}

/**
 * Deterministic in-process subword + character-trigram signed-hash embedder.
 * Requires zero vector database, zero external downloads, and <1ms per query.
 */
export class LocalHashedSubwordEmbedder implements LocalTextEmbedder {
  readonly name = "local-hashed-subword-256";
  readonly dimensions = 256;

  embed(text: string): Float32Array {
    const vec = new Float32Array(this.dimensions);
    const parts = splitIdentifierParts(text);
    const seenWeights = new Map<string, number>();

    for (const part of parts) {
      if (part.length < 2) continue;
      seenWeights.set(part, (seenWeights.get(part) ?? 0) + 1.0);
      const stem = stemQueryToken(part);
      if (stem.length >= 4 && stem !== part) {
        seenWeights.set(stem, (seenWeights.get(stem) ?? 0) + 0.7);
      }
      if (part.length >= 4) {
        for (let i = 0; i <= part.length - 3; i += 1) {
          const tri = `#${part.slice(i, i + 3)}`;
          seenWeights.set(tri, (seenWeights.get(tri) ?? 0) + 0.25);
        }
      }
    }

    for (const [feat, weight] of seenWeights.entries()) {
      const idx = fnv1aHash(feat, 0x811c9dc5) % this.dimensions;
      const sign = (fnv1aHash(feat, 0x01000193) & 1) === 0 ? 1 : -1;
      vec[idx] = (vec[idx] ?? 0) + sign * weight;
    }

    return l2Normalize(vec);
  }
}

export interface OptionalExternalEmbeddingAdapter {
  readonly name: string;
  embedTexts(texts: readonly string[], signal?: AbortSignal): Promise<readonly Float32Array[]>;
}

/**
 * Optional local Ollama /api/embed adapter (disabled by default; used only when explicitly requested).
 */
export class OllamaEmbeddingAdapter implements OptionalExternalEmbeddingAdapter {
  readonly name: string;
  private readonly endpoint: string;
  private readonly model: string;

  constructor(options: { readonly endpoint: string; readonly model: string }) {
    this.endpoint = options.endpoint.replace(/\/+$/, "");
    this.model = options.model;
    this.name = `ollama:${options.model}`;
  }

  async embedTexts(
    texts: readonly string[],
    signal?: AbortSignal
  ): Promise<readonly Float32Array[]> {
    const res = await fetch(`${this.endpoint}/api/embed`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: this.model, input: texts }),
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) {
      throw new Error(`Ollama embeddings HTTP ${res.status}`);
    }
    const json = (await res.json()) as { readonly embeddings?: unknown };
    if (!Array.isArray(json.embeddings)) {
      throw new Error("Invalid Ollama embeddings payload");
    }
    return json.embeddings.map((row) =>
      Array.isArray(row) ? Float32Array.from(row.map((n) => Number(n) || 0)) : new Float32Array(0)
    );
  }
}

function loadArchNodesByRelPath(
  repository: HiveIndexRepository | undefined
): ReadonlyMap<string, readonly StoredArchitectureNodeRecord[]> {
  const map = new Map<string, StoredArchitectureNodeRecord[]>();
  if (!repository || repository.isClosed()) {
    return map;
  }
  const fileById = new Map(repository.getAllFiles().map((f) => [f.id, f.relativePath]));
  for (const node of repository.getAllArchitectureNodes()) {
    const rel = fileById.get(node.fileId);
    if (!rel) continue;
    const arr = map.get(rel) ?? [];
    arr.push(node);
    map.set(rel, arr);
  }
  return map;
}

const ARCH_QUERY_LAYER_HINTS: ReadonlyArray<{
  readonly queryTerms: readonly string[];
  readonly targetLayers: readonly string[];
}> = [
  { queryTerms: ["route", "endpoint", "api", "http", "post", "get", "controller", "handler"], targetLayers: ["express_route", "controller", "frontend_api"] },
  { queryTerms: ["service", "business", "logic", "workflow"], targetLayers: ["service"] },
  { queryTerms: ["database", "db", "sql", "query", "table", "repository", "entity", "jpa", "persist"], targetLayers: ["repository", "entity", "database_query"] },
  { queryTerms: ["button", "click", "ui", "frontend", "react", "component", "form", "submit"], targetLayers: ["ui_event", "frontend_api"] },
];

export function applyLocalEmbeddingsAndReranking(options: {
  readonly candidates: readonly RetrievalCandidate[];
  readonly query: NormalizedQuery;
  readonly repository: HiveIndexRepository | undefined;
  readonly useLocalEmbeddings: boolean;
  readonly useReranking: boolean;
  readonly embedder?: LocalTextEmbedder;
}): readonly RetrievalCandidate[] {
  const { candidates, query, repository, useLocalEmbeddings, useReranking } = options;
  if ((!useLocalEmbeddings && !useReranking) || candidates.length === 0) {
    return candidates;
  }

  const embedder = options.embedder ?? new LocalHashedSubwordEmbedder();
  const expandedHints =
    query.tokens.length >= 2 ? expandNaturalLanguageConceptHints(query.tokens) : [];
  const enrichedQueryText = [query.raw, ...query.identifierTokens, ...expandedHints].join(" ");
  const queryVec = useLocalEmbeddings ? embedder.embed(enrichedQueryText) : null;
  const archByRel = loadArchNodesByRelPath(repository);

  const queryTermSet = new Set(query.tokens.map((t) => t.toLowerCase()));
  const desiredLayers = new Set<string>();
  for (const rule of ARCH_QUERY_LAYER_HINTS) {
    if (rule.queryTerms.some((term) => queryTermSet.has(term))) {
      for (const layer of rule.targetLayers) {
        desiredLayers.add(layer);
      }
    }
  }

  const rescored = candidates.map((candidate) => {
    const archNodes = archByRel.get(candidate.relativePath) ?? [];
    const archText = archNodes
      .map((n) => `${n.layer} ${n.framework} ${n.name} ${n.routePath ?? ""} ${n.tableOrEntity ?? ""}`)
      .join(" ");

    let score = candidate.score;
    const extraReasons = [...candidate.rankingReasons];

    if (useLocalEmbeddings && queryVec !== null && candidate.score >= 0.30) {
      const docText = [
        candidate.relativePath,
        candidate.symbolName ?? "",
        candidate.signature ?? "",
        candidate.relationshipContext?.join(" ") ?? "",
        candidate.bodyMatchedTerms?.join(" ") ?? "",
        archText,
      ].join(" ");
      const docVec = embedder.embed(docText);
      const sim = Math.max(0, cosineSimilarity(queryVec, docVec));
      // Conservative boost above threshold so out-of-scope negative queries stay insufficient
      if (sim > 0.25) {
        const boost = Number((sim * 0.22).toFixed(4));
        score += boost;
        extraReasons.push(`local-embedding sim=${sim.toFixed(2)} (+${boost.toFixed(2)})`);
      }
    }

    if (useReranking && candidate.score >= 0.30) {
      // Multi-channel consensus bonus
      if (candidate.matchedMethods.length >= 2) {
        score += 0.12;
        extraReasons.push("rerank:multi-channel-consensus (+0.12)");
      }
      // Architecture layer alignment bonus
      if (desiredLayers.size > 0 && archNodes.some((n) => desiredLayers.has(n.layer))) {
        score += 0.14;
        extraReasons.push("rerank:architecture-layer-alignment (+0.14)");
      }
      // Exact identifier / symbol stem bonus
      const symLower = (candidate.symbolName ?? "").toLowerCase();
      if (
        symLower !== "" &&
        query.identifierTokens.some((id) => symLower === id.toLowerCase())
      ) {
        score += 0.18;
        extraReasons.push("rerank:exact-identifier-symbol (+0.18)");
      }
    }

    return {
      ...candidate,
      score: Number(score.toFixed(4)),
      rankingReasons: extraReasons,
    };
  });

  return rescored.sort((a, b) => {
    const diff = b.score - a.score;
    if (Math.abs(diff) > 1e-6) {
      return diff;
    }
    if (a.relativePath !== b.relativePath) {
      return a.relativePath.localeCompare(b.relativePath);
    }
    return a.startLine - b.startLine;
  });
}
