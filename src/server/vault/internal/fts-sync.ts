import type Database from "better-sqlite3";

/**
 * Centralized FTS5 mutation primitive.
 * Every Writer mutation that inserts, updates, or deletes an asset's FTS document
 * MUST call these helpers so concurrent `rebuildFtsIndexAtomically()` dual-write
 * to `assets_fts_next` is structurally guaranteed (zero missed mutation paths).
 */
export function upsertFtsDocument(
  db: Database.Database,
  rowid: number,
  nameNorm: string,
  annotationNorm: string,
  ftsRebuildCursor: number | null,
): void {
  db.prepare("DELETE FROM assets_fts WHERE rowid = ?").run(rowid);
  db.prepare("INSERT INTO assets_fts (rowid, name_norm, annotation_norm) VALUES (?, ?, ?)").run(
    rowid,
    nameNorm,
    annotationNorm,
  );
  if (ftsRebuildCursor !== null && rowid <= ftsRebuildCursor) {
    db.prepare("DELETE FROM assets_fts_next WHERE rowid = ?").run(rowid);
    db.prepare("INSERT INTO assets_fts_next (rowid, name_norm, annotation_norm) VALUES (?, ?, ?)").run(
      rowid,
      nameNorm,
      annotationNorm,
    );
  }
}

export function deleteFtsDocument(
  db: Database.Database,
  rowid: number,
  ftsRebuildCursor: number | null,
): void {
  db.prepare("DELETE FROM assets_fts WHERE rowid = ?").run(rowid);
  if (ftsRebuildCursor !== null && rowid <= ftsRebuildCursor) {
    db.prepare("DELETE FROM assets_fts_next WHERE rowid = ?").run(rowid);
  }
}
