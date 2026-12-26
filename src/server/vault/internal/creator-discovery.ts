import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { CreatorInputError, isRecord, setSchedule } from "./creators.js";

type Db = Database.Database;
export type Candidate = { provider:"danbooru"|"pixiv"|"folder"; id:string; name:string; alias:string };

export function parseFollowing(output:string) {
  const result = new Map<string,Candidate>();
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let row:unknown;
    try { row=JSON.parse(line); } catch { continue; }
    if (!Array.isArray(row) || row[0]!==6 || !isRecord(row[2])) continue;
    const user=isRecord(row[2].user) ? row[2].user : row[2];
    const id=String(user.id ?? user.userId);
    if (!/^\d+$/.test(id) || typeof user.name!=="string" || !user.name.trim()) continue;
    result.set(id,{provider:"pixiv",id,name:user.name.trim().slice(0,200),alias:typeof user.account==="string"?user.account.slice(0,200):""});
  }
  return [...result.values()];
}

export function saveCandidates(db:Db, entries:Candidate[]) {
  const add=db.prepare(`INSERT INTO creator_candidates(provider,external_id,name,alias)
    VALUES (?,?,?,?) ON CONFLICT(provider,external_id) DO UPDATE SET name=excluded.name,alias=excluded.alias`);
  for (const row of entries) add.run(row.provider,row.id,row.name,row.alias);
}

export function inspectCreators(db:Db) {
  const candidates=db.prepare(`SELECT p.provider,p.external_id id,p.name,p.alias FROM creator_candidates p
    WHERE dismissed=0 AND NOT EXISTS (SELECT 1 FROM creator_identities i WHERE i.provider=p.provider AND i.external_id=p.external_id)
    AND (provider<>'folder' OR EXISTS(SELECT 1 FROM folders f WHERE f.uid=p.external_id
      AND NOT EXISTS (SELECT 1 FROM creator_folders cf WHERE cf.folder_id=f.id)))
    ORDER BY p.provider DESC,p.name COLLATE NOCASE`).all() as Candidate[];
  const issues=db.prepare(`SELECT c.id,c.name,
    CASE WHEN s.last_error IS NOT NULL THEN s.last_error
      WHEN c.subscribed=1 AND m.creator_id IS NULL THEN '订阅缺少来源'
      WHEN c.subscribed=1 AND julianday('now')-julianday(json_extract(m.progress,'$.lastSuccessfulSyncAt'))>90 THEN '超过 90 天未同步'
      WHEN NOT EXISTS(SELECT 1 FROM creator_maintenance cm WHERE cm.creator_id=c.id AND cm.separate=1) AND EXISTS(SELECT 1 FROM creators other WHERE other.id<>c.id AND other.name=c.name COLLATE NOCASE) THEN '存在同名创作者' END issue
    FROM creators c
    LEFT JOIN creator_sources m ON m.creator_id=c.id LEFT JOIN creator_schedule s ON s.creator_id=c.id
    WHERE issue IS NOT NULL ORDER BY c.name`).all() as {id:string;name:string;issue:string}[];
  const ignored=db.prepare("SELECT provider,external_id id,name,alias FROM creator_candidates WHERE dismissed=1 ORDER BY name").all() as Candidate[];
  return {candidates,issues,ignored};
}

export function decideCandidate(db:Db, input:Record<string,unknown>, subscribed?:string[]) {
  const {provider,externalId,creatorId}=input;
  if (typeof externalId!=="string" || provider!=="folder" && provider!=="pixiv" && provider!=="danbooru") throw new CreatorInputError("候选无效");
  if(input.restore===true) {
    db.prepare("UPDATE creator_candidates SET dismissed=0 WHERE provider=? AND external_id=?").run(provider,externalId);
    return "";
  }
  const row=db.prepare("SELECT name,alias FROM creator_candidates WHERE provider=? AND external_id=? AND dismissed=0")
    .get(provider,externalId) as {name:string;alias:string}|undefined;
  if (!row) throw new CreatorInputError("候选已处理");
  if (input.dismiss===true) {
    db.prepare("UPDATE creator_candidates SET dismissed=1 WHERE provider=? AND external_id=?").run(provider,externalId);
    return "";
  }
  const prior=db.prepare("SELECT creator_id FROM creator_identities WHERE provider=? AND external_id=?").pluck().get(provider,externalId);
  if (typeof prior==="string") return prior;
  const id=typeof creatorId==="string" && creatorId ? creatorId : randomUUID();
  if (!creatorId) db.prepare("INSERT INTO creators(id,name,aliases) VALUES (?,?,?)").run(id,row.name,JSON.stringify(row.alias?[row.alias]:[]));
  else if (!db.prepare("SELECT 1 FROM creators WHERE id=?").get(id)) throw new CreatorInputError("创作者不存在");
  if (provider==="folder") {
    const folder=db.prepare("SELECT id FROM folders WHERE uid=?").pluck().get(externalId);
    if (folder===undefined) throw new CreatorInputError("文件夹已删除");
    db.prepare("INSERT OR IGNORE INTO creator_folders VALUES (?,?)").run(id,folder);
    db.prepare(`INSERT OR IGNORE INTO asset_creators SELECT af.asset_id,? FROM asset_folders af JOIN assets a ON a.rowid_pk=af.asset_id
      WHERE af.folder_id=? AND a.is_deleted=0`).run(id,folder);
  } else {
    db.prepare("INSERT OR IGNORE INTO creator_sources(creator_id,provider,tag) VALUES (?,?,?)")
      .run(id,provider,provider==="pixiv"?externalId:row.name);
  }
  db.prepare("INSERT INTO creator_identities VALUES (?,?,?)").run(provider,externalId,id);
  if (provider !== "folder" && !creatorId) {
    db.prepare("UPDATE creators SET subscribed=1 WHERE id=?").run(id);
    setSchedule(db,id,-1);
    subscribed?.push(id);
  }
  return id;
}
