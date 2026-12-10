import type { NormalizedQuery, QueryIntent } from "./types.js";

/**
 * Locale-independent ASCII/UTF-16 code-unit string comparator so sorting and tie-breaking
 * remain identical across Windows, Linux, and macOS locales.
 */
export function compareStringsDeterministic(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const STOP_WORDS: ReadonlySet<string> = new Set([
  "a",
  "about",
  "above",
  "across",
  "after",
  "all",
  "also",
  "an",
  "and",
  "any",
  "are",
  "as",
  "at",
  "be",
  "because",
  "been",
  "before",
  "being",
  "below",
  "between",
  "both",
  "by",
  "can",
  "could",
  "defined",
  "do",
  "does",
  "during",
  "each",
  "every",
  "explain",
  "files",
  "find",
  "for",
  "from",
  "get",
  "having",
  "how",
  "however",
  "in",
  "into",
  "is",
  "it",
  "just",
  "locate",
  "me",
  "more",
  "most",
  "must",
  "of",
  "on",
  "only",
  "or",
  "other",
  "over",
  "should",
  "show",
  "some",
  "than",
  "that",
  "the",
  "their",
  "them",
  "then",
  "there",
  "these",
  "this",
  "those",
  "through",
  "to",
  "under",
  "until",
  "used",
  "using",
  "via",
  "what",
  "when",
  "where",
  "which",
  "while",
  "who",
  "why",
  "with",
  "within",
  "without",
  "would",
]);

const NL_CONCEPT_SYNONYMS: readonly [readonly string[], readonly string[]][] = [
  [["server", "render"], ["ssr"]],
  [["server", "rendering"], ["ssr"]],
  [["exception"], ["error", "throw"]],
  [["throw"], ["exception", "error"]],
  [["throwing"], ["throw", "exception"]],
  [["endpoint"], ["controller", "mapping", "route"]],
  [["validate"], ["validator", "reject"]],
  [["validator"], ["validate", "reject"]],
  [["reject"], ["validate", "validator", "invalid"]],
  [["debounce"], ["timeout", "timer"]],
  [["debounced"], ["debounce", "timeout"]],
  [["auth"], ["authentication", "authorize"]],
  [["authentication"], ["auth", "authorize"]],
  [["config"], ["configuration", "settings"]],
  [["configuration"], ["config", "settings"]],
  [["database"], ["sqlite", "db"]],
  [["repository"], ["repo"]],
  [["subscribe"], ["listener", "selector"]],
  [["subscribing"], ["subscribe", "listener", "selector"]],
];

/**
 * Generates deterministic software-engineering synonym/abbreviation hints for
 * multi-term natural-language queries without mutating query.tokens.
 */
export function expandNaturalLanguageConceptHints(tokens: readonly string[]): readonly string[] {
  const tokenSet = new Set(tokens.map((t) => t.toLowerCase()));
  const hints = new Set<string>();
  for (const [triggers, expansions] of NL_CONCEPT_SYNONYMS) {
    if (triggers.every((t) => tokenSet.has(t))) {
      for (const exp of expansions) {
        if (!tokenSet.has(exp)) {
          hints.add(exp);
        }
      }
    }
  }
  return Array.from(hints).sort(compareStringsDeterministic);
}

/**
 * Returns a map from each participating query token (within full multi-term triggers)
 * to the concept expansions unlocked by that token set.
 */
export function getTokenConceptExpansions(
  tokens: readonly string[]
): ReadonlyMap<string, readonly string[]> {
  const tokenSet = new Set(tokens.map((t) => t.toLowerCase()));
  const byToken = new Map<string, Set<string>>();
  for (const [triggers, expansions] of NL_CONCEPT_SYNONYMS) {
    if (triggers.every((t) => tokenSet.has(t))) {
      for (const trigger of triggers) {
        let entry = byToken.get(trigger);
        if (entry === undefined) {
          entry = new Set<string>();
          byToken.set(trigger, entry);
        }
        for (const exp of expansions) {
          entry.add(exp);
        }
      }
    }
  }
  const result = new Map<string, readonly string[]>();
  for (const [tok, set] of byToken.entries()) {
    result.set(tok, Array.from(set).sort(compareStringsDeterministic));
  }
  return result;
}

/**
 * Computes a conservative lower-case stem (>= 4 chars) for inflected English/code words
 * (e.g. "deduplicated" -> "deduplicat", "assembled" -> "assembl", "executions" -> "execut")
 * without collapsing distinct short identifiers.
 */
export function stemQueryToken(token: string): string {
  const lower = token.toLowerCase().trim();
  if (lower.length < 5) {
    return lower;
  }
  const rules: readonly [RegExp, string][] = [
    [/ization$/, "iz"],
    [/ations?$/, "at"],
    [/tion$/, "t"],
    [/ated$/, "at"],
    [/ating$/, "at"],
    [/ied$/, "y"],
    [/ies$/, "y"],
    [/ed$/, ""],
    [/ing$/, ""],
    [/ers?$/, "er"],
    [/s$/, ""],
  ];
  for (const [pattern, replacement] of rules) {
    if (pattern.test(lower)) {
      if (pattern.source === "s$" && /(ss|us|is)$/.test(lower)) {
        continue;
      }
      const candidate = lower.replace(pattern, replacement);
      if (candidate.length >= 4) {
        return candidate;
      }
    }
  }
  return lower;
}

const CODE_PATH_EXTENSION_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|pyi|java|json|md|yml|yaml)$/i;

export function splitIdentifierParts(identifier: string): string[] {
  const spaced = identifier
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[_\-./\\:]+/g, " ");
  return spaced
    .split(/\s+/)
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0);
}

export function extractQuotedPhrases(raw: string): string[] {
  const phrases: string[] = [];
  const regex = /"([^"]+)"|'([^']+)'/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(raw)) !== null) {
    const value = (match[1] ?? match[2] ?? "").trim();
    if (value.length > 0) {
      phrases.push(value);
    }
  }
  return phrases;
}

export function normalizeQueryText(
  rawQuery: string,
  classifyFn: (parsed: Omit<NormalizedQuery, "intent">) => QueryIntent
): NormalizedQuery {
  const raw = rawQuery;
  const normalized = rawQuery.replace(/\s+/g, " ").trim();
  const quotedPhrases = extractQuotedPhrases(normalized);

  const rawWords = normalized
    .replace(/["'`(),;!?[\]{}]/g, " ")
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length > 0);

  const pathHints: string[] = [];
  const identifierTokens: string[] = [];
  const tokenSet = new Set<string>();

  for (const word of rawWords) {
    const cleaned = word.replace(/^:+|:+$/g, "");
    if (cleaned.length === 0) {
      continue;
    }

    if (cleaned.includes("/") || cleaned.includes("\\") || CODE_PATH_EXTENSION_RE.test(cleaned)) {
      pathHints.push(cleaned.replace(/\\/g, "/"));
    }

    const lower = cleaned.toLowerCase();
    const isCodeIdentifier =
      /[A-Z]/.test(cleaned) || cleaned.includes("_") || cleaned.includes(".");

    if (!STOP_WORDS.has(lower)) {
      tokenSet.add(lower);
      if (isCodeIdentifier || !/^[a-z]+$/.test(cleaned)) {
        identifierTokens.push(cleaned);
      } else if (cleaned.length >= 2) {
        identifierTokens.push(cleaned);
      }
    }

    for (const part of splitIdentifierParts(cleaned)) {
      if (!STOP_WORDS.has(part) && part.length >= 2) {
        tokenSet.add(part);
      }
    }
  }

  const base = {
    raw,
    normalized,
    tokens: Array.from(tokenSet),
    identifierTokens: Array.from(new Set(identifierTokens)),
    pathHints: Array.from(new Set(pathHints)),
    quotedPhrases,
  };

  return {
    ...base,
    intent: classifyFn(base),
  };
}
