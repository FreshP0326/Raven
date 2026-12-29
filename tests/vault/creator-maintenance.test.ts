import Database from "better-sqlite3";
import { afterEach,beforeEach,expect,it,vi } from "vitest";
import { galleryTransport, sourceFailureEvidence } from "../../src/server/creator-gallery.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { saveSubscription, syncPolicy, syncSettings } from "../../src/server/vault/internal/sync-settings.js";
import { recordChecks } from "../../src/server/vault/internal/source-health.js";
import { reviewInbox } from "../../src/server/vault/internal/creator-review.js";
import { conversionDefaults,takeTask,taskActivity } from "../../src/server/vault/internal/creator-tasks.js";
import { initLibrarySchema } from "../../src/server/vault/internal/schema.js";
import { maintain,maintenanceView,remoteTargets,saveFindings,scanFolders } from "../../src/server/vault/internal/creator-maintenance.js";
import { readSyncBinding } from "../../src/server/vault/internal/creator-sync.js";
import { inspectCreators, decideCandidate, saveCandidates } from "../../src/server/vault/internal/creator-discovery.js";
import { creatorSortStats, computeCreatorUsage, creatorDetail, creatorPreviews, listCreators, listCreatorsSummary, mutateCreator } from "../../src/server/vault/internal/creators.js";
import { checkRemote } from "../../src/server/creator-lookup.js";

let db:Database.Database;
beforeEach(()=>{
  vi.stubEnv("DATA_DIR",join(tmpdir(),randomUUID()));
  db=new Database(":memory:");
  initLibrarySchema(db,{vaultId:"local"});
  db.exec(`INSERT INTO folders(id,uid,name,full_path,parent_id,direct_count,updated_at) VALUES
    (1,'root','Art','Art',NULL,0,0),(2,'a','Alice','Art/Alice',1,1,0),(3,'b','Alice','Print/Alice',NULL,1,0),
    (4,'c','Bob','Art/Bob',1,1,0)`);
});
afterEach(()=>{db.close();vi.unstubAllGlobals();vi.unstubAllEnvs();});
it("marks only the selected creator's live feed read and rejects stale IDs", () => {
  const alice = mutateCreator(db, { action: "create", name: "Alice" });
  const bob = mutateCreator(db, { action: "create", name: "Bob" });
  db.exec(`INSERT INTO blobs(content_hash,size,created_seq,created_at) VALUES (lower(hex(randomblob(32))),10,1,1);
    INSERT INTO assets(uid,blob_id,name,name_norm,size,btime,mtime,modification_time,random_key,is_deleted,created_at)
      VALUES ('a',1,'A','a',10,1,1,42,1,0,1),('b',1,'B','b',10,1,1,43,2,0,1),('c',1,'C','c',10,1,1,44,3,1,1);
    INSERT INTO creator_feed VALUES (1,1,1),(2,1,1),(3,1,1)`);
  db.prepare("INSERT INTO asset_creators VALUES (1,?),(2,?),(3,?)").run(alice,bob,alice);
  const action = "readCreatorFeed";
  expect(() => mutateCreator(db, { action, id: "missing" })).toThrow("创作者不存在");
  mutateCreator(db, { action, id: alice });
  expect(creatorDetail(db,alice).unread).toBe(0);
  expect(creatorDetail(db,bob).unread).toBe(1);
  expect(db.prepare("SELECT asset_id FROM creator_feed WHERE unread=1 ORDER BY asset_id").pluck().all()).toEqual([2,3]);
  mutateCreator(db, { action: "readFeed" });
  expect(listCreators(db).unread).toBe(0);
});

it("keeps creator notes and statistics scoped to the selected artist and live assets", () => {
  const id = mutateCreator(db, { action: "create", name: "Alice" });
  const other = mutateCreator(db, { action: "create", name: "Bob" });
  mutateCreator(db, { action: "update", id, note: "  光影参考  " });
  db.exec(`INSERT INTO blobs(content_hash,size,created_seq,created_at) VALUES (lower(hex(randomblob(32))),10,1,1);
    INSERT INTO assets(uid,blob_id,name,name_norm,size,btime,mtime,modification_time,random_key,is_deleted,created_at)
      VALUES ('live',1,'A','a',10,1,1,42,1,0,1),('deleted',1,'B','b',10,1,1,43,2,1,1);
    INSERT INTO assets(uid,blob_id,name,name_norm,size,btime,mtime,modification_time,random_key,created_at)
      VALUES ('recent',1,'C','c',10,1,1,44,3,1);
    UPDATE assets SET ext='png', width=CASE rowid_pk WHEN 1 THEN 4000 WHEN 2 THEN 8000 ELSE 1000 END, height=2000;
    INSERT INTO creator_feed VALUES (1,1,1),(2,1,1)`);
  db.prepare("INSERT INTO asset_creators VALUES (1,?),(2,?),(3,?)").run(id,id,id);
  db.prepare("INSERT INTO creator_extra_sources VALUES (?,'pixiv','123','2026-01-01')").run(id);
  expect(listCreators(db).creators[0]).toMatchObject({
    count: 2, updated: 44,
  });
  db.exec("UPDATE assets SET star=3, created_at=CASE is_deleted WHEN 1 THEN 99 ELSE 12 END WHERE rowid_pk IN (2,3)");
  expect(creatorSortStats(db)).toEqual([{ id, recent: 12, unread: 1, starred: 1 }]);
  expect(creatorPreviews(db, [id, other])).toEqual({
    [id]: [{ id: "recent", modificationTime: 44 }, { id: "live", modificationTime: 42 }],
    [other]: [],
  });
  expect(creatorDetail(db,id)).toMatchObject({
    note: "光影参考", bytes: 20, unread: 1, lastSync: "2026-01-01",
    banner: { id: "live", ext: "png", modificationTime: 42 }, avatar: { id: "recent", modificationTime: 44 },
  });
  db.exec("UPDATE assets SET width=3000, height=5000 WHERE uid='recent'");
  expect(creatorDetail(db,id).banner?.id).toBe("live");
  db.exec("UPDATE assets SET width=1500 WHERE uid='live'");
  expect(creatorDetail(db,id).banner?.id).toBe("recent");
  expect(creatorDetail(db,other)).toMatchObject({ note: "", bytes: 0, unread: 0, banner: null, avatar: null });
  expect(() => mutateCreator(db, { action: "update", id, note: "x".repeat(1001) })).toThrow("1000");
});

it("subscribes with the default interval and preserves an explicit schedule on retry", () => {
  const id = mutateCreator(db, {action:"create", name:"Alice"});
  const subscribe = {action:"update", id, autoSubscribe:true};
  expect(() => db.transaction(() => mutateCreator(db, subscribe))()).toThrow("请先订阅并设置来源");
  expect(listCreators(db).creators[0].subscribed).toBe(false);
  mutateCreator(db, {action:"setSource", id, provider:"gelbooru", tag:"alice", autoSubscribe:true});
  expect(listCreators(db).creators[0]).toMatchObject({subscribed:true, hours:-1});
  mutateCreator(db, {action:"schedule", id, hours:6});
  mutateCreator(db, subscribe);
  expect(listCreators(db).creators[0].hours).toBe(6);
  mutateCreator(db, {action:"update", id, subscribed:false});
  expect(listCreators(db).creators[0]).toMatchObject({subscribed:false, hours:null, sourceTag:"alice"});
  mutateCreator(db, subscribe);
  expect(listCreators(db).creators[0]).toMatchObject({subscribed:true, hours:-1});
});

it("defaults new subscriptions to automatic work imports",()=>{
  expect(syncPolicy(db).subscription.review).toBe(false);
});

it("keeps the chosen portrait and cover independent, scoped and reversible", () => {
  const id = mutateCreator(db,{action:"create",name:"Alice"});
  const other = mutateCreator(db,{action:"create",name:"Bob"});
  db.exec(`INSERT INTO blobs(content_hash,size,created_seq,created_at) VALUES (lower(hex(randomblob(32))),10,1,1);
    INSERT INTO assets(uid,blob_id,name,name_norm,size,btime,mtime,modification_time,random_key,created_at,width,height,star)
      VALUES ('wide',1,'A','a',10,1,1,42,1,1,4000,2000,1),('tall',1,'B','b',10,1,1,43,2,1,800,1400,0)`);
  mutateCreator(db,{action:"assign",id,assetUids:["wide","tall"]});
  const cover = {action:"profileImage",slot:"banner",assetUid:"tall",position:78,id};
  expect(() => mutateCreator(db,{...cover,id:other})).toThrow("有效图片");
  expect(() => mutateCreator(db,{...cover,position:101})).toThrow("封面位置");
  mutateCreator(db,cover);
  mutateCreator(db,{...cover,slot:"avatar",assetUid:"wide"});
  expect(creatorDetail(db,id)).toMatchObject({banner:{id:"tall"},bannerPosition:78,avatar:{id:"wide"},starred:1});
  mutateCreator(db,{...cover,slot:"avatar",assetUid:null});
  expect(creatorDetail(db,id)).toMatchObject({customAvatar:false,avatar:{id:"tall"},customBanner:true});
  db.exec("UPDATE assets SET is_deleted=1 WHERE uid='tall'");
  expect(creatorDetail(db,id)).toMatchObject({banner:{id:"wide"},customBanner:false,bannerPosition:35});
  db.exec("UPDATE assets SET is_deleted=0 WHERE uid='tall'");
  mutateCreator(db,{action:"unassign",id,assetUids:["tall"]});
  mutateCreator(db,{action:"assign",id,assetUids:["tall"]});
  expect(creatorDetail(db,id).customBanner).toBe(false);
});

it("watches subtrees, preserves ignored candidates and chooses a sync destination without deleting folders",()=>{
  maintain(db,{action:"watch",folder:"root",enabled:true});
  const candidates=inspectCreators(db).candidates;
  expect(candidates.map(c=>c.id)).toEqual(["a","c"]);
  maintain(db,{action:"approve",entries:[{provider:"folder",externalId:"c",dismiss:true},{provider:"folder",externalId:"a"}]});
  scanFolders(db,true);
  expect(inspectCreators(db).candidates).toHaveLength(0);
  const id=listCreators(db).creators[0].id;
  db.prepare("INSERT INTO creator_sources VALUES (?,'gelbooru','alice','{}')").run(id);
  db.prepare("INSERT INTO creator_folders VALUES (?,3)").run(id);
  expect(()=>readSyncBinding(db,id,false)).toThrow("同步目标");
  maintain(db,{action:"repair",entries:[{id,kind:"target",folder:"b"}]});
  expect(readSyncBinding(db,id,false).folder).toBe("b");
  expect(listCreators(db).creators[0].folderIds).toHaveLength(2);
  db.prepare("INSERT INTO blobs(content_hash,size,created_seq,created_at) VALUES (?,12,1,1)").run("a".repeat(64));
  db.exec(`INSERT INTO assets(uid,blob_id,name,name_norm,btime,mtime,modification_time,random_key,created_at)
      VALUES ('artwork',1,'sun','sun',1,1,1,1,1);
    INSERT INTO asset_folders VALUES (1,2)`);
  db.prepare("INSERT INTO asset_creators VALUES (1,?)").run(id);
  const merge={action:"repair",entries:[{id,kind:"merge",folder:"b"}]};
  expect(maintain(db,merge)).toBe(1);
  expect(maintain(db,merge)).toBe(0);
  expect(db.prepare("SELECT folder_id FROM asset_folders ORDER BY folder_id").pluck().all()).toEqual([2,3]);
});
it("applies remote renames automatically and rejects stale undo",async()=>{
  vi.stubEnv("GELBOORU_API_KEY","test").stubEnv("GELBOORU_USER_ID","1");
  saveCandidates(db,[{provider:"danbooru",id:"1",name:"artist1",alias:""}]);
  const id=decideCandidate(db,{provider:"danbooru",externalId:"1"});
  saveSubscription(db,id,{mode:"priority",order:["gelbooru","danbooru"],review:false});
  const [probe]=remoteTargets(db,[id]);
  vi.stubGlobal("fetch",vi.fn().mockResolvedValueOnce(Response.json({name:"new_artist"}))
    .mockResolvedValueOnce(Response.json([{url:"https://example.org/one"}])).mockResolvedValueOnce(Response.json({tag:[]})));
  const findings=await checkRemote(probe);
  expect(findings.map(f=>f.kind)).toEqual(["rename","urls"]);
  saveFindings(db,probe,findings);
  expect(readSyncBinding(db,id,false).sources[0].tag).toBe("new_artist");
  expect(reviewInbox(db).changes).toEqual([]);
  maintain(db,{action:"repair",entries:[{id,kind:"profile",name:"Alice",aliases:[]}]});
  const first=maintenanceView(db).history[0].id;
  maintain(db,{action:"repair",entries:[{id,kind:"profile",name:"Alice 2",aliases:["Alice"]}]});
  expect(()=>maintain(db,{action:"undo",operation:first})).toThrow("较新");
  maintain(db,{action:"undo",operation:maintenanceView(db).history[0].id});
  maintain(db,{action:"undo",operation:first});
  expect(listCreators(db).creators[0].name).toBe("new_artist");
});
it("only trusts an exact artist in Gelbooru suggestions and keeps uncertain bindings",async()=>{
  vi.stubEnv("GELBOORU_API_KEY",undefined);
  const probe={id:"1",artist:"1",name:"wave",urls:[]};
  const replies=vi.fn();
  for(const result of [[{value:"wave",category:"artist"}],[{value:"wave",category:"tag"},{value:"wave2",category:"artist"}],[]]){
    replies.mockResolvedValueOnce(Response.json({name:"wave"})).mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(Response.json(result));
  }
  vi.stubGlobal("fetch",replies);
  expect(await checkRemote(probe)).toMatchObject([{kind:"verifiedTag",value:"wave"}]);
  expect(await checkRemote(probe)).toEqual([]);
  expect(await checkRemote(probe)).toEqual([]);
});

it("subscribes once, reviews social account changes, and applies renames automatically",()=>{
  saveCandidates(db,[{provider:"danbooru",id:"919",name:"wave",alias:"sea"}]);
  const candidate={provider:"danbooru",externalId:"919"};
  const id=decideCandidate(db,candidate);
  expect(decideCandidate(db,candidate)).toBe(id);
  expect(listCreators(db).creators[0]).toMatchObject({subscribed:true,hours:-1});
  const probe=()=>remoteTargets(db,[id])[0];
  const urls=["https://www.pixiv.net/users/4321","https://twitter.com/wave"];
  saveFindings(db,probe(),[{kind:"verifiedTag",message:"verified",value:"wave"},{kind:"urls",message:"new",value:urls}]);
  expect(reviewInbox(db).changes).toHaveLength(1);
  expect(taskActivity(db,0).reviews).toBe(1);
  const initial=reviewInbox(db).changes[0];
  maintain(db,{action:"repair",entries:[{id,kind:initial.kind,message:initial.message,
    accounts:{pixiv:["4321"],x:["https://x.com/wave"]}}]});
  expect(maintenanceView(db).remote).toEqual([]);
  expect(taskActivity(db,0).reviews).toBe(0);
  const sources=()=>readSyncBinding(db,id,false).sources.map(s=>s.tag);
  expect(sources()).toEqual(["wave"]);
  saveSubscription(db,id,{mode:"priority",order:["gelbooru","pixiv","x","danbooru"],review:false});
  expect(sources()).toEqual(["wave","4321","https://x.com/wave","wave"]);
  const migrated=[urls[0],"https://x.com/wave2"];
  saveFindings(db,probe(),[{kind:"urls",message:"migration",value:migrated},{kind:"rename",message:"rename",value:"wave2"}]);
  expect(sources()).toContain("https://x.com/wave");
  expect(probe().name).toBe("wave2");
  expect(taskActivity(db,0).reviews).toBe(1);
  const changes=maintenanceView(db).remote;
  expect(changes).toHaveLength(1);
  maintain(db,{action:"repair",entries:changes});
  expect(sources()).toEqual(["wave2","4321","https://x.com/wave2","wave2"]);
  expect(maintenanceView(db).remote).toEqual([]);
  saveFindings(db,probe(),[{kind:"urls",message:"removed",value:[urls[0]]}]);
  maintain(db,{action:"repair",entries:maintenanceView(db).remote});
  expect(sources()).not.toContain("https://x.com/wave2");
});

it("gives sync work priority, bounds conversion slots, and only defaults to copies",()=>{
  maintain(db,{action:"defaults",options:{format:"webp",quality:70,effort:4,minBytes:0,minSaving:5,replace:true}});
  expect(conversionDefaults(db)).toMatchObject({format:"webp",quality:70,replace:false});
  maintain(db,{action:"parallelism",value:2});
  const add=db.prepare("INSERT INTO creator_tasks(kind,target,title,options,updated) VALUES (?,?,'test','{}',0)");
  for(const target of ["one","two","three"])add.run("convert",target);
  add.run("sync","artist");
  expect(takeTask(db)?.kind).toBe("sync");
  expect(takeTask(db,true)?.target).toBe("one");
  expect(takeTask(db,true)?.target).toBe("two");
  expect(takeTask(db,true)).toBeNull();
});
it("deletes creator groups while preserving creators and clearing memberships",()=>{
  const creatorId=mutateCreator(db,{action:"create",name:"Alice"});
  const groupId=mutateCreator(db,{action:"createGroup",name:"收藏画师"});
  mutateCreator(db,{action:"group",id:creatorId,groupId,member:true});
  expect(listCreators(db).groups).toEqual([{id:groupId,name:"收藏画师",tone:null}]);
  expect(listCreators(db).creators[0].groups).toEqual([groupId]);
  expect(mutateCreator(db,{action:"deleteGroup",id:groupId})).toBe(groupId);
  expect(listCreators(db).groups).toEqual([]);
  expect(listCreators(db).creators.map(c=>({id:c.id,groups:c.groups}))).toEqual([{id:creatorId,groups:[]}]);
  expect(()=>mutateCreator(db,{action:"deleteGroup",id:groupId})).toThrow("分组不存在");
});

it("reviews multiple accounts without enabling their sites and rechecks ownership on confirmation",()=>{
  saveCandidates(db,[{provider:"danbooru",id:"921",name:"tide",alias:""}]);
  const id=decideCandidate(db,{provider:"danbooru",externalId:"921"});
  const other=mutateCreator(db,{action:"create",name:"Other"});
  db.prepare("INSERT INTO creator_identities VALUES ('pixiv','987',?)").run(other);
  const probe=()=>remoteTargets(db,[id])[0];
  const urls=["https://www.pixiv.net/users/123","https://x.com/tide"];
  saveFindings(db,probe(),[{kind:"verifiedTag",message:"ok",value:"tide"},{kind:"urls",message:"init",value:urls}]);
  const initial=reviewInbox(db).changes[0];
  maintain(db,{action:"repair",entries:[{id,kind:initial.kind,message:initial.message,
    accounts:{pixiv:["123"],x:["https://x.com/tide"]}}]});
  const value=[...urls,"https://www.pixiv.net/users/987","https://twitter.com/tide_alt"];
  saveFindings(db,probe(),[{kind:"urls",message:"change",value}]);
  const [change]=reviewInbox(db).changes;
  expect(change.accounts).toMatchObject([
    {provider:"pixiv",options:[{tag:"123",current:true},{tag:"987",current:false,owner:"Other"}]},
    {provider:"x",options:[{tag:"https://x.com/tide",current:true},{tag:"https://x.com/tide_alt",current:false}]},
  ]);
  const repair=(pixiv:string[])=>maintain(db,{action:"repair",entries:[{...change,policy:undefined,
    accounts:{pixiv,x:["https://x.com/tide","https://x.com/tide_alt"]}}]});
  expect(()=>repair(["123","987"])).toThrow("其他画师");
  expect(()=>repair(["999"])).toThrow("账号不可用");
  repair(["123"]);
  expect(readSyncBinding(db,id,false).sources.map(s=>s.provider)).toEqual(["gelbooru"]);
  saveSubscription(db,id,{mode:"priority",order:["x"],review:false});
  expect(readSyncBinding(db,id,false).sources.map(s=>s.tag)).toEqual(["https://x.com/tide","https://x.com/tide_alt"]);
  saveFindings(db,probe(),[{kind:"urls",message:"repeat",value}]);
  expect(reviewInbox(db).changes).toHaveLength(0);
});

it("migrates single-account cursors, health and the former factory download order once",()=>{
  const id=mutateCreator(db,{action:"create",name:"Legacy"});
  db.exec(`DROP TABLE creator_extra_sources;
    CREATE TABLE creator_extra_sources(creator_id TEXT,provider TEXT,tag TEXT,last_sync TEXT,PRIMARY KEY(creator_id,provider));
    DROP TABLE creator_source_health;
    CREATE TABLE creator_source_health(creator_id TEXT,provider TEXT,tag TEXT,failures INTEGER,PRIMARY KEY(creator_id,provider));`);
  db.prepare("INSERT INTO creator_extra_sources VALUES (?,'pixiv','123','2026-01-01')").run(id);
  db.prepare("INSERT INTO creator_source_health VALUES (?,'pixiv','123',3)").run(id);
  db.prepare("INSERT OR REPLACE INTO meta VALUES ('creator_sync_policy',?)").run(JSON.stringify({
    subscription:{mode:"priority",order:["gelbooru","pixiv","gallery","danbooru"],review:true},
  }));
  initLibrarySchema(db);
  initLibrarySchema(db);
  expect(creatorDetail(db,id)).toMatchObject({lastSync:"2026-01-01",globalSubscription:{order:["gelbooru"],review:true}});
  expect(reviewInbox(db).legacy).toMatchObject([{tag:"123",failures:3}]);
  expect(reviewInbox(db).failures).toEqual([]);
  expect(taskActivity(db,0).reviews).toBe(0);
});

it("only accepts explicit Pixiv user evidence, never a generic 404, HTML or rate limit",async()=>{
  const fetch=vi.fn();
  vi.stubGlobal("fetch",fetch);
  const check=(error:string)=>sourceFailureEvidence(galleryTransport,{provider:"pixiv",tag:"123"},
    new Error(error),new AbortController().signal,syncSettings(db));
  expect(await check("HTTP 429")).toMatchObject({state:"temporary"});
  expect(fetch).not.toHaveBeenCalled();
  fetch.mockResolvedValueOnce(new Response("not found",{status:404}));
  expect(await check("HTTP 404")).toMatchObject({state:"temporary"});
  fetch.mockResolvedValueOnce(Response.json({error:true,message:"Not Found"},{status:404}));
  expect(await check("HTTP 404")).toMatchObject({state:"temporary"});
  fetch.mockImplementation(async()=>Response.json({error:true,message:"This user has left pixiv."},{status:404}));
  expect(await check("HTTP 404")).toEqual({state:"confirmed",reason:"账号已注销"});
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(String(fetch.mock.calls[3][0])).toContain("/ajax/user/123?");
});

it("groups 86 same-site timeouts and counts successful checks without creating reviews",()=>{
  for(let i=0;i<86;i++) {
    const id=mutateCreator(db,{action:"create",name:"Artist"+i});
    recordChecks(db,id,[{provider:"gelbooru",tag:"tag"+i,checked:100000+i,elapsed:30000,
      result:{state:"temporary",reason:"请求超时"}}]);
  }
  const {failures,diagnostics}=reviewInbox(db);
  expect(failures).toEqual([]);
  expect(taskActivity(db,0).reviews).toBe(0);
  expect(diagnostics).toHaveLength(1);
  expect(diagnostics[0]).toMatchObject({attempts:86,successes:0,site:"Gelbooru"});
  expect(diagnostics[0].items).toHaveLength(86);
  const item=diagnostics[0].items[0];
  recordChecks(db,item.id,[{...item,checked:200000,result:{state:"ok"}}],true);
  expect(reviewInbox(db).diagnostics[0]).toMatchObject({attempts:87,successes:1});
  expect(reviewInbox(db).diagnostics[0].items).toHaveLength(85);
});

it("persists group colors and reverses only changed memberships across groups", () => {
  const a = mutateCreator(db, { action: "create", name: "A" });
  const b = mutateCreator(db, { action: "create", name: "B" });
  const first = mutateCreator(db, { action: "createGroup", name: "A", tone: 3, memberId: a });
  const second = mutateCreator(db, { action: "createGroup", name: "B" });
  expect(listCreators(db).groups[0].tone).toBe(3);
  mutateCreator(db, { action: "renameGroup", id: first, name: "A", tone: 5 });
  expect(listCreators(db).groups[0].tone).toBe(5);
  const apply = db.transaction((groups: [string,string[]][], member: boolean) =>
    mutateCreator(db, { action: "editMemberships", groups, member }));
  const delta: [string,string[]][] = [[first,[b]],[second,[a,b]]];
  apply(delta, true);
  expect(listCreators(db).creators.every(p => p.groups.length === 2)).toBe(true);
  apply(delta, false);
  expect(listCreators(db).creators.map(p => p.groups)).toEqual([[first],[]]);
  expect(() => apply([[second,[b]],[first,[a]]], true)).toThrow("已变化");
  expect(listCreators(db).creators.map(p => p.groups)).toEqual([[first],[]]);
});

it("keeps other memberships when editing one creator or a batch", () => {
  const a = mutateCreator(db, { action: "create", name: "A" });
  const b = mutateCreator(db, { action: "create", name: "B" });
  const scene = mutateCreator(db, { action: "createGroup", name: "场景", memberId: a });
  const cover = mutateCreator(db, { action: "createGroup", name: "封面" });
  mutateCreator(db, { action: "groupMembers", id: cover, changes: [[a, true], [b, true]] });
  const memberships = () => listCreators(db).creators.map(person => new Set(person.groups));
  expect(memberships()).toEqual([new Set([scene, cover]), new Set([cover])]);
  mutateCreator(db, { action: "group", id: a, groupId: scene, member: false });
  expect(memberships()).toEqual([new Set([cover]), new Set([cover])]);
  mutateCreator(db, { action: "groupMembers", id: cover, changes: [[a, false], [b, false]] });
  expect(memberships()).toEqual([new Set(), new Set()]);
});

it("transfers creator sources and memberships, preserving assets on profile removal",()=>{
  const a=mutateCreator(db,{action:"create",name:"First",topic:true});
  const b=mutateCreator(db,{action:"create",name:"Second"});
  const group=mutateCreator(db,{action:"createGroup",name:"Draft",memberId:a});
  mutateCreator(db,{action:"renameGroup",id:group,name:"Studio"});
  mutateCreator(db,{action:"setSource",id:a,provider:"pixiv",tag:"12345"});
  db.exec(`INSERT INTO blobs(content_hash,size,created_seq,created_at) VALUES (lower(hex(randomblob(32))),10,1,1);
    INSERT INTO assets(uid,blob_id,name,name_norm,size,btime,mtime,modification_time,random_key,is_deleted,created_at)
      VALUES ('asset',1,'A','a',10,1,1,42,1,0,1)`);
  db.prepare("INSERT INTO asset_creators VALUES (1,?)").run(a);
  expect(()=>mutateCreator(db,{action:"mergeCreator",id:a,target:a})).toThrow();
  mutateCreator(db,{action:"mergeCreator",id:a,target:b});
  expect(listCreators(db).creators).toMatchObject([{id:b,count:1,groups:[group],provider:"pixiv"}]);
  mutateCreator(db,{action:"groupMembers",id:group,changes:[[b,false]]});
  expect(listCreators(db).creators[0].groups).toEqual([]);
  mutateCreator(db,{action:"deleteCreator",id:b});
  expect(db.prepare("SELECT is_deleted FROM assets").pluck().get()).toBe(0);
});

it("upgrades local legacy bindings once, preserving overrides, cursors and skipped works", () => {
  const id = mutateCreator(db, {action:"create", name:"Alice"});
  const empty = mutateCreator(db, {action:"create", name:"Bob"});
  db.exec(`
    CREATE TABLE pixie_bindings(folder_uid TEXT PRIMARY KEY,creator_id TEXT,settings TEXT,progress TEXT);
    CREATE TABLE pixie_seen(folder_uid TEXT PRIMARY KEY,identities TEXT);
    CREATE TABLE pixie_exclusions(identity TEXT PRIMARY KEY);
    INSERT INTO pixie_seen VALUES ('a','["gelbooru:7"]');
    INSERT INTO pixie_exclusions VALUES ('{"sourceKey":"gelbooru","sourcePostId":"8","md5":"ABC"}');
  `);
  const add = db.prepare("INSERT INTO pixie_bindings VALUES (?,?,?,?)");
  const stamp = "2026-01-01T00:00:00Z";
  const progress = JSON.stringify({sourceSync:{gelbooru:{initialSyncCompleted:true,lastSuccessfulSyncAt:stamp}}});
  const settings = JSON.stringify({danbooru:"alice",gelbooru:{tag:"alice_g"},rules:{maxItems:30}});
  add.run("a",id,settings,progress);
  db.prepare("INSERT INTO creator_sync_jobs VALUES (?,?)").run(id,JSON.stringify({bindingFolder:"a",sourceVersion:settings}));
  add.run("c",empty,JSON.stringify({danbooru:"bob",gelbooru:{tag:"bob_g"}}),progress);
  db.prepare("INSERT INTO creator_folders VALUES (?,2)").run(id);
  db.prepare("INSERT INTO creator_extra_sources VALUES (?,'gelbooru','edited',NULL)").run(empty);
  initLibrarySchema(db);
  const binding = readSyncBinding(db,id,false);
  expect(binding).toMatchObject({folder:"a",rules:{maxItems:30},sources:[{tag:"alice_g",after:stamp}]});
  expect(db.prepare("SELECT plan->>'sourceVersion' FROM creator_sync_jobs WHERE creator_id=?").pluck().get(id)).toBe(binding.sourceVersion);
  db.prepare("DELETE FROM creator_sync_jobs WHERE creator_id=?").run(id);
  expect(binding.known).toEqual(new Set(["gelbooru:7","gelbooru:8","md5:abc"]));
  expect(readSyncBinding(db,empty,false).sources).toEqual([{provider:"gelbooru",tag:"edited",after:undefined}]);
  mutateCreator(db,{action:"setSource",id,provider:"gelbooru",remove:true});
  initLibrarySchema(db);
  expect(listCreators(db).creators).toHaveLength(2);
  expect(readSyncBinding(db,id,false,true).sources.map(s=>s.tag)).toEqual(["alice"]);
});

it("migrates legacy gallery X sources into first-class x provider idempotently", () => {
  const id = mutateCreator(db, { action: "create", name: "Social" });
  db.prepare("DELETE FROM meta WHERE key='creator_social_providers_v1'").run();
  db.prepare("INSERT INTO creator_sources VALUES (?,'gallery','https://twitter.com/SocialUser','{\"sourceSync\":{\"gallery\":{\"initialSyncCompleted\":true,\"lastSuccessfulSyncAt\":\"2026-01-01T00:00:00Z\"}}}')").run(id);
  saveSubscription(db, id, { mode: "priority", order: ["gallery"], review: false });
  initLibrarySchema(db);
  initLibrarySchema(db);
  const binding = readSyncBinding(db, id, false);
  expect(binding.policy.order).toEqual(["x"]);
  expect(binding.sources).toMatchObject([{ provider: "x", tag: "https://x.com/socialuser", after: "2026-01-01T00:00:00Z" }]);
});

it("keeps creator_usage accurate via triggers and filters creatorPreviews to live images/animations", () => {
  const a = mutateCreator(db, { action: "create", name: "Alice" });
  const b = mutateCreator(db, { action: "create", name: "Bob" });
  db.exec(`
    INSERT INTO blobs(content_hash,size,created_seq,created_at) VALUES (lower(hex(randomblob(32))),10,1,1);
    INSERT INTO assets(uid,blob_id,name,name_norm,ext,media_type,size,btime,mtime,modification_time,random_key,is_deleted,created_at)
      VALUES
        ('img1',1,'I1','i1','png','image',10,1,1,100,1,0,1),
        ('img2',1,'I2','i2','gif','animation',10,1,1,200,2,0,1),
        ('vid1',1,'V1','v1','mp4','video',10,1,1,300,3,0,1),
        ('del1',1,'D1','d1','png','image',10,1,1,400,4,1,1);
  `);
  db.prepare("INSERT INTO asset_creators VALUES (1,?),(2,?),(3,?),(4,?)").run(a, a, a, a);
  expect(listCreators(db).creators.find(c => c.id === a)).toMatchObject({ count: 3, updated: 300 });
  expect(creatorPreviews(db, [a, b])).toEqual({
    [a]: [{ id: "img2", modificationTime: 200 }, { id: "img1", modificationTime: 100 }],
    [b]: [],
  });

  // Update modification_time upward on live asset.
  db.exec("UPDATE assets SET modification_time=350 WHERE uid='img1'");
  expect(listCreators(db).creators.find(c => c.id === a)).toMatchObject({ count: 3, updated: 350 });

  // Trash and restore.
  db.exec("UPDATE assets SET is_deleted=1 WHERE uid='img1'");
  expect(listCreators(db).creators.find(c => c.id === a)?.count).toBe(2);
  db.exec("UPDATE assets SET is_deleted=0 WHERE uid='img1'");
  expect(listCreators(db).creators.find(c => c.id === a)).toMatchObject({ count: 3, updated: 350 });

  // Unlink one live asset.
  db.prepare("DELETE FROM asset_creators WHERE asset_id=2 AND creator_id=?").run(a);
  expect(listCreators(db).creators.find(c => c.id === a)?.count).toBe(2);

  // Merge creator a into b and confirm triggers track transferred links.
  mutateCreator(db, { action: "mergeCreator", id: a, target: b });
  expect(listCreators(db).creators.find(c => c.id === b)).toMatchObject({ count: 2, updated: 350 });

  // Purge assets directly (cascade delete).
  db.exec("DELETE FROM assets WHERE uid IN ('img1','vid1')");
  expect(listCreators(db).creators.find(c => c.id === b)).toMatchObject({ count: 0, updated: 0 });

  // Delete creator removes creator_usage row cleanly via FK cascade.
  mutateCreator(db, { action: "deleteCreator", id: b });
  expect(db.prepare("SELECT count(*) FROM creator_usage").pluck().get()).toBe(0);
});

it("uses creator_feed sort indexes without temp B-tree even without ANALYZE", () => {
  const explain = (sql: string) =>
    (db.prepare("EXPLAIN QUERY PLAN " + sql).all() as Array<{ detail: string }>).map(r => r.detail).join("\n");

  const feedDesc = explain(
    `SELECT a.rowid_pk, feed.received
     FROM creator_feed feed CROSS JOIN assets a ON a.rowid_pk = feed.asset_id JOIN blobs b ON b.id = a.blob_id
     WHERE a.is_deleted = 0
     ORDER BY feed.received DESC, feed.asset_id DESC LIMIT 61`,
  );
  expect(feedDesc).toContain("creator_feed_received");
  expect(feedDesc).not.toContain("TEMP B-TREE");

  const feedAsc = explain(
    `SELECT a.rowid_pk, feed.received
     FROM creator_feed feed CROSS JOIN assets a ON a.rowid_pk = feed.asset_id JOIN blobs b ON b.id = a.blob_id
     WHERE a.is_deleted = 0 AND (feed.received > 100 OR (feed.received = 100 AND feed.asset_id > 5))
     ORDER BY feed.received ASC, feed.asset_id ASC LIMIT 61`,
  );
  expect(feedAsc).toContain("creator_feed_received");
  expect(feedAsc).not.toContain("TEMP B-TREE");

  const unreadDesc = explain(
    `SELECT a.rowid_pk, feed.received
     FROM creator_feed feed CROSS JOIN assets a ON a.rowid_pk = feed.asset_id JOIN blobs b ON b.id = a.blob_id
     WHERE a.is_deleted = 0 AND feed.unread = 1
       AND (feed.received < 100 OR (feed.received = 100 AND feed.asset_id < 5))
     ORDER BY feed.received DESC, feed.asset_id DESC LIMIT 61`,
  );
  expect(unreadDesc).toContain("creator_feed_unread_received");
  expect(unreadDesc).not.toContain("TEMP B-TREE");

  const unreadAsc = explain(
    `SELECT a.rowid_pk, feed.received
     FROM creator_feed feed CROSS JOIN assets a ON a.rowid_pk = feed.asset_id JOIN blobs b ON b.id = a.blob_id
     WHERE a.is_deleted = 0 AND feed.unread = 1
     ORDER BY feed.received ASC, feed.asset_id ASC LIMIT 61`,
  );
  expect(unreadAsc).toContain("creator_feed_unread_received");
  expect(unreadAsc).not.toContain("TEMP B-TREE");
});

it("returns slim sidebar creator summary quickly and counts unread via covering indexes", () => {
  const alice = mutateCreator(db, { action: "create", name: "Alice" });
  mutateCreator(db, { action: "update", id: alice, favorite: true });
  db.prepare("UPDATE creators SET aliases=? WHERE id=?").run(JSON.stringify(["ali"]), alice);
  const group = mutateCreator(db, { action: "createGroup", name: "Main", tone: 2, memberId: alice });
  mutateCreator(db, { action: "setSource", id: alice, provider: "pixiv", tag: "12345" });
  db.exec(`
    INSERT INTO blobs(content_hash,size,created_seq,created_at) VALUES (lower(hex(randomblob(32))),10,1,1);
    INSERT INTO assets(uid,blob_id,name,name_norm,ext,media_type,size,btime,mtime,modification_time,random_key,is_deleted,created_at)
      VALUES
        ('live1',1,'L1','l1','png','image',10,1,1,100,1,0,1),
        ('del1',1,'D1','d1','png','image',10,1,1,200,2,1,1);
    INSERT INTO creator_feed VALUES (1,100,1),(2,200,1);
  `);
  db.prepare("INSERT INTO asset_creators VALUES (1,?),(2,?)").run(alice, alice);

  const summary = listCreatorsSummary(db);
  expect(summary).toMatchObject({
    countsReady: true,
    partial: true,
    unread: 1,
    groups: [{ id: group, name: "Main", tone: 2 }],
  });
  expect(summary.creators[0]).toMatchObject({
    id: alice,
    name: "Alice",
    topic: false,
    favorite: true,
    subscribed: false,
    aliases: ["ali"],
    count: 1,
    updated: 100,
    groups: [group],
    provider: null,
    sourceTag: null,
    accounts: [],
    extras: {},
    folderIds: [],
  });

  expect(computeCreatorUsage(db)).toEqual([{ id: alice, count: 1, updated: 100 }]);

  const unreadPlan = (
    db.prepare(
      "EXPLAIN QUERY PLAN SELECT count(*) FROM creator_feed WHERE unread = 1 AND asset_id NOT IN (SELECT rowid_pk FROM assets WHERE is_deleted = 1)",
    ).all() as Array<{ detail: string }>
  ).map(r => r.detail).join("\n");
  expect(unreadPlan).toContain("creator_feed_unread");
  expect(unreadPlan).toContain("COVERING INDEX");
  expect(unreadPlan).not.toContain("SEARCH assets USING INTEGER PRIMARY KEY");
});
