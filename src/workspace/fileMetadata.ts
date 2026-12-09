import type { Dirent, Stats } from "node:fs";
import * as fs from "node:fs/promises";
import type { SupportedLanguage } from "../contracts/messages.js";
import { containsBinaryBytes, type CompiledFileFilter } from "./fileFilter.js";
import type { ExclusionReason, ScanErrorRecord, WorkspaceFileRecord } from "./types.js";

const BINARY_SNIFF_BYTES = 512;

export interface FileSystemAdapter {
  readdir(dirPath: string): Promise<Dirent[]>;
  lstat(targetPath: string): Promise<Pick<Stats, "size" | "mtimeMs" | "isFile" | "isDirectory" | "isSymbolicLink">>;
  readHeader(filePath: string, maxBytes: number): Promise<Uint8Array>;
}

export const nodeFileSystemAdapter: FileSystemAdapter = {
  readdir(dirPath: string): Promise<Dirent[]> {
    return fs.readdir(dirPath, { withFileTypes: true });
  },
  lstat(targetPath: string) {
    return fs.lstat(targetPath);
  },
  async readHeader(filePath: string, maxBytes: number): Promise<Uint8Array> {
    const handle = await fs.open(filePath, "r");
    try {
      const buffer = Buffer.allocUnsafe(maxBytes);
      const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
      return buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  },
};

export function toScanErrorRecord(targetPath: string, error: unknown): ScanErrorRecord {
  const errObj = error as { code?: unknown; message?: unknown };
  const code = typeof errObj?.code === "string" ? errObj.code : "FS_ERROR";
  const message =
    error instanceof Error
      ? error.message
      : typeof errObj?.message === "string"
        ? errObj.message
        : String(error);

  return { path: targetPath, code, message };
}

export type MetadataInspectionResult =
  | {
      readonly kind: "accepted";
      readonly record: WorkspaceFileRecord;
      readonly reusedFromCache: boolean;
    }
  | {
      readonly kind: "excluded";
      readonly reason: ExclusionReason;
    }
  | {
      readonly kind: "error";
      readonly error: ScanErrorRecord;
    };

/**
 * Inspects file metadata safely without reading sensitive, excluded, or oversized files.
 */
export async function inspectEligibleFileMetadata(options: {
  readonly rootId: string;
  readonly rootName: string;
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly language: SupportedLanguage;
  readonly filter: CompiledFileFilter;
  readonly previousRecord: WorkspaceFileRecord | undefined;
  readonly fsAdapter: FileSystemAdapter;
}): Promise<MetadataInspectionResult> {
  const {
    rootId,
    rootName,
    absolutePath,
    relativePath,
    language,
    filter,
    previousRecord,
    fsAdapter,
  } = options;

  let stats: Awaited<ReturnType<FileSystemAdapter["lstat"]>>;
  try {
    stats = await fsAdapter.lstat(absolutePath);
  } catch (error) {
    return { kind: "error", error: toScanErrorRecord(absolutePath, error) };
  }

  if (stats.isSymbolicLink()) {
    return { kind: "excluded", reason: "symlink" };
  }
  if (!stats.isFile()) {
    return { kind: "excluded", reason: "unsupported-language" };
  }

  const sizeExclusion = filter.evaluateFileSize(stats.size);
  if (sizeExclusion !== null) {
    return { kind: "excluded", reason: sizeExclusion };
  }

  if (
    previousRecord !== undefined &&
    previousRecord.sizeBytes === stats.size &&
    previousRecord.mtimeMs === stats.mtimeMs &&
    previousRecord.language === language &&
    previousRecord.relativePath === relativePath
  ) {
    return {
      kind: "accepted",
      record: previousRecord,
      reusedFromCache: true,
    };
  }

  if (stats.size > 0) {
    try {
      const header = await fsAdapter.readHeader(absolutePath, BINARY_SNIFF_BYTES);
      if (containsBinaryBytes(header)) {
        return { kind: "excluded", reason: "binary-file" };
      }
    } catch (error) {
      return { kind: "error", error: toScanErrorRecord(absolutePath, error) };
    }
  }

  return {
    kind: "accepted",
    reusedFromCache: false,
    record: {
      rootId,
      rootName,
      absolutePath,
      relativePath,
      language,
      sizeBytes: stats.size,
      mtimeMs: stats.mtimeMs,
    },
  };
}
