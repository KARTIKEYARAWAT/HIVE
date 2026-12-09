import type { ScanCancellationToken } from "./types.js";

export const NONE_CANCELLATION_TOKEN: ScanCancellationToken = {
  isCancellationRequested: false,
  onCancellationRequested: () => ({ dispose: () => undefined }),
};

export class ScanCancellationTokenSource {
  private cancelled = false;
  private readonly listeners = new Set<() => void>();
  readonly token: ScanCancellationToken;

  constructor() {
    const isCancelled = (): boolean => this.cancelled;
    const subscribe = (listener: () => void): { dispose(): void } => {
      if (this.cancelled) {
        listener();
        return { dispose: () => undefined };
      }
      this.listeners.add(listener);
      return {
        dispose: () => {
          this.listeners.delete(listener);
        },
      };
    };

    this.token = {
      get isCancellationRequested(): boolean {
        return isCancelled();
      },
      onCancellationRequested: subscribe,
    };
  }

  cancel(): void {
    if (this.cancelled) {
      return;
    }
    this.cancelled = true;
    for (const listener of this.listeners) {
      listener();
    }
    this.listeners.clear();
  }

  dispose(): void {
    this.listeners.clear();
  }
}
