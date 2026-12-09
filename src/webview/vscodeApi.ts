import type { WebviewToExtensionMessage } from "../contracts/messages.js";

export interface VsCodeWebviewApi {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
}

declare function acquireVsCodeApi(): VsCodeWebviewApi;

let cachedApi: VsCodeWebviewApi | undefined;

export function getVsCodeApi(): VsCodeWebviewApi {
  if (cachedApi !== undefined) {
    return cachedApi;
  }

  if (typeof acquireVsCodeApi === "function") {
    cachedApi = acquireVsCodeApi();
    return cachedApi;
  }

  cachedApi = {
    postMessage(message: unknown): void {
      window.postMessage({ source: "hive-webview-fallback", message }, "*");
    },
    getState(): unknown {
      return undefined;
    },
    setState(): void {
      // No-op outside VS Code Webview runtime.
    },
  };
  return cachedApi;
}

export function resetVsCodeApiCacheForTests(): void {
  cachedApi = undefined;
}

export function sendToExtension(message: WebviewToExtensionMessage): void {
  getVsCodeApi().postMessage(message);
}
