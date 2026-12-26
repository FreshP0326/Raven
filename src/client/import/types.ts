/** A single file to be imported, normalised from any entry source. */
export type ImportEntry = {
  id: string;
  sourceUrl?: string;
  /** Relative path including filename, e.g. "subdir/file.psd" or just "file.psd". */
  relativePath: string;
  file: File;
};

/** Per-entry lifecycle — discriminated so callers never test bags of booleans. */
export type ImportEntryState =
  | { kind: "queued" }
  | { kind: "uploading"; sent: number; total: number }
  | { kind: "importing" }
  | { kind: "staged" }
  | { kind: "completed" }
  | { kind: "failed"; error: string; retryable: boolean }
  | { kind: "canceled" };

export type ImportRecord = ImportEntry & {
  state: ImportEntryState;
}

/** Server-side batch bound to a specific profile + target folder. */
export interface ImportTarget {
  creatorId?: string;
  engine?: "eagle" | "vault-v1";
  collect?: boolean;
  profileId: string;
  folderId: string | null;
  label: string;
}

/** Warnings produced while collecting files (empty dirs, unreadable entries). */
export interface CollectWarning {
  path: string;
  reason: "empty-dir" | "unreadable" | "unsupported";
}
