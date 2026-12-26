import type { Folder } from "./types";

export interface FolderSearchResult {
  folder: Folder;
  path: string;
  score: number;
}

const folderCollator = new Intl.Collator("zh-CN");

function normalize(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase();
}

export function searchFolders(folders: Folder[], query: string, limit = 60): FolderSearchResult[] {
  const tokens = normalize(query).trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];
  const results: FolderSearchResult[] = [];

  const visit = (nodes: Folder[], parentPath: string): void => {
    for (const folder of nodes) {
      const path = folder.path ?? (parentPath ? `${parentPath} / ${folder.name}` : folder.name);
      const name = normalize(folder.name);
      const normalizedPath = normalize(path);
      if (tokens.every((token) => normalizedPath.includes(token))) {
        const joined = tokens.join(" ");
        const score = name === joined ? 0 : name.startsWith(joined) ? 1 : name.includes(joined) ? 2 : 3;
        results.push({ folder, path, score });
      }
      visit(folder.children ?? [], path);
    }
  };

  visit(folders, "");
  return results
    .sort((left, right) => left.score - right.score || left.path.length - right.path.length || folderCollator.compare(left.path, right.path))
    .slice(0, Math.max(1, limit));
}
