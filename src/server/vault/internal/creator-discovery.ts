import { parseCreatorHomepageUrl } from "../../subscription.js";
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { CreatorInputError, isRecord, setSchedule } from "./creators.js";

type Db = Database.Database;
export type Candidate = { provider:"danbooru"|"pixiv"|"x"|"folder"; id:string; name:string; alias:string; via?:string[]; suggested?:number };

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

export function parseXFollowing(output:string) {
  const result = new Map<string,Candidate>();
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let row:unknown;
    try { row=JSON.parse(line); } catch { continue; }
    if (!Array.isArray(row) || row[0]!==6 || !isRecord(row[2])) continue;
    const u=row[2];
    const legacy=isRecord(u.legacy)?u.legacy:u;
    const core=isRecord(u.core)?u.core:legacy;
    const handle=core.screen_name;
    const id=String(u.rest_id ?? u.id_str ?? "");
    if (!/^\d+$/.test(id) || typeof handle!=="string" || !/^[a-zA-Z0-9_]{1,15}$/.test(handle)) continue;
    if (legacy.protected || (isRecord(u.privacy) && u.privacy.protected)) continue;
    const bio=isRecord(u.profile_bio)?u.profile_bio.description:legacy.description;
    const media=isRecord(u.tweet_counts)?u.tweet_counts.media_tweets:legacy.media_count;
    const profile=[bio,core.name,JSON.stringify(legacy.entities),JSON.stringify(u.websites)].join(" ");
    if (Number(media)===0 || !/イラスト|絵描|絵を|漫画|作画|绘师|画师|插画|繪師|插畫|原画|일러스트|그림|illustrat|artist|draw(?:ing|s)?\b|commission|pixiv\.net|fanbox\.cc|skeb\.jp/i.test(profile)) continue;
    result.set(id,{provider:"x",id,name:String(core.name || handle).slice(0,200),alias:"@"+handle.toLowerCase()});
  }
  return [...result.values()];
}

export type FollowSource = { creatorId:string; provider:"pixiv"|"x"; tag:string };
export function followSources(db:Db) {
  const sources=db.prepare(`SELECT s.creator_id creatorId,s.provider,s.tag,c.name,c.subscribed
    FROM (SELECT creator_id,provider,tag FROM creator_sources WHERE provider IN ('pixiv','x')
      UNION SELECT creator_id,provider,tag FROM creator_extra_sources WHERE provider IN ('pixiv','x') AND tag<>''
      UNION SELECT creator_id,provider,external_id FROM creator_identities WHERE provider='pixiv'
      UNION SELECT creator_id,'remote',j.value FROM creator_remote,json_each(urls) j WHERE j.type='text') s
    JOIN creators c ON c.id=s.creator_id`).all() as {creatorId:string;provider:string;tag:string;name:string;subscribed:number}[];
  const result=new Map<string,FollowSource & {name:string;subscribed:number;ids:string|null;nextScan:number|null}>();
  const scan=db.prepare("SELECT ids,next_scan nextScan FROM creator_follow_scans WHERE creator_id=? AND provider=? AND tag=?");
  for(const row of sources) {
    const home=row.provider==="pixiv" && /^\d+$/.test(row.tag)?{provider:"pixiv",tag:row.tag}:
      parseCreatorHomepageUrl(row.provider==="x" && row.tag.startsWith("@")?"https://x.com/"+row.tag.slice(1):row.tag);
    if(home?.provider!=="pixiv" && home?.provider!=="x")continue;
    const tag=home.provider==="pixiv"?home.tag.match(/\d+/)?.[0]:home.tag;
    if(!tag)continue;
    const key=[row.creatorId,home.provider,tag].join(":");
    if(result.has(key))continue;
    const saved=scan.get(row.creatorId,home.provider,tag) as {ids:string;nextScan:number}|undefined;
    result.set(key,{...row,provider:home.provider,tag,ids:saved?.ids??null,nextScan:saved?.nextScan??null});
  }
  return [...result.values()].sort((a,b)=>(a.nextScan??0)-(b.nextScan??0)||a.creatorId.localeCompare(b.creatorId));
}

export function saveFollowScan(db:Db, source:FollowSource, entries:Candidate[] | null) {
  if(!followSources(db).some(s=>s.subscribed && s.creatorId===source.creatorId && s.provider===source.provider && s.tag===source.tag)) return;
  if(!entries){
    db.prepare("INSERT INTO creator_follow_scans VALUES (?,?,?,?,'[]') ON CONFLICT(creator_id,provider,tag) DO UPDATE SET next_scan=excluded.next_scan")
      .run(source.creatorId,source.provider,source.tag,Date.now()+5*60_000);
    return;
  }
  db.prepare(`INSERT INTO creator_follow_scans VALUES (?,?,?,?,?)
    ON CONFLICT(creator_id,provider,tag) DO UPDATE SET ids=excluded.ids,next_scan=excluded.next_scan`)
    .run(source.creatorId,source.provider,source.tag,Date.now()+24*60*60_000,JSON.stringify(entries.map(e=>e.id)));
  const mark=db.prepare(`INSERT OR IGNORE INTO creator_suggestions SELECT ?,?
    WHERE NOT EXISTS(SELECT 1 FROM creator_candidates WHERE provider=? AND external_id=?)`);
  for(const c of entries)mark.run(c.provider,c.id,c.provider,c.id);
  saveCandidates(db,entries,true);
}

export function saveCandidates(db:Db, entries:Candidate[],suggested=false) {
  const add=db.prepare(`INSERT INTO creator_candidates(provider,external_id,name,alias)
    VALUES (?,?,?,?) ON CONFLICT(provider,external_id) DO UPDATE SET name=excluded.name,alias=excluded.alias`);
  const promote=db.prepare("DELETE FROM creator_suggestions WHERE provider=? AND external_id=?");
  for (const row of entries) {
    add.run(row.provider,row.id,row.name,row.alias);
    if(!suggested)promote.run(row.provider,row.id);
  }
}

export function inspectCreators(db:Db) {
  const candidates=db.prepare(`SELECT p.provider,p.external_id id,p.name,p.alias,
      EXISTS(SELECT 1 FROM creator_suggestions r WHERE r.provider=p.provider AND r.external_id=p.external_id) suggested
    FROM creator_candidates p
    WHERE dismissed=0 AND NOT EXISTS (SELECT 1 FROM creator_identities i WHERE i.provider=p.provider AND i.external_id=p.external_id)
    AND (provider<>'folder' OR EXISTS(SELECT 1 FROM folders f WHERE f.uid=p.external_id
      AND NOT EXISTS (SELECT 1 FROM creator_folders cf WHERE cf.folder_id=f.id)))
    ORDER BY p.provider DESC,p.name COLLATE NOCASE`).all() as Candidate[];
  const known=new Set<string>();
  const via=new Map<string,Map<string,string>>();
  for (const source of followSources(db)) {
    const tag=source.provider==="x" ? source.tag.replace(/^https?:\/\/(?:www\.)?(?:x|twitter)\.com\/(?:i\/user\/)?|^@/i,"").replace(/\/$/,"").toLowerCase()
      : source.tag.match(/(?:^|users\/|[?&]id=)(\d+)/)?.[1];
    if(tag)known.add(source.provider+tag);
    if(!source.subscribed || !source.ids) continue;
    for(const id of JSON.parse(source.ids) as string[]) {
      const key=source.provider+id;
      const names=via.get(key) ?? new Map<string,string>();
      names.set(source.creatorId,source.name);
      via.set(key,names);
    }
  }
  const visible=candidates.filter(c=>!known.has(c.provider+c.id) && !(c.provider==="x" && known.has("x"+c.alias.slice(1))));
  for (const c of visible) {
    const names=via.get(c.provider+c.id);
    if(!c.suggested)delete c.suggested;
    if(names)c.via=[...names.values()];
  }
  const issues=db.prepare(`SELECT c.id,c.name,
    CASE WHEN s.last_error IS NOT NULL THEN s.last_error
      WHEN c.subscribed=1 AND m.creator_id IS NULL THEN '订阅缺少来源'
      WHEN c.subscribed=1 AND julianday('now')-julianday(json_extract(m.progress,'$.lastSuccessfulSyncAt'))>90 THEN '超过 90 天未同步'
      WHEN NOT EXISTS(SELECT 1 FROM creator_maintenance cm WHERE cm.creator_id=c.id AND cm.separate=1) AND EXISTS(SELECT 1 FROM creators other WHERE other.id<>c.id AND other.name=c.name COLLATE NOCASE) THEN '存在同名创作者' END issue
    FROM creators c
    LEFT JOIN creator_sources m ON m.creator_id=c.id LEFT JOIN creator_schedule s ON s.creator_id=c.id
    WHERE issue IS NOT NULL ORDER BY c.name`).all() as {id:string;name:string;issue:string}[];
  const ignored=db.prepare("SELECT provider,external_id id,name,alias FROM creator_candidates WHERE dismissed=1 ORDER BY name").all() as Candidate[];
  return {candidates:visible.filter(c=>!c.suggested||c.via),issues,ignored};
}

export function decideCandidate(db:Db, input:Record<string,unknown>, subscribed?:string[]) {
  const {provider,externalId,creatorId}=input;
  if (typeof externalId!=="string" || provider!=="folder" && provider!=="pixiv" && provider!=="x" && provider!=="danbooru") throw new CreatorInputError("候选无效");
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
      .run(id,provider,provider==="pixiv"?externalId:provider==="x"?"https://x.com/i/user/"+externalId:row.name);
  }
  db.prepare("INSERT INTO creator_identities VALUES (?,?,?)").run(provider,externalId,id);
  if (provider !== "folder" && !creatorId) {
    db.prepare("UPDATE creators SET subscribed=1 WHERE id=?").run(id);
    setSchedule(db,id,-1);
    subscribed?.push(id);
  }
  return id;
}
