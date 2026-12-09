import type { NormalizedQuery, QueryIntent } from "./types.js";

const STOP_WORDS: ReadonlySet<string> = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "can",
  "defined",
  "do",
  "does",
  "explain",
  "file",
  "files",
  "find",
  "for",
  "from",
  "get",
  "how",
  "in",
  "into",
  "is",
  "it",
  "locate",
  "me",
  "of",
  "on",
  "or",
  "search",
  "show",
  "that",
  "the",
  "this",
  "to",
  "what",
  "where",
  "which",
  "who",
  "why",
  "with",
]);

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
