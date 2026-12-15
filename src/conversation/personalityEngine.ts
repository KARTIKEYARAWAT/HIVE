import type {
  ActiveEditorContextSummary,
  ConversationMessageRecord,
  HumourLevel,
  PersonalityConfig,
  PersonalityMode,
} from "../contracts/messages.js";

export const ROLLING_HUMOUR_WINDOW_SIZE = 15;

export interface HumourSuppressionDecision {
  readonly suppressed: boolean;
  readonly reason: string | null;
}

const SECURITY_PATTERN =
  /\b(vulnerability|vulnerabilities|cve|exploit|xss|csrf|sql injection|sqli|auth bypass|privilege escalation|token leak|secret leak|credential leak|leaked key|exposed password|malware|breach)\b/i;

const CRITICAL_DEBUG_PATTERN =
  /\b(production down|prod outage|outage|data loss|corrupt(?:ed|ion)?|memory leak|deadlock|fatal crash|segfault|unhandled exception|stack trace|panic)\b/i;

const FRUSTRATION_PATTERN =
  /\b(nothing works|stuck for hours|keeps failing|keep failing|why does this keep|i hate this|losing my mind|broken again|wtf|urgently|urgent fix|asap)\b|!{3,}|\?{3,}/i;

const SENSITIVE_TOPIC_PATTERN =
  /\b(self[- ]harm|suicide|medical emergency|legal advice|harassment|discrimination|layoff|fired)\b/i;

/**
 * Determines whether humour must be suppressed for safety, tone, or user distress.
 */
export function evaluateHumourSuppression(options: {
  readonly personality: PersonalityConfig;
  readonly query: string;
  readonly recentMessages?: readonly ConversationMessageRecord[];
}): HumourSuppressionDecision {
  if (options.personality.humourLevel === "off") {
    return { suppressed: true, reason: "Humour disabled by user setting." };
  }
  if (options.personality.mode === "professional") {
    return { suppressed: true, reason: "Professional personality keeps tone concise and serious." };
  }

  const combinedRecentUserText = [
    options.query,
    ...(options.recentMessages ?? [])
      .filter((m) => m.role === "user")
      .slice(-2)
      .map((m) => m.content),
  ].join(" ");

  if (SENSITIVE_TOPIC_PATTERN.test(combinedRecentUserText)) {
    return { suppressed: true, reason: "Sensitive topic detected." };
  }
  if (SECURITY_PATTERN.test(options.query)) {
    return { suppressed: true, reason: "Security-sensitive investigation." };
  }
  if (CRITICAL_DEBUG_PATTERN.test(options.query)) {
    return { suppressed: true, reason: "Critical production/debugging issue." };
  }
  if (FRUSTRATION_PATTERN.test(options.query)) {
    return { suppressed: true, reason: "User frustration or urgency detected." };
  }

  return { suppressed: false, reason: null };
}

const PERSONA_INSTRUCTIONS: Readonly<Record<PersonalityMode, string>> = {
  best_friend:
    "Persona — Best Friend: Be supportive, approachable, and conversational like a trusted teammate pair-programming beside the developer, while keeping all code facts strictly grounded in verified files and line numbers.",
  roast:
    "Persona — Roast: Use sharp, affectionate developer banter targeting messy patterns or over-engineered code you actually observe, never demeaning the user and never letting jokes obscure or alter technical facts.",
  professional:
    "Persona — Professional: Deliver crisp, objective engineering analysis directly focused on implementation, contracts, risks, and cited locations.",
  senior_developer:
    "Persona — Senior Developer: Speak like an experienced staff/senior engineer focused on architecture boundaries, invariants, failure modes, and concrete evidence.",
  teaching:
    "Persona — Teaching: Explain step-by-step from entrypoint to effect so the developer understands how symbols and data connect, citing exact files and line numbers.",
};

const HUMOUR_DIRECTIVES: Readonly<Record<HumourLevel, string>> = {
  off: "Humour: Strictly disabled. Provide zero jokes, quips, or sarcasm.",
  low: "Humour: Subtle and understated — at most one dry one-liner tied strictly to the observed code, or omit it completely if it does not fit naturally.",
  medium:
    "Humour: Lighthearted conversational wit woven naturally into the technical answer when appropriate, never at the expense of clarity or citations.",
  high: "Humour: Noticeably playful and witty engineering banter tied to concrete observed symbols or architecture, still keeping technical claims 100% accurate.",
};

export function buildPersonalitySystemAppendix(options: {
  readonly personality: PersonalityConfig;
  readonly suppression: HumourSuppressionDecision;
  readonly avoidHumourPhrases?: readonly string[];
  readonly activeEditorContext?: ActiveEditorContextSummary | null;
}): string {
  const parts: string[] = [
    PERSONA_INSTRUCTIONS[options.personality.mode],
    "Core priority: Technical accuracy, grounded file paths, and symbol evidence ALWAYS take precedence over personality or humour.",
    "Single-pass rule: Generate both the grounded technical answer and appropriate tone in this single response.",
  ];

  if (options.suppression.suppressed) {
    parts.push(
      `Humour suppressed (${options.suppression.reason ?? "contextual guard"}): Do NOT include jokes, teasing, or playful remarks in this response.`
    );
  } else {
    parts.push(HUMOUR_DIRECTIVES[options.personality.humourLevel]);
  }

  if (options.avoidHumourPhrases && options.avoidHumourPhrases.length > 0) {
    parts.push(
      `Anti-repetition constraint: Your previous phrasing was too similar to recent replies. Keep the technical facts identical, vary your wording/framing fresh, and avoid repeating patterns like: ${options.avoidHumourPhrases
        .slice(-3)
        .map((p) => `"${p.slice(0, 70)}"`)
        .join(", ")}.`
    );
  }

  if (options.activeEditorContext?.relativePath) {
    parts.push(
      `Developer focus: Currently viewing ${options.activeEditorContext.relativePath}${
        options.activeEditorContext.cursorLine !== null
          ? ` around line ${options.activeEditorContext.cursorLine}`
          : ""
      }${
        options.activeEditorContext.currentSymbol
          ? ` inside ${options.activeEditorContext.currentSymbol.kind} "${options.activeEditorContext.currentSymbol.name}"`
          : ""
      }.`
    );
  }

  return parts.join("\n");
}

function tokenizeForSimilarity(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/`[^`]*`/g, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3);
}

/**
 * Extracts a concise conversational excerpt (typically leading or closing banter) from a reply
 * for rolling similarity tracking without storing huge code dumps.
 */
export function extractHumourSignature(responseText: string): string {
  const lines = responseText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("```") && !l.startsWith("`"));
  if (lines.length === 0) {
    return responseText.trim().slice(0, 180);
  }
  const first = lines[0] ?? "";
  return first.slice(0, 180);
}

export function computePhraseSimilarity(a: string, b: string): number {
  const tokensA = new Set(tokenizeForSimilarity(a));
  const tokensB = new Set(tokenizeForSimilarity(b));
  if (tokensA.size === 0 || tokensB.size === 0) {
    return 0;
  }
  let intersection = 0;
  for (const tok of tokensA) {
    if (tokensB.has(tok)) {
      intersection += 1;
    }
  }
  const union = tokensA.size + tokensB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * Detects whether a response repeats recent humorous phrasing in the rolling window (10-20 items).
 */
export function isRepetitiveHumour(
  candidateResponse: string,
  rollingHistory: readonly string[],
  similarityThreshold = 0.55
): boolean {
  const sig = extractHumourSignature(candidateResponse);
  if (tokenizeForSimilarity(sig).length < 3) {
    return false;
  }
  for (const past of rollingHistory) {
    const score = computePhraseSimilarity(sig, past);
    if (score >= similarityThreshold) {
      return true;
    }
  }
  return false;
}

export function appendRollingHumour(
  history: readonly string[],
  responseText: string,
  windowSize = ROLLING_HUMOUR_WINDOW_SIZE
): readonly string[] {
  const boundedWindow = Math.min(20, Math.max(10, windowSize));
  const signature = extractHumourSignature(responseText);
  if (signature.length === 0) {
    return history;
  }
  const next = [...history, signature];
  return next.length > boundedWindow ? next.slice(next.length - boundedWindow) : next;
}
