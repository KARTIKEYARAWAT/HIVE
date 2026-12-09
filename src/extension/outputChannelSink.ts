import type * as vscode from "vscode";
import type { LogEntry, LogSink } from "../logging/logger.js";

/**
 * Adapts a VS Code OutputChannel to the pure LogSink interface.
 */
export class OutputChannelSink implements LogSink {
  private readonly channel: vscode.OutputChannel;

  constructor(channel: vscode.OutputChannel) {
    this.channel = channel;
  }

  write(formattedLine: string, _entry: LogEntry): void {
    this.channel.appendLine(formattedLine);
  }
}
