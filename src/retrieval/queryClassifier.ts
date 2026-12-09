import type { NormalizedQuery, QueryIntent } from "./types.js";

const DEPENDENCY_KEYWORDS = /\b(import|imports|imported|export|exports|exported|depend|depends|dependency|dependencies|calls|called|caller|callers|extends|implements|inherits|references|used by)\b/i;
const DECLARATION_KEYWORDS = /\b(class|classes|interface|interfaces|function|functions|method|methods|enum|type|struct|constructor|def)\b/i;

export function classifyQueryIntent(query: Omit<NormalizedQuery, "intent">): QueryIntent {
  if (query.normalized.length === 0) {
    return "text";
  }

  if (query.pathHints.length > 0 && query.normalized.split(/\s+/).length <= 3) {
    return "file_path";
  }

  if (DEPENDENCY_KEYWORDS.test(query.normalized)) {
    return "dependency";
  }

  if (query.quotedPhrases.length > 0 && query.identifierTokens.length <= 1) {
    return "text";
  }

  if (DECLARATION_KEYWORDS.test(query.normalized) && query.identifierTokens.length >= 1) {
    return "class_function";
  }

  // Single identifier-like token (PascalCase, camelCase, snake_case, or dot-qualified)
  if (
    query.identifierTokens.length === 1 &&
    query.normalized.split(/\s+/).length <= 2 &&
    (/[A-Z_]/.test(query.identifierTokens[0] ?? "") || (query.identifierTokens[0] ?? "").includes("."))
  ) {
    return "symbol";
  }

  if (query.pathHints.length > 0) {
    return "file_path";
  }

  if (query.tokens.length <= 2 && query.identifierTokens.length >= 1) {
    return "symbol";
  }

  return "hybrid";
}
