import { vi } from "vitest";

export interface DisposableLike {
  dispose: () => void;
}

class MockEventEmitter<T> {
  private readonly listeners = new Set<(value: T) => void>();

  readonly event = (listener: (value: T) => void): DisposableLike => {
    this.listeners.add(listener);
    return {
      dispose: () => {
        this.listeners.delete(listener);
      },
    };
  };

  fire(value: T): void {
    for (const listener of this.listeners) {
      listener(value);
    }
  }
}

export class MockUri {
  readonly fsPath: string;
  readonly path: string;
  readonly scheme = "file";

  constructor(fsPath: string) {
    this.fsPath = fsPath;
    this.path = fsPath.replace(/\\/g, "/");
  }

  toString(): string {
    return `vscode-webview://mock/${this.path.replace(/^\/+/, "")}`;
  }

  static file(fsPath: string): MockUri {
    return new MockUri(fsPath);
  }

  static joinPath(base: MockUri, ...segments: string[]): MockUri {
    const joined = [base.fsPath, ...segments].join("/");
    return new MockUri(joined);
  }
}

export class MockOutputChannel {
  readonly name: string;
  readonly lines: string[] = [];
  readonly show = vi.fn();
  readonly dispose = vi.fn();

  constructor(name: string) {
    this.name = name;
  }

  appendLine(line: string): void {
    this.lines.push(line);
  }
}

export interface MockWebviewView {
  webview: {
    options: Record<string, unknown>;
    html: string;
    cspSource: string;
    asWebviewUri: (uri: MockUri) => MockUri;
    postMessage: ReturnType<typeof vi.fn>;
    onDidReceiveMessage: (listener: (msg: unknown) => void) => DisposableLike;
    emitReceiveMessage: (msg: unknown) => void;
  };
  visible: boolean;
  show: ReturnType<typeof vi.fn>;
  onDidChangeVisibility: (listener: () => void) => DisposableLike;
  onDidDispose: (listener: () => void) => DisposableLike;
  emitVisibilityChange: (visible: boolean) => void;
  emitDispose: () => void;
}

export function createMockWebviewView(): MockWebviewView {
  const receiveEmitter = new MockEventEmitter<unknown>();
  const visibilityEmitter = new MockEventEmitter<void>();
  const disposeEmitter = new MockEventEmitter<void>();

  const view: MockWebviewView = {
    webview: {
      options: {},
      html: "",
      cspSource: "vscode-webview://mock",
      asWebviewUri: (uri: MockUri) => uri,
      postMessage: vi.fn(async () => true),
      onDidReceiveMessage: receiveEmitter.event,
      emitReceiveMessage: (msg: unknown) => receiveEmitter.fire(msg),
    },
    visible: true,
    show: vi.fn(),
    onDidChangeVisibility: visibilityEmitter.event,
    onDidDispose: disposeEmitter.event,
    emitVisibilityChange: (visible: boolean) => {
      view.visible = visible;
      visibilityEmitter.fire();
    },
    emitDispose: () => disposeEmitter.fire(),
  };

  return view;
}

const registeredCommands = new Map<string, (...args: unknown[]) => unknown>();
const registeredViewProviders = new Map<string, { resolveWebviewView: (...args: unknown[]) => void }>();
const configChangeEmitter = new MockEventEmitter<{ affectsConfiguration: (section: string) => boolean }>();
const workspaceFoldersEmitter = new MockEventEmitter<void>();
const renameFilesEmitter = new MockEventEmitter<{
  files: readonly { oldUri: MockUri; newUri: MockUri }[];
}>();

const createEmitter = new MockEventEmitter<MockUri>();
const changeEmitter = new MockEventEmitter<MockUri>();
const deleteEmitter = new MockEventEmitter<MockUri>();

let mockConfigValues: Record<string, unknown> = {
  logLevel: "info",
  autoRefreshOnFocus: true,
  "scanner.includePatterns": [],
  "scanner.excludePatterns": [],
  "scanner.maxFileSizeKb": 1024,
  "scanner.concurrency": 8,
  "scanner.debounceMs": 300,
};

export const ProgressLocation = {
  Window: 10,
  Notification: 15,
};

export const TextEditorRevealType = {
  Default: 0,
  InCenter: 2,
};

export class Position {
  readonly line: number;
  readonly character: number;
  constructor(line: number, character: number) {
    this.line = line;
    this.character = character;
  }
}

export class Range {
  readonly start: Position;
  readonly end: Position;
  constructor(start: Position, end: Position) {
    this.start = start;
    this.end = end;
  }
}

export class Selection extends Range {}

export const __mockState = {
  registeredCommands,
  registeredViewProviders,
  outputChannels: [] as MockOutputChannel[],
  reset(): void {
    registeredCommands.clear();
    registeredViewProviders.clear();
    __mockState.outputChannels.length = 0;
    mockConfigValues = {
      logLevel: "info",
      autoRefreshOnFocus: true,
      "scanner.includePatterns": [],
      "scanner.excludePatterns": [],
      "scanner.maxFileSizeKb": 1024,
      "scanner.concurrency": 8,
      "scanner.debounceMs": 300,
    };
    window.createOutputChannel.mockClear();
    window.registerWebviewViewProvider.mockClear();
    window.showTextDocument.mockClear();
    window.showQuickPick.mockClear();
    window.showInputBox.mockClear();
    window.showWarningMessage.mockClear();
    window.showErrorMessage.mockClear();
    window.withProgress.mockClear();
    workspace.openTextDocument.mockClear();
    commands.registerCommand.mockClear();
    commands.executeCommand.mockClear();
    workspace.createFileSystemWatcher.mockClear();
    workspace.workspaceFolders = [
      {
        name: "HIVE",
        uri: new MockUri("/workspace/HIVE"),
      },
    ];
  },
  setConfig(values: Record<string, unknown>): void {
    mockConfigValues = { ...mockConfigValues, ...values };
    configChangeEmitter.fire({
      affectsConfiguration: (section: string) => section === "hive",
    });
  },
  emitFileCreated(fsPath: string): void {
    createEmitter.fire(new MockUri(fsPath));
  },
  emitFileChanged(fsPath: string): void {
    changeEmitter.fire(new MockUri(fsPath));
  },
  emitFileDeleted(fsPath: string): void {
    deleteEmitter.fire(new MockUri(fsPath));
  },
  emitFileRenamed(oldPath: string, newPath: string): void {
    renameFilesEmitter.fire({
      files: [{ oldUri: new MockUri(oldPath), newUri: new MockUri(newPath) }],
    });
  },
  emitWorkspaceFoldersChanged(): void {
    workspaceFoldersEmitter.fire();
  },
};

export const env = {
  appName: "VSCode-Test-Mock",
};

export const Uri = MockUri;

export const window = {
  createOutputChannel: vi.fn((name: string) => {
    const channel = new MockOutputChannel(name);
    __mockState.outputChannels.push(channel);
    return channel;
  }),
  registerWebviewViewProvider: vi.fn(
    (viewId: string, provider: { resolveWebviewView: (...args: unknown[]) => void }): DisposableLike => {
      registeredViewProviders.set(viewId, provider);
      return {
        dispose: () => {
          registeredViewProviders.delete(viewId);
        },
      };
    }
  ),
  showTextDocument: vi.fn(async (doc: { uri?: MockUri }, options?: { selection?: Range }) => ({
    document: doc,
    selection: options?.selection,
    revealRange: vi.fn(),
  })),
  showQuickPick: vi.fn(async () => undefined),
  showInputBox: vi.fn(async () => undefined),
  showWarningMessage: vi.fn(async () => undefined),
  showErrorMessage: vi.fn(async () => undefined),
  withProgress: vi.fn(
    async (
      _options: unknown,
      task: (
        progress: { report: (value: unknown) => void },
        token: { isCancellationRequested: boolean; onCancellationRequested: (l: () => void) => DisposableLike }
      ) => Promise<unknown>
    ) => {
      return task(
        { report: () => undefined },
        {
          isCancellationRequested: false,
          onCancellationRequested: () => ({ dispose: () => undefined }),
        }
      );
    }
  ),
};

export const commands = {
  registerCommand: vi.fn((id: string, handler: (...args: unknown[]) => unknown): DisposableLike => {
    registeredCommands.set(id, handler);
    return {
      dispose: () => {
        registeredCommands.delete(id);
      },
    };
  }),
  executeCommand: vi.fn(async (id: string, ...args: unknown[]) => {
    const handler = registeredCommands.get(id);
    if (handler !== undefined) {
      return await handler(...args);
    }
    return undefined;
  }),
};

export const workspace = {
  name: "HIVE-Test-Workspace",
  workspaceFolders: [
    {
      name: "HIVE",
      uri: new MockUri("/workspace/HIVE"),
    },
  ],
  openTextDocument: vi.fn(async (uri: MockUri) => ({
    uri,
    lineCount: 50,
    lineAt: (idx: number) => ({ text: `mock line ${idx + 1} content` }),
  })),
  getConfiguration: vi.fn((_section: string) => ({
    get: <T>(key: string): T | undefined => mockConfigValues[key] as T | undefined,
  })),
  createFileSystemWatcher: vi.fn(() => ({
    onDidCreate: createEmitter.event,
    onDidChange: changeEmitter.event,
    onDidDelete: deleteEmitter.event,
    dispose: () => undefined,
  })),
  onDidRenameFiles: renameFilesEmitter.event,
  onDidChangeConfiguration: configChangeEmitter.event,
  onDidChangeWorkspaceFolders: workspaceFoldersEmitter.event,
};
