import { decodeProvenance } from "../source-provenance.js";
import Database from "better-sqlite3";
import { join } from "node:path";
import type { EagleItem } from "../types.js";
import { objectAbsolutePath } from "./internal/object-store.js";

/** Read an inactive library without mounting it or changing its epoch. */
export function readVaultTransfer(root: string, targetOnly: boolean, ids?: Set<string>) {
  const db = new Database(join(root, "library.db"), { readonly: true, fileMustExist: true });
  try {
    return db.transaction(() => {
      const folders = db.prepare(`SELECT f.uid AS id, f.name, p.uid AS parent
        FROM folders f LEFT JOIN folders p ON p.id=f.parent_id ORDER BY f.depth, f.order_index, f.id`)
        .all() as Array<{ id: string; name: string; parent: string | null }>;
      const items = new Map<string, { item: EagleItem; path: string }>();
      const existing = new Set<string>();
      if (targetOnly) {
        for (const row of db.prepare("SELECT uid FROM assets").iterate() as Iterable<{ uid: string }>) existing.add(row.uid);
      } else {
        const hasRights = db.prepare("SELECT 1 FROM pragma_table_info('assets') WHERE name='provenance_json'").get();
        const select = db.prepare(`SELECT a.uid AS id, a.name, a.ext, a.size, a.btime, a.mtime, a.modification_time AS modificationTime,
          a.width, a.height, a.star, a.source_url AS url, ${hasRights ? "a.provenance_json" : "NULL"} AS rights, coalesce(n.annotation,'') AS annotation,
          b.content_hash AS hash, b.palettes_json AS palette,
          (SELECT json_group_array(t.name) FROM asset_tags x JOIN tags t ON t.id=x.tag_id WHERE x.asset_id=a.rowid_pk) AS tags,
          (SELECT json_group_array(f.uid) FROM asset_folders x JOIN folders f ON f.id=x.folder_id WHERE x.asset_id=a.rowid_pk) AS folders
          FROM assets a JOIN blobs b ON b.id=a.blob_id LEFT JOIN asset_annotations n ON n.asset_rowid=a.rowid_pk
          WHERE a.is_deleted=0${ids ? " AND a.uid IN (SELECT value FROM json_each(?))" : ""}`);
        type Row = Omit<EagleItem, "tags" | "folders"> & { rights: string | null; hash: string; palette: string | null; tags: string; folders: string };
        for (const { hash, palette, tags, folders, rights, ...asset } of select.iterate(...(ids ? [JSON.stringify([...ids])] : [])) as Iterable<Row>) {
          items.set(asset.id, {
            item: { ...asset, provenance: rights ? decodeProvenance(rights) : undefined, folders: JSON.parse(folders), tags: JSON.parse(tags), palettes: palette ? JSON.parse(palette) : undefined },
            path: objectAbsolutePath(root, hash),
          });
        }
      }
      return { folders, items, existing };
    })();
  } finally {
    db.close();
  }
}
