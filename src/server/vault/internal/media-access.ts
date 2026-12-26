import type Database from "better-sqlite3";

export type ShareTargetKind = "file" | "creator" | "folder";

export function resolveMediaAccess(db: Database.Database, req: {
  assetUid: string;
  shareTokenHash?: string;
  targetKind?: ShareTargetKind;
  rootFolderUid?: string | null;
  allowDeleted?: boolean;
  now: number;
}) {
  const { assetUid, shareTokenHash, rootFolderUid, allowDeleted, now } = req;
  const asset = db
    .prepare(
      `SELECT a.rowid_pk, a.uid, a.is_deleted, a.ext, a.name, b.content_hash, b.size, b.detected_mime
       FROM assets a
       JOIN blobs b ON b.id = a.blob_id
       WHERE a.uid = ?`,
    )
    .get(assetUid) as Record<string, unknown> | undefined;
  if (!asset) {
    return { allowed: false, statusCode: 404 };
  }
  if (Number(asset.is_deleted) === 1 && !allowDeleted) {
    return { allowed: false, statusCode: 404 };
  }
  const checkSubtree = (folderUid: string): boolean =>
    Boolean(
      db
        .prepare(
          `WITH RECURSIVE sub(id) AS (
             SELECT id FROM folders WHERE uid = ?
             UNION ALL
             SELECT f.id FROM folders f JOIN sub s ON f.parent_id = s.id
           )
           SELECT 1 FROM asset_folders af
           WHERE af.asset_id = ? AND af.folder_id IN (SELECT id FROM sub)
           LIMIT 1`,
        )
        .get(folderUid, asset.rowid_pk),
    );

  const matches = (id: string, kind: ShareTargetKind = "folder") => {
    if (kind === "file") return id === assetUid;
    if (kind === "creator") return Boolean(db.prepare(
      "SELECT 1 FROM asset_creators WHERE asset_id = ? AND creator_id = ?",
    ).get(asset.rowid_pk, id));
    return kind === "folder" && checkSubtree(id);
  };

  if (shareTokenHash) {
    const share = db
      .prepare(
        `SELECT id, target_kind, root_folder_uid, allow_original_download
         FROM shares
         WHERE token_hash = ?
           AND status = 'active'
           AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > ?)`,
      )
      .get(shareTokenHash, now) as
      | { id: string; target_kind: ShareTargetKind; root_folder_uid: string; allow_original_download: number }
      | undefined;
    if (!share || Number(asset.is_deleted) === 1 || !matches(share.root_folder_uid, share.target_kind)) {
      return { allowed: false, statusCode: 403 };
    }
    return { allowed: true, allowOriginalDownload: share.allow_original_download === 1, asset };
  }

  if (rootFolderUid && !matches(rootFolderUid, req.targetKind)) {
    return { allowed: false, statusCode: 403 };
  }
  return { allowed: true, allowOriginalDownload: true, asset };
}
