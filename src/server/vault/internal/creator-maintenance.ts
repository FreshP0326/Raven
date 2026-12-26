import type Database from "better-sqlite3";
import { CreatorInputError, isRecord } from "./creators.js";
import { saveSubscription } from "./sync-settings.js";
import { conversionOptions } from "./creator-tasks.js";
import { decideCandidate } from "./creator-discovery.js";

type Db=Database.Database;
export type Finding={kind:"rename"|"urls"|"verifiedTag"|"error";message:string;value?:string|string[]};
export type Probe={id:string;artist:string;name:string;urls:string[];hasGelbooru?:boolean};

export function remoteTargets(db:Db, ids:unknown, opts?:{onlyStaleMs?:number}) {
  if(!Array.isArray(ids) || !ids.length || ids.length>100 || !ids.every(id=>typeof id==="string"))
    throw new CreatorInputError("请选择 1 至 100 位创作者");
  const staleCutoff = opts?.onlyStaleMs && opts.onlyStaleMs > 0 ? Date.now() - opts.onlyStaleMs : null;
  const rows = db.prepare(`SELECT c.id,i.external_id artist,s.tag name,coalesce(r.urls,'[]') links,
      EXISTS(SELECT 1 FROM creator_extra_sources e WHERE e.creator_id=c.id AND e.provider='gelbooru' AND e.tag=s.tag) AS hasGelbooru
    FROM creators c JOIN creator_identities i ON i.creator_id=c.id AND i.provider='danbooru'
    LEFT JOIN creator_remote r ON r.creator_id=c.id
    LEFT JOIN creator_remote_checks rc ON rc.creator_id=c.id
    JOIN creator_sources s ON s.creator_id=c.id AND s.provider='danbooru'
    WHERE c.id IN (SELECT value FROM json_each(?)) AND i.external_id NOT GLOB '*[^0-9]*'
      AND (? IS NULL OR rc.checked_at IS NULL OR rc.checked_at <= ?)
    `).all(JSON.stringify(ids), staleCutoff, staleCutoff) as Array<{
      id:string; artist:string; name:string; links:string; hasGelbooru:number;
    }>;
  return rows.map(({links, hasGelbooru, ...item}):Probe => ({
    ...item,
    urls:JSON.parse(links) as string[],
    ...(hasGelbooru ? {hasGelbooru:true} : {}),
  }));
}

function accounts(urls: string[]) {
  const sites = new Map<string,Set<string>>();
  for (const url of urls) {
    const pixiv = url.match(/^https?:\/\/(?:www\.)?pixiv\.net\/(?:en\/)?users\/(\d+)\/?$/i);
    const x = url.match(/^https?:\/\/(?:www\.)?(?:twitter|x)\.com\/([a-z0-9_]{1,15})\/?$/i);
    if (!pixiv && !x) continue;
    const provider = pixiv ? "pixiv" : "gallery";
    const tags = sites.get(provider) ?? new Set<string>();
    tags.add(pixiv ? pixiv[1] : "https://x.com/"+x![1].toLowerCase());
    sites.set(provider,tags);
  }
  return sites;
}

function boundAccounts(db:Db,id:string,provider:string,urls:string[]) {
  const overrides=db.prepare("SELECT tag FROM creator_extra_sources WHERE creator_id=? AND provider=? ORDER BY rowid")
    .pluck().all(id,provider) as string[];
  if (overrides.length) return overrides.filter(Boolean);
  const primary=db.prepare("SELECT tag FROM creator_sources WHERE creator_id=? AND provider=?").pluck().get(id,provider);
  if (typeof primary==="string") return [primary];
  if (provider==="pixiv") {
    const ids=db.prepare("SELECT external_id FROM creator_identities WHERE creator_id=? AND provider='pixiv'").pluck().all(id) as string[];
    if (ids.length) return ids;
  }
  const known=accounts(urls).get(provider);
  return known?.size===1 ? [...known] : [];
}

function conflict(db:Db,id:string,provider:string,tag:string) {
  return db.prepare(`SELECT c.name FROM creators c JOIN (
    SELECT creator_id FROM creator_identities WHERE provider=@provider AND external_id=@tag
    UNION ALL SELECT creator_id FROM creator_extra_sources WHERE provider=@provider AND tag=@tag COLLATE NOCASE
    UNION ALL SELECT creator_id FROM creator_sources WHERE provider=@provider AND tag=@tag COLLATE NOCASE
  ) o ON o.creator_id=c.id WHERE c.id<>@id LIMIT 1`).pluck().get({id,provider,tag}) as string|undefined;
}

export function accountChoices(db:Db,id:string,urls:string[]) {
  const probe=remoteTargets(db,[id])[0];
  if (!probe) return [];
  const after=accounts(urls);
  return [...new Set([...accounts(probe.urls).keys(),...after.keys()])].flatMap(provider=>{
    const current=boundAccounts(db,id,provider,probe.urls);
    const tags=[...new Set([...current,...(after.get(provider) ?? [])])];
    if (!tags.length) return [];
    return [{provider,options:tags.map(tag=>({tag,current:current.includes(tag),
      proposed:!!after.get(provider)?.has(tag),owner:conflict(db,id,provider,tag)}))}];
  });
}

function linkAccount(db:Db,id:string,provider:string,tag:string) {
  if (conflict(db,id,provider,tag)) throw new CreatorInputError("此账号已关联其他画师，请刷新候选列表");
  if (provider==="pixiv") db.prepare("INSERT OR IGNORE INTO creator_identities VALUES ('pixiv',?,?)").run(tag,id);
  db.prepare("INSERT OR IGNORE INTO creator_extra_sources(creator_id,provider,tag) VALUES (?,?,?)").run(id,provider,tag);
}

function applyRename(db:Db,id:string,previousName:string,name:string) {
  db.prepare("UPDATE creator_sources SET tag=?,progress='{}' WHERE creator_id=? AND provider='danbooru'").run(name,id);
  db.prepare("UPDATE creator_extra_sources SET tag=?,last_sync=NULL WHERE creator_id=? AND provider='gelbooru' AND tag=?").run(name,id,previousName);
  db.prepare("UPDATE creators SET name=? WHERE id=? AND name=?").run(name,id,previousName);
}

function applyAccounts(db:Db,id:string,urls:string[],selection:unknown) {
  const choices=accountChoices(db,id,urls);
  if (selection!==undefined && (!isRecord(selection) || Object.keys(selection).some(k=>!choices.some(c=>c.provider===k))))
    throw new CreatorInputError("候选账号已变化，请刷新");
  const updates=choices.map(({provider,options})=>{
    const proposed=options.filter(o=>o.proposed);
    if (selection===undefined && proposed.length>1) throw new CreatorInputError("请先在待审核中选择账号");
    const tags=isRecord(selection) ? selection[provider] : proposed.map(o=>o.tag);
    if (!Array.isArray(tags) || !tags.every(t=>typeof t==="string" && options.some(o=>o.tag===t && !o.owner)))
      throw new CreatorInputError("账号不可用或已关联其他画师，请刷新");
    return {provider,tags:[...new Set<string>(tags)]};
  });
  for (const {provider,tags} of updates) {
    const keep=JSON.stringify(tags);
    db.prepare("DELETE FROM creator_extra_sources WHERE creator_id=? AND provider=? AND tag NOT IN (SELECT value FROM json_each(?))").run(id,provider,keep);
    db.prepare("DELETE FROM creator_source_health WHERE creator_id=? AND provider=? AND tag NOT IN (SELECT value FROM json_each(?))").run(id,provider,keep);
    if (provider==="pixiv") db.prepare("DELETE FROM creator_identities WHERE creator_id=? AND provider='pixiv' AND external_id NOT IN (SELECT value FROM json_each(?))").run(id,keep);
    if (!tags.length) db.prepare("INSERT OR IGNORE INTO creator_extra_sources(creator_id,provider,tag) VALUES (?,?,'')").run(id,provider);
    for (const tag of tags) linkAccount(db,id,provider,tag);
  }
}

export function saveFindings(db:Db,probe:Probe,findings:Finding[]) {
  const current=remoteTargets(db,[probe.id])[0];
  const probeKey=(p:Probe|undefined)=>p?JSON.stringify([p.id,p.artist,p.name,p.urls]):"";
  if(probeKey(current)!==probeKey(probe) || db.prepare("SELECT 1 FROM creator_sync_jobs WHERE creator_id=?").get(probe.id))return;
  const ignored = JSON.parse(String(db.prepare("SELECT ignored FROM creator_remote WHERE creator_id=?").pluck().get(probe.id) ?? "[]")) as string[];
  const pending = findings.filter(f=>f.kind==="error" && !ignored.includes(f.message));
  if (findings.some(f=>f.kind==="verifiedTag" && f.value===probe.name)) {
    db.prepare("INSERT OR IGNORE INTO creator_extra_sources(creator_id,provider,tag) VALUES (?,'gelbooru',?)").run(probe.id,probe.name);
  }
  const rename=findings.find(f=>f.kind==="rename" && typeof f.value==="string" && !ignored.includes(f.message));
  if (rename && typeof rename.value==="string") applyRename(db,probe.id,probe.name,rename.value);
  const urls = findings.find(f=>f.kind==="urls")?.value;
  if (Array.isArray(urls)) {
    const before = accounts(probe.urls);
    const after = accounts(urls);
    const changes:string[] = [];
    for (const provider of new Set([...before.keys(),...after.keys()])) {
      const old = new Set(before.get(provider));
      if (old.size && [...old].every(t=>after.get(provider)?.has(t)) && old.size===after.get(provider)?.size &&
          db.prepare("SELECT 1 FROM creator_remote WHERE creator_id=?").get(probe.id)) continue;
      const extra = db.prepare("SELECT tag FROM creator_extra_sources WHERE creator_id=? AND provider=?").pluck().get(probe.id,provider);
      const bound=boundAccounts(db,probe.id,provider,probe.urls);
      for (const tag of bound) old.add(tag);
      const tags = after.get(provider) ?? new Set<string>();
      if ([...tags].every(t=>old.has(t)) && [...old].every(t=>tags.has(t)) &&
          tags.size===bound.length && bound.every(t=>tags.has(t))) continue;
      if (extra === "") continue;
      changes.push((provider==="pixiv"?"Pixiv":"X")+" · "+([...old].join("、")||"未绑定")+" → "+([...tags].join("、")||"已失效"));
    }
    const message=changes.join(" / ");
    if (message && !ignored.includes(message)) pending.push({kind:"urls",message,value:urls});
    if (!message || ignored.includes(message)) db.prepare(`INSERT INTO creator_remote(creator_id,urls) VALUES (?,?)
      ON CONFLICT(creator_id) DO UPDATE SET urls=excluded.urls`).run(probe.id,JSON.stringify(urls));
  }
  if (pending.some(f=>f.kind==="error")) {
    const previous=JSON.parse(String(db.prepare("SELECT findings FROM creator_maintenance WHERE creator_id=?").pluck().get(probe.id) ?? "[]")) as Finding[];
    for (const f of previous) if (f.kind!=="rename" && !pending.some(item=>item.kind===f.kind)) pending.push(f);
  }
  db.prepare(`INSERT INTO creator_maintenance(creator_id,findings) VALUES (?,?)
    ON CONFLICT(creator_id) DO UPDATE SET findings=excluded.findings`).run(probe.id,JSON.stringify(pending));
  if (!findings.some(f=>f.kind==="error")) {
    db.prepare(`INSERT OR REPLACE INTO creator_remote_checks(creator_id,checked_at) VALUES (?,?)`)
      .run(probe.id, Date.now());
  }
}

export function scanFolders(db:Db,watched:boolean) {
  return db.prepare(`WITH RECURSIVE scope(id) AS (
      SELECT folder_id FROM creator_watches UNION SELECT f.id FROM folders f JOIN scope s ON f.parent_id=s.id
    )
    INSERT INTO creator_candidates(provider,external_id,name,alias)
      SELECT 'folder',f.uid,f.name,f.full_path FROM folders f WHERE f.direct_count>0
      AND (?=0 OR f.id IN (SELECT id FROM scope))
      AND NOT EXISTS(SELECT 1 FROM creator_folders cf WHERE cf.folder_id=f.id)
      ON CONFLICT(provider,external_id) DO UPDATE SET name=excluded.name,alias=excluded.alias
      WHERE name<>excluded.name OR alias<>excluded.alias`).run(Number(watched)).changes;
}

function snapshot(db:Db,id:string) {
  const creator=db.prepare("SELECT name,aliases FROM creators WHERE id=?").get(id) as {name:string;aliases:string}|undefined;
  if(!creator)throw new CreatorInputError("创作者已移除");
  const status=db.prepare("SELECT destination,separate,findings FROM creator_maintenance WHERE creator_id=?").get(id) as
    {destination:string|null;separate:number;findings:string}|undefined;
  return {...creator,destination:status?.destination ?? null,separate:status?.separate ?? 0,findings:status?.findings ?? "[]"};
}

function restore(db:Db,id:string,state:ReturnType<typeof snapshot>) {
  db.prepare("UPDATE creators SET name=?,aliases=? WHERE id=?").run(state.name,state.aliases,id);
  db.prepare("INSERT OR REPLACE INTO creator_maintenance(creator_id,destination,separate,findings) VALUES (?,?,?,?)")
    .run(id,state.destination,state.separate,state.findings);
}

function requireIdle(db:Db,id:string) {
  if(db.prepare(`SELECT 1 FROM creator_sync_jobs WHERE creator_id=? UNION ALL
     SELECT 1 FROM creator_tasks WHERE kind='sync' AND target=? AND state IN ('queued','running','paused','failed')`).get(id,id))
    throw new CreatorInputError("请先处理该创作者的同步任务");
}

function repair(db:Db,entry:Record<string,unknown>) {
  const {id,kind,folder}=entry;
  if(typeof id!=="string")throw new CreatorInputError("创作者无效");
  if (kind!=="urls" || db.prepare("SELECT 1 FROM creator_sync_jobs WHERE creator_id=?").get(id))
    requireIdle(db,id);
  const original=snapshot(db,id);
  const next=structuredClone(original);
  const target=db.prepare(`SELECT f.id,f.name FROM creator_folders cf JOIN folders f ON f.id=cf.folder_id
    WHERE cf.creator_id=? AND f.uid=?`)
    .get(id,typeof folder==="string"?folder:"") as {id:number;name:string}|undefined;
  let label:string;
  if(kind==="merge" && target && typeof folder==="string"){
    const additions=db.prepare(`INSERT OR IGNORE INTO asset_folders(asset_id,folder_id)
      SELECT af.asset_id,? FROM creator_folders cf JOIN asset_folders af ON af.folder_id=cf.folder_id
        JOIN assets a ON a.rowid_pk=af.asset_id JOIN asset_creators ac ON ac.asset_id=a.rowid_pk AND ac.creator_id=cf.creator_id
      WHERE cf.creator_id=? AND cf.folder_id<>? AND a.is_deleted=0`).run(target.id,id,target.id).changes;
    db.prepare("UPDATE folders SET direct_count=direct_count+?,updated_at=? WHERE id=?").run(additions,Date.now(),target.id);
    db.prepare("UPDATE meta SET value=CAST(value AS INTEGER)+1 WHERE key='folder_revision'").run();
    db.prepare(`INSERT INTO creator_maintenance(creator_id,destination) VALUES (?,?)
      ON CONFLICT(creator_id) DO UPDATE SET destination=excluded.destination`).run(id,folder);
    db.prepare(`INSERT INTO creator_operations(creator_id,label,prior,result,updated,undone)
      VALUES (?,?, '', '', ?,2)`).run(id,original.name+" · 合并目录关联，新增 "+additions+" 项",Date.now());
    return additions;
  } else if(kind==="target" && target && typeof folder==="string"){
    next.destination=folder;
    label="指定同步文件夹";
  } else if(kind==="separate"){
    next.separate=entry.value===true?1:0;
    label=next.separate?"保留独立记录":"恢复重复检查";
  } else if(kind==="profile"){
    if(typeof entry.name!=="string" || !entry.name.trim() || entry.name.length>200 || !Array.isArray(entry.aliases) ||
      entry.aliases.length>200 || !entry.aliases.every(a=>typeof a==="string" && a.length<=200))throw new CreatorInputError("名称或别名无效");
    next.name=entry.name.trim();
    next.aliases=JSON.stringify([...new Set(entry.aliases)]);
    label="编辑名称和别名";
  } else if(kind==="folder" && target){
    next.name=target.name;
    label="采用当前文件夹资料";
  } else {
    const findings=JSON.parse(next.findings) as Finding[];
    const finding=findings.find(f=>f.kind===kind && f.message===entry.message);
    if(!finding || kind==="error")throw new CreatorInputError("检查结果已变化，请刷新");
    if (entry.keep===true || kind==="urls" || kind==="rename") {
      const [probe]=remoteTargets(db,[id]);
      if (!probe) throw new CreatorInputError("画师绑定已变化");
      const urls = kind==="urls" && Array.isArray(finding.value) ? finding.value : probe.urls;
      if (entry.keep===true) {
        db.prepare(`INSERT INTO creator_remote(creator_id,urls,ignored) VALUES (?,?,json_array(?))
          ON CONFLICT(creator_id) DO UPDATE SET urls=excluded.urls,ignored=json_insert(ignored,'$[#]',?)`)
          .run(id,JSON.stringify(urls),finding.message,finding.message);
      } else if (kind==="urls") {
        applyAccounts(db,id,urls,entry.accounts);
        if (entry.policy!==undefined) saveSubscription(db,id,entry.policy);
        db.prepare("INSERT OR REPLACE INTO creator_remote(creator_id,urls) VALUES (?,?)").run(id,JSON.stringify(urls));
      } else if (typeof finding.value==="string") {
        applyRename(db,id,probe.name,finding.value);
      }
      db.prepare("UPDATE creator_maintenance SET findings=? WHERE creator_id=?")
        .run(JSON.stringify(findings.filter(f=>f!==finding)),id);
      return 1;
    }
    throw new CreatorInputError("无效的修复操作");
  }
  if(JSON.stringify(original)===JSON.stringify(next))return 0;
  restore(db,id,next);
  db.prepare("INSERT INTO creator_operations(creator_id,label,prior,result,updated) VALUES (?,?,?,?,?)")
    .run(id,original.name+" · "+label,JSON.stringify(original),JSON.stringify(next),Date.now());
  return 1;
}

export function maintenanceView(db:Db) {
  const folders=db.prepare(`SELECT f.uid,f.full_path path,f.direct_count count,cf.creator_id id,
    cm.destination,coalesce(cm.separate,0) separate,
    c.name<>f.name renamed
    FROM creator_folders cf JOIN creators c ON c.id=cf.creator_id JOIN folders f ON f.id=cf.folder_id
    LEFT JOIN creator_maintenance cm ON cm.creator_id=c.id
    ORDER BY f.direct_count DESC`).all() as {uid:string;path:string;id:string;count:number;destination:string|null;separate:number;renamed:number}[];
  const remote=db.prepare("SELECT creator_id id,findings FROM creator_maintenance WHERE findings<>'[]'").all()
    .flatMap(r=>{const row=r as {id:string;findings:string};return (JSON.parse(row.findings) as Finding[]).map(({kind,message})=>({id:row.id,kind,message}));});
  const history=db.prepare("SELECT id,label,updated,undone FROM creator_operations ORDER BY id DESC LIMIT 200").all() as {id:number;label:string;updated:number;undone:number}[];
  const roots=db.prepare(`SELECT f.uid,f.full_path path,w.folder_id IS NOT NULL watched FROM folders f
    LEFT JOIN creator_watches w ON w.folder_id=f.id ORDER BY path`).all() as {uid:string;path:string;watched:number}[];
  const separate=db.prepare("SELECT creator_id FROM creator_maintenance WHERE separate=1").pluck().all() as string[];
  return {folders,remote,history,roots,separate};
}

export function maintain(db:Db,input:Record<string,unknown>,touchedCreatorIds?:Set<string>,subscribed?:string[]) {
  if(input.action==="watch"){
    if(typeof input.folder!=="string" || typeof input.enabled!=="boolean")throw new CreatorInputError("监控设置无效");
    const folder=db.prepare("SELECT id FROM folders WHERE uid=?").pluck().get(input.folder);
    if(typeof folder!=="number")throw new CreatorInputError("文件夹已移除");
    db.prepare(input.enabled?"INSERT OR IGNORE INTO creator_watches VALUES (?)":"DELETE FROM creator_watches WHERE folder_id=?").run(folder);
    if(input.enabled)scanFolders(db,true);
    return 1;
  }
  if(input.action==="undo"){
    if(typeof input.operation!=="number")throw new CreatorInputError("请选择操作");
    const op=db.prepare("SELECT creator_id,prior,result FROM creator_operations WHERE id=? AND undone=0").get(input.operation) as
      {creator_id:string;prior:string;result:string}|undefined;
    if(!op || JSON.stringify(snapshot(db,op.creator_id))!==op.result)throw new CreatorInputError("资料已更新，请先撤销较新的操作");
    requireIdle(db,op.creator_id);
    restore(db,op.creator_id,JSON.parse(op.prior));
    db.prepare("UPDATE creator_operations SET undone=1 WHERE id=?").run(input.operation);
    return 1;
  }
  if(input.action==="retryFailed")return db.prepare("UPDATE creator_tasks SET state='queued',updated=?,detail='' WHERE state='failed'").run(Date.now()).changes;
  if(input.action==="defaults"){
    const options=conversionOptions(input.options);
    db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES ('creator_conversion_defaults',?)")
      .run(JSON.stringify({...options,replace:false}));
    return 1;
  }
  if(input.action==="parallelism"){
    if(typeof input.value!=="number" || ![1,2,4,6,8].includes(input.value))throw new CreatorInputError("仅支持同时转换 1、2、4、6 或 8 张图片");
    db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES ('creator_conversion_limit',?)").run(String(input.value));
    return 1;
  }
  if(input.action==="clearTasks")return db.prepare("DELETE FROM creator_tasks WHERE state IN ('completed','cancelled')").run().changes;
  if(!Array.isArray(input.entries) || !input.entries.length || input.entries.length>500)throw new CreatorInputError("请选择 1 至 500 项");
  let count=0;
  for(const entry of input.entries){
    if(!isRecord(entry))throw new CreatorInputError("无效的批量项目");
    if(input.action==="approve"){
      const creatorId=decideCandidate(db,entry,subscribed);
      if(creatorId)touchedCreatorIds?.add(creatorId);
      count++;
    } else {
      const changed=repair(db,entry);
      if(changed && entry.kind==="urls" && entry.keep!==true && typeof entry.id==="string")touchedCreatorIds?.add(entry.id);
      count+=changed;
    }
  }
  return count;
}
