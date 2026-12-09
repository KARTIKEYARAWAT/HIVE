import * as vscode from "vscode";
import type { Logger } from "../logging/logger.js";
import type { WorkspaceWatchCoordinator } from "../workspace/fileWatcher.js";

/**
 * Bridges VS Code file system watcher and rename events into WorkspaceWatchCoordinator.
 */
export function registerVscodeWorkspaceWatcher(
  coordinator: WorkspaceWatchCoordinator,
  logger: Logger
): vscode.Disposable {
  const watcherLogger = logger.child("vscodeWatcher");
  const fsWatcher = vscode.workspace.createFileSystemWatcher("**/*");

  const onCreate = fsWatcher.onDidCreate((uri) => {
    if (uri.scheme !== "file") {
      return;
    }
    coordinator.recordEvent({ type: "created", path: uri.fsPath });
  });

  const onChange = fsWatcher.onDidChange((uri) => {
    if (uri.scheme !== "file") {
      return;
    }
    coordinator.recordEvent({ type: "modified", path: uri.fsPath });
  });

  const onDelete = fsWatcher.onDidDelete((uri) => {
    if (uri.scheme !== "file") {
      return;
    }
    coordinator.recordEvent({ type: "deleted", path: uri.fsPath });
  });

  const onRename =
    typeof vscode.workspace.onDidRenameFiles === "function"
      ? vscode.workspace.onDidRenameFiles((event) => {
          for (const file of event.files) {
            if (file.newUri.scheme === "file" || file.oldUri.scheme === "file") {
              coordinator.recordEvent({
                type: "renamed",
                oldPath: file.oldUri.fsPath,
                path: file.newUri.fsPath,
              });
            }
          }
        })
      : { dispose: () => undefined };

  watcherLogger.info("Registered VS Code workspace file watchers");

  return {
    dispose(): void {
      onCreate.dispose();
      onChange.dispose();
      onDelete.dispose();
      onRename.dispose();
      fsWatcher.dispose();
      coordinator.dispose();
    },
  };
}
