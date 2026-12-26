import type { CollectWarning, ImportEntry } from "./types";

let nextId = 0;
function makeId(): string {
  return `ie-${Date.now()}-${++nextId}`;
}

export interface CollectResult {
  entries: ImportEntry[];
  warnings: CollectWarning[];
}

/**
 * Collect files from a drop event. Entries MUST be captured synchronously
 * inside the drop handler (DataTransferItem is neutered after await), so this
 * returns a starter function plus the async traversal promise.
 */
export function collectFromDrop(dataTransfer: DataTransfer): { start(): Promise<CollectResult> } {
  // Synchronous capture: build the FileSystemEntry list before any await.
  const captured: FileSystemEntry[] = [];
  const plainFiles: File[] = [];
  for (const item of Array.from(dataTransfer.items)) {
    if (item.kind !== "file") continue;
    let entry: FileSystemEntry | null = null;
    try { entry = item.webkitGetAsEntry?.() ?? null; } catch { /* Fall back to the captured File. */ }
    if (entry) captured.push(entry);
    else {
      const file = item.getAsFile();
      if (file) plainFiles.push(file);
    }
  }
  return {
    start: () => {
      const entries: ImportEntry[] = [];
      const warnings: CollectWarning[] = [];
      return (async () => {
        for (const entry of captured) await walkEntry(entry, "", entries, warnings);
        // Always merge plainFiles — some browsers emit both, some only files, some mixed.
        for (const file of plainFiles) entries.push({ id: makeId(), file, relativePath: file.name });
        return { entries, warnings };
      })();
    },
  };
}

/** Collect from an <input type="file"> FileList (plain or webkitdirectory). */
export function collectFromFileList(files: FileList): CollectResult {
  const entries: ImportEntry[] = [];
  for (const file of Array.from(files)) {
    // webkitdirectory inputs expose (webkitRelativePath) on each File.
    const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
    const relativePath = rel && rel.includes("/") ? rel : file.name;
    entries.push({ id: makeId(), file, relativePath });
  }
  return { entries, warnings: [] };
}

/** True when a drag event carries external files (not an internal image drag). */
export function dragHasExternalFiles(dataTransfer: DataTransfer): boolean {
  return Array.from(dataTransfer.types).includes("Files");
}

// ── FileSystemEntry helpers ──────────────────────────────────────────────

function readAllEntries(reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
  return new Promise<FileSystemEntry[]>((resolve, reject) => {
    const all: FileSystemEntry[] = [];
    function readBatch(): void {
      reader.readEntries((batch) => {
        if (batch.length === 0) { resolve(all); return; }
        all.push(...batch);
        readBatch();
      }, reject);
    }
    readBatch();
  });
}

async function walkEntry(
  entry: FileSystemEntry,
  prefix: string,
  entries: ImportEntry[],
  warnings: CollectWarning[],
): Promise<void> {
  if (entry.isFile) {
    try {
      const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
      entries.push({ id: makeId(), file, relativePath: prefix + entry.name });
    } catch {
      warnings.push({ path: prefix + entry.name, reason: "unreadable" });
    }
    return;
  }
  if (entry.isDirectory) {
    let children: FileSystemEntry[];
    try { children = await readAllEntries((entry as FileSystemDirectoryEntry).createReader()); }
    catch { warnings.push({ path: prefix + entry.name, reason: "unreadable" }); return; }
    if (children.length === 0) { warnings.push({ path: prefix + entry.name, reason: "empty-dir" }); return; }
    for (const child of children) {
      await walkEntry(child, prefix + entry.name + "/", entries, warnings);
    }
  }
}
