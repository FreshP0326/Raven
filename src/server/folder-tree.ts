import type Database from "better-sqlite3";
import type { EagleFolder } from "./types.js";

// Shared by the synchronous database API and the read-only snapshot worker.
export function readFolderTree(db: Database.Database, rootFolderId?: string, includeCounts = true): EagleFolder[] {
  const rows = db.prepare(includeCounts ? `
    SELECT f.id, f.name, f.parent_id, f.full_path, f.cover_id,
      COUNT(i.id) AS item_count,
      COALESCE(MAX(CASE WHEN i.id = f.cover_id THEN i.id END), MIN(i.id)) AS cover_item_id
    FROM folders f
    LEFT JOIN item_folders m ON m.folder_id = f.id
    LEFT JOIN items i ON i.id = m.item_id AND i.is_deleted = 0
    GROUP BY f.id
    ORDER BY f.order_index
  ` : `
    SELECT id, name, parent_id, full_path, cover_id,
      NULL AS item_count, NULL AS cover_item_id
    FROM folders ORDER BY order_index
  `).all() as Array<{
    id: string; name: string; parent_id: string | null; full_path: string;
    cover_id: string; item_count: number | null; cover_item_id: string | null;
  }>;
  const nodes = new Map<string, EagleFolder>();
  const roots: EagleFolder[] = [];
  for (const row of rows) nodes.set(row.id, {
    id: row.id, name: row.name, path: row.full_path, itemCount: row.item_count ?? undefined,
    coverId: row.cover_id || undefined, coverItemId: row.cover_item_id ?? undefined, children: [],
  });
  for (const row of rows) {
    const node = nodes.get(row.id);
    if (!node) continue;
    if (row.parent_id && nodes.has(row.parent_id)) nodes.get(row.parent_id)?.children?.push(node);
    else roots.push(node);
  }
  if (includeCounts) {
    const rollup = (node: EagleFolder): number => {
      let sum = node.itemCount ?? 0;
      for (const child of node.children ?? []) sum += rollup(child);
      node.totalCount = sum;
      return sum;
    };
    for (const root of roots) rollup(root);
  }
  if (!rootFolderId) return roots;
  const root = nodes.get(rootFolderId);
  return root ? [root] : [];
}
