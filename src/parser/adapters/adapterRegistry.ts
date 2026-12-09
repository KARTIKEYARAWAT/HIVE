import type { SupportedLanguage } from "../../contracts/messages.js";
import type { LanguageAdapter } from "../types.js";
import { createEcmaAdapter } from "./ecmaAdapter.js";
import { javaAdapter } from "./javaAdapter.js";
import { pythonAdapter } from "./pythonAdapter.js";

const ADAPTERS: Readonly<Record<SupportedLanguage, LanguageAdapter>> = {
  javascript: createEcmaAdapter("javascript"),
  jsx: createEcmaAdapter("jsx"),
  typescript: createEcmaAdapter("typescript"),
  tsx: createEcmaAdapter("tsx"),
  java: javaAdapter,
  python: pythonAdapter,
};

export function getLanguageAdapter(language: SupportedLanguage): LanguageAdapter {
  return ADAPTERS[language];
}
