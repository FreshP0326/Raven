import { findFolder, findFolderParentId } from "./folders";
import type { Folder } from "./types";

/**
 * Custom MIME marker carried only by in-app drags. External file drops from the
 * OS carry the standard "Files" type instead, so the import path can tell them
 * apart and an in-page image drag never looks like an import.
 */
export const INTERNAL_MOVE_MIME = "application/x-raven-move";

/** What the user is dragging right now (source info only, no destination yet). */
export type InternalDrag =
  | { kind: "item"; itemIds: string[]; sourceFolderId: string | null }
  | { kind: "folder"; folderId: string };

export type StartInternalDrag = (drag: InternalDrag, dataTransfer: DataTransfer) => boolean;
export type MoveDrop = (targetFolderId: string | null, dataTransfer: DataTransfer) => void;

/** A fully resolved move request, discriminated on what is being moved. */
export type MoveOperation =
  | { kind: "item"; itemIds: string[]; sourceFolderId: string | null; targetFolderId: string | null }
  | { kind: "folder"; folderId: string; targetParentId: string | null };

/** Result of checking a drag against a drop target before writing anything. */
export type MovePlan =
  | { kind: "ok"; operation: MoveOperation }
  | { kind: "noop"; reason: string }
  | { kind: "invalid"; reason: string };

export function dragCarriesInternalMove(types: readonly string[]): boolean {
  return types.includes(INTERNAL_MOVE_MIME);
}

/** Persist the drag payload on the DataTransfer so drop targets and the type marker agree. */
export function writeInternalDrag(dataTransfer: DataTransfer, drag: InternalDrag): void {
  dataTransfer.setData(INTERNAL_MOVE_MIME, JSON.stringify(drag));
  dataTransfer.effectAllowed = "move";
}

export function readInternalDrag(dataTransfer: DataTransfer): InternalDrag | null {
  let raw: string;
  try {
    raw = dataTransfer.getData(INTERNAL_MOVE_MIME);
  } catch {
    return null;
  }
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const kind = Reflect.get(value, "kind");
  if (kind === "item") {
    const itemIds = Reflect.get(value, "itemIds");
    const sourceFolderId = Reflect.get(value, "sourceFolderId");
    if (!Array.isArray(itemIds) || !itemIds.length || itemIds.some((id) => typeof id !== "string")) return null;
    if (sourceFolderId !== null && typeof sourceFolderId !== "string") return null;
    return { kind: "item", itemIds, sourceFolderId };
  }
  if (kind === "folder") {
    const folderId = Reflect.get(value, "folderId");
    if (typeof folderId !== "string") return null;
    return { kind: "folder", folderId };
  }
  return null;
}

/**
 * In normal mode a drag moves the single item. In selection mode a drag that
 * starts on an already-selected item moves the whole selection; dragging an
 * unselected item still only moves that one item and leaves the selection alone.
 */
export function resolveItemDragIds(
  draggedId: string,
  selectionMode: boolean,
  selectedIds: ReadonlySet<string>,
): string[] {
  if (selectionMode && selectedIds.has(draggedId) && selectedIds.size > 0) return [...selectedIds];
  return [draggedId];
}

/** Only a parent-folder view can safely add membership without removing a source. */
export function itemMoveSourceFolderId(folderId: string | null, includeSubfolders: boolean, folders: Folder[]): string | null {
  return includeSubfolders && Boolean(findFolder(folders, folderId)?.children?.length) ? null : folderId;
}

function containsFolder(folder: Folder, id: string): boolean {
  return folder.id === id || (folder.children ?? []).some((child) => containsFolder(child, id));
}

/** True when candidateId is the folder itself or one of its descendants. */
export function isFolderSelfOrDescendant(folders: Folder[], folderId: string, candidateId: string): boolean {
  if (folderId === candidateId) return true;
  const root = findFolder(folders, folderId);
  return root ? containsFolder(root, candidateId) : false;
}

/** Ids that a folder move must refuse as a destination: itself plus every descendant. */
export function folderDescendantIds(folders: Folder[], folderId: string): Set<string> {
  const result = new Set<string>([folderId]);
  const root = findFolder(folders, folderId);
  const walk = (folder: Folder): void => {
    result.add(folder.id);
    for (const child of folder.children ?? []) walk(child);
  };
  if (root) walk(root);
  return result;
}

/**
 * Turn a drag + drop target into either a concrete move, a clear no-op, or a
 * refusal. Folder moves into themselves or their descendants are rejected here
 * before anything touches the library.
 */
export function planMove(drag: InternalDrag, targetFolderId: string | null, folders: Folder[]): MovePlan {
  if (drag.kind === "item") {
    if (drag.sourceFolderId === null && targetFolderId === null) return { kind: "noop", reason: "请选择一个目标文件夹" };
    if (drag.sourceFolderId === targetFolderId) return { kind: "noop", reason: "素材已在目标文件夹" };
    return {
      kind: "ok",
      operation: { kind: "item", itemIds: drag.itemIds, sourceFolderId: drag.sourceFolderId, targetFolderId },
    };
  }
  if (drag.folderId === targetFolderId) return { kind: "noop", reason: "文件夹已在目标位置" };
  if (findFolderParentId(folders, drag.folderId) === targetFolderId) return { kind: "noop", reason: "文件夹已在目标位置" };
  if (targetFolderId && isFolderSelfOrDescendant(folders, drag.folderId, targetFolderId)) {
    return { kind: "invalid", reason: "不能将文件夹移动到自身或子文件夹" };
  }
  return { kind: "ok", operation: { kind: "folder", folderId: drag.folderId, targetParentId: targetFolderId } };
}

export interface FlatFolder {
  folder: Folder;
  path: string;
  depth: number;
}

/** Depth-first flattening used by the menu-based target picker. */
export function flattenFolders(folders: Folder[]): FlatFolder[] {
  const rows: FlatFolder[] = [];
  const walk = (nodes: Folder[], parentPath: string, depth: number): void => {
    for (const folder of nodes) {
      const path = folder.path ?? (parentPath ? `${parentPath} / ${folder.name}` : folder.name);
      rows.push({ folder, path, depth });
      walk(folder.children ?? [], path, depth + 1);
    }
  };
  walk(folders, "", 0);
  return rows;
}
