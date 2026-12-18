import type { JSX } from "react";
import type { SupportedLanguage } from "../../contracts/messages.js";

export type CodeLanguageKind = SupportedLanguage | "sql" | "text";

export interface HighlightedToken {
  readonly kind: "plain" | "keyword" | "string" | "comment" | "number" | "annotation" | "type";
  readonly text: string;
}

const KEYWORDS_COMMON = new Set([
  "async", "await", "break", "case", "catch", "class", "const", "continue", "default",
  "delete", "do", "else", "enum", "export", "extends", "false", "finally", "for", "from",
  "function", "if", "implements", "import", "in", "instanceof", "interface", "let", "new",
  "null", "of", "package", "private", "protected", "public", "readonly", "return", "static",
  "super", "switch", "this", "throw", "throws", "true", "try", "type", "typeof", "undefined",
  "var", "void", "while", "with", "yield", "def", "None", "True", "False", "self", "lambda",
  "SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE", "JOIN",
]);

const TOKEN_PATTERN =
  /(\/\/.*$|#.*$|--.*$|`(?:\\.|[^`])*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|@[A-Za-z_][A-Za-z0-9_]*|\b\d+(?:\.\d+)?\b|\b[A-Z][A-Za-z0-9_]*\b|\b[A-Za-z_$][A-Za-z0-9_$]*\b)/;

export function tokenizeCodeLine(line: string, language: CodeLanguageKind): readonly HighlightedToken[] {
  if (line.length === 0) {
    return [{ kind: "plain", text: "" }];
  }

  const tokens: HighlightedToken[] = [];
  let cursor = 0;

  while (cursor < line.length) {
    const slice = line.slice(cursor);
    const match = TOKEN_PATTERN.exec(slice);
    if (!match || match.index === undefined) {
      tokens.push({ kind: "plain", text: slice });
      break;
    }

    if (match.index > 0) {
      tokens.push({ kind: "plain", text: slice.slice(0, match.index) });
    }

    const lexeme = match[0];
    let kind: HighlightedToken["kind"] = "plain";

    if (
      lexeme.startsWith("//") ||
      (language === "python" && lexeme.startsWith("#")) ||
      (language === "sql" && lexeme.startsWith("--"))
    ) {
      kind = "comment";
    } else if (lexeme.startsWith("\"") || lexeme.startsWith("'") || lexeme.startsWith("`")) {
      kind = "string";
    } else if (lexeme.startsWith("@")) {
      kind = "annotation";
    } else if (/^\d/.test(lexeme)) {
      kind = "number";
    } else if (KEYWORDS_COMMON.has(lexeme) || KEYWORDS_COMMON.has(lexeme.toUpperCase())) {
      kind = "keyword";
    } else if (/^[A-Z][A-Za-z0-9_]*$/.test(lexeme)) {
      kind = "type";
    }

    tokens.push({ kind, text: lexeme });
    cursor += match.index + lexeme.length;
  }

  return tokens;
}

const TOKEN_CLASSES: Readonly<Record<HighlightedToken["kind"], string>> = {
  plain: "text-hive-fg",
  keyword: "font-semibold text-hive-accent",
  string: "text-emerald-600 dark:text-emerald-300",
  comment: "italic text-hive-muted",
  number: "text-amber-600 dark:text-amber-300",
  annotation: "text-purple-600 dark:text-purple-300",
  type: "text-sky-600 dark:text-sky-300",
};

export function renderHighlightedLine(line: string, language: CodeLanguageKind): JSX.Element {
  const tokens = tokenizeCodeLine(line, language);
  return (
    <>
      {tokens.map((tok, i) =>
        tok.kind === "plain" ? (
          tok.text
        ) : (
          <span key={i} className={TOKEN_CLASSES[tok.kind]}>
            {tok.text}
          </span>
        )
      )}
    </>
  );
}
