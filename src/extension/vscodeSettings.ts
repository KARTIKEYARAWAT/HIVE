import { createHash } from "node:crypto";
import * as vscode from "vscode";
import { normalizeSettings } from "../config/settings.js";
import type { HiveSettings, WorkspaceFolderSummary } from "../contracts/messages.js";
import type { WorkspaceSnapshotProvider } from "../core/hiveService.js";
import { normalizeFsPath } from "../workspace/fileFilter.js";
import type { WorkspaceRoot } from "../workspace/types.js";

const CONFIG_SECTION = "hive";

export function readVscodeHiveSettings(): HiveSettings {
  const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
  return normalizeSettings({
    logLevel: config.get<unknown>("logLevel"),
    autoRefreshOnFocus: config.get<unknown>("autoRefreshOnFocus"),
    scanner: {
      includePatterns: config.get<unknown>("scanner.includePatterns"),
      excludePatterns: config.get<unknown>("scanner.excludePatterns"),
      maxFileSizeKb: config.get<unknown>("scanner.maxFileSizeKb"),
      concurrency: config.get<unknown>("scanner.concurrency"),
      debounceMs: config.get<unknown>("scanner.debounceMs"),
    },
    llm: {
      provider: config.get<unknown>("llm.provider"),
      endpoint: config.get<unknown>("llm.endpoint"),
      allowRemoteEndpoint: config.get<unknown>("llm.allowRemoteEndpoint"),
      model: config.get<unknown>("llm.model"),
      runtime: config.get<unknown>("agent.runtime"),
      maxSteps: config.get<unknown>("agent.maxSteps"),
      maxToolCalls: config.get<unknown>("agent.maxToolCalls"),
      requestTimeoutMs: config.get<unknown>("llm.requestTimeoutMs"),
    },
    personality: {
      mode: config.get<unknown>("companion.personalityMode"),
      humourLevel: config.get<unknown>("companion.humourLevel"),
    },
    voice: {
      enabled: config.get<unknown>("voice.enabled"),
      sttModel: config.get<unknown>("voice.sttModel"),
      ttsEngine: config.get<unknown>("voice.ttsEngine"),
      ttsVoice: config.get<unknown>("voice.ttsVoice"),
      ttsRate: config.get<unknown>("voice.ttsRate"),
      captureBackend: config.get<unknown>("voice.captureBackend"),
      vadEnabled: config.get<unknown>("voice.vadEnabled"),
      vadSensitivity: config.get<unknown>("voice.vadSensitivity"),
      vadSilenceMs: config.get<unknown>("voice.vadSilenceMs"),
      confirmBeforeSend: config.get<unknown>("voice.confirmBeforeSend"),
      autoSpeakResponses: config.get<unknown>("voice.autoSpeakResponses"),
      echoCancellation: config.get<unknown>("voice.echoCancellation"),
      bargeInDuringSpeech: config.get<unknown>("voice.bargeInDuringSpeech"),
      inputDeviceId: config.get<unknown>("voice.inputDeviceId"),
      outputDeviceId: config.get<unknown>("voice.outputDeviceId"),
      maxRecordingMs: config.get<unknown>("voice.maxRecordingMs"),
    },
    memory: {
      enabled: config.get<unknown>("memory.enabled"),
      maxInvestigations: config.get<unknown>("memory.maxInvestigations"),
      retentionDays: config.get<unknown>("memory.retentionDays"),
      allowExternalResearch: config.get<unknown>("memory.allowExternalResearch"),
    },
  });
}

export function onDidChangeHiveSettings(
  listener: (settings: HiveSettings) => void
): vscode.Disposable {
  return vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration(CONFIG_SECTION)) {
      listener(readVscodeHiveSettings());
    }
  });
}

export function createStableWorkspaceRootId(rootPath: string): string {
  const normalized = normalizeFsPath(rootPath);
  return createHash("sha256")
    .update(["workspace", normalized].join("::"))
    .digest("hex")
    .slice(0, 24);
}

export function getVscodeWorkspaceRoots(): readonly WorkspaceRoot[] {
  const folders = vscode.workspace.workspaceFolders ?? [];
  return folders.map((folder) => ({
    id: createStableWorkspaceRootId(folder.uri.fsPath),
    name: folder.name,
    rootPath: folder.uri.fsPath,
  }));
}

export function createVscodeWorkspaceProvider(): WorkspaceSnapshotProvider {
  return {
    getWorkspaceName(): string {
      return vscode.workspace.name ?? "No Workspace Open";
    },
    getWorkspaceFolders(): readonly WorkspaceFolderSummary[] {
      const folders = vscode.workspace.workspaceFolders ?? [];
      return folders.map((folder) => ({
        name: folder.name,
        uri: folder.uri.fsPath,
      }));
    },
  };
}
