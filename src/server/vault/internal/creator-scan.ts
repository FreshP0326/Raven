import type Database from "better-sqlite3";
import { postKey, type Post, type Source } from "../../creator-gallery.js";

export interface ScanState {
  signature: string;
  started: string;
  page: number;
  cursor?: string;
  complete: boolean;
  scanned: number;
  maxId?: string;
}

export function scanKey(source: Pick<Source,"provider"|"tag">) {
  return JSON.stringify([source.provider,source.tag]);
}

export function readScan(db: Database.Database, id: string, key: string): ScanState | undefined {
  const raw = db.prepare("SELECT state FROM creator_scan WHERE creator_id=? AND source=?").pluck().get(id,key);
  if (typeof raw === "string") return JSON.parse(raw);
}

// Writer transactions persist the page and its continuation together.
export function appendScan(db: Database.Database, id: string, key: string, state: ScanState, posts: Post[]) {
  if (state.page === 1) db.prepare("DELETE FROM creator_scan WHERE creator_id=? AND source=?").run(id,key);
  db.prepare(`INSERT INTO creator_scan VALUES (?,?,?) ON CONFLICT(creator_id,source)
    DO UPDATE SET state=excluded.state`).run(id,key,JSON.stringify(state));
  if (posts.length) db.prepare("INSERT INTO creator_scan_pages VALUES (?,?,?,?)").run(id,key,state.page,JSON.stringify(posts));
}

export function appendScanBatch(
  db: Database.Database,
  id: string,
  key: string,
  state: ScanState,
  pages: ReadonlyArray<{ page: number; posts: Post[] }>,
) {
  if (!pages.length) return;
  if (pages[0].page === 1) db.prepare("DELETE FROM creator_scan WHERE creator_id=? AND source=?").run(id, key);
  db.prepare(`INSERT INTO creator_scan VALUES (?,?,?) ON CONFLICT(creator_id,source)
    DO UPDATE SET state=excluded.state`).run(id, key, JSON.stringify(state));
  const insertPage = db.prepare("INSERT OR REPLACE INTO creator_scan_pages VALUES (?,?,?,?)");
  for (const entry of pages) {
    if (entry.posts.length) insertPage.run(id, key, entry.page, JSON.stringify(entry.posts));
  }
}

export type ScanProgress = Record<string,{page:number; offset:number}>;

// A break at the batch limit leaves the first unselected item in the queue.
export function* scanPosts(db: Database.Database, id: string, sources: Source[], progress: ScanProgress, full = false) {
  const pages = db.prepare("SELECT page,posts FROM creator_scan_pages WHERE creator_id=? AND source=? AND page>? ORDER BY page LIMIT 1");
  const lookup = db.prepare(full
    ? `SELECT s.source_key,s.md5,s.asset_id FROM creator_sync_items s
       JOIN assets a ON s.asset_id=a.rowid_pk
       WHERE (s.source_key IN (SELECT value FROM json_each(?)) OR s.md5 IN (SELECT value FROM json_each(?)))
         AND s.asset_id IS NOT NULL AND a.is_deleted=0 AND EXISTS
           (SELECT 1 FROM asset_creators ac WHERE ac.asset_id=s.asset_id AND ac.creator_id=?)`
    : `SELECT s.source_key,s.md5,s.asset_id FROM creator_sync_items s
       LEFT JOIN assets a ON s.asset_id=a.rowid_pk
       WHERE (s.source_key IN (SELECT value FROM json_each(?)) OR s.md5 IN (SELECT value FROM json_each(?)))
         AND (s.asset_id IS NULL OR a.is_deleted=1 OR EXISTS
           (SELECT 1 FROM asset_creators ac WHERE ac.asset_id=s.asset_id AND ac.creator_id=?))`);
  for (const source of sources) {
    const key = scanKey(source);
    // Finish each SELECT before yielding so the caller can backfill asset metadata.
    let page = -1;
    while (true) {
      const row = pages.get(id, key, page) as { page: number; posts: string } | undefined;
      if (!row) break;
      page = row.page;
      const posts = JSON.parse(row.posts) as Post[];
      const matches = lookup.iterate(JSON.stringify(posts.map(postKey)),
        JSON.stringify(posts.map(post => post.md5).filter(Boolean)), id) as
        Iterable<{source_key:string; md5:string|null; asset_id:number|null}>;
      const byKey = new Map<string, number|null>();
      const byHash = new Map<string, number|null>();
      for (const match of matches) {
        byKey.set(match.source_key, match.asset_id);
        if (match.md5) byHash.set(match.md5, match.asset_id);
      }
      const position = progress[key] = {page:row.page,offset:0};
      for (const post of posts) {
        const sourceKey = postKey(post);
        const existing = byKey.has(sourceKey) ? byKey.get(sourceKey) : byHash.get(post.md5);
        yield {post, sourceKey, existing};
        position.offset++;
      }
    }
  }
}

export function finishScan(db: Database.Database, id: string, progress: ScanProgress, limited: boolean) {
  if (!limited) {
    db.prepare("DELETE FROM creator_scan WHERE creator_id=? AND json_extract(state,'$.complete')=1").run(id);
    return;
  }
  for (const [key,{page,offset}] of Object.entries(progress)) {
    db.prepare("DELETE FROM creator_scan_pages WHERE creator_id=? AND source=? AND page<?").run(id,key,page);
    if (!offset) continue;
    const raw = db.prepare("SELECT posts FROM creator_scan_pages WHERE creator_id=? AND source=? AND page=?").pluck().get(id,key,page);
    if (typeof raw !== "string") throw new Error("同步分页记录已变化");
    const remaining = (JSON.parse(raw) as Post[]).slice(offset);
    db.prepare("UPDATE creator_scan_pages SET posts=? WHERE creator_id=? AND source=? AND page=?")
      .run(JSON.stringify(remaining),id,key,page);
  }
}
