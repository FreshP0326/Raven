import type { Folder } from "./types";

export function findFolder(folders: Folder[], id: string | null): Folder | null {
  if (!id) return null;
  for (const folder of folders) {
    if (folder.id === id) return folder;
    const child = findFolder(folder.children ?? [], id);
    if (child) return child;
  }
  return null;
}

/** Parent folder id of `id`, null when it sits at the root, or undefined when missing. */
export function findFolderParentId(folders: Folder[], id: string, parentId: string | null = null): string | null | undefined {
  for (const folder of folders) {
    if (folder.id === id) return parentId;
    const found = findFolderParentId(folder.children ?? [], id, folder.id);
    if (found !== undefined) return found;
  }
  return undefined;
}

export function findFolderTrail(folders: Folder[], id: string | null): Folder[] {
  if (!id) return [];
  const trail: Folder[] = [];
  function visit(folder: Folder): boolean {
    trail.push(folder);
    if (folder.id === id || folder.children?.some(visit)) return true;
    trail.pop();
    return false;
  }
  folders.some(visit);
  return trail;
}
