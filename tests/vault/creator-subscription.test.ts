import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { CreatorSync } from "../../src/server/creator-sync.js";
import { LibraryEngineManager } from "../../src/server/library-engine-manager.js";
import { LibraryProfileStore } from "../../src/server/library-profiles.js";
import type { GalleryTransport, Provider } from "../../src/server/creator-gallery.js";
import type { VaultApplicationService } from "../../src/server/vault/index.js";

async function exercise(transport:GalleryTransport, run:(vault:VaultApplicationService,sync:CreatorSync,id:string)=>Promise<void>) {
  const root = mkdtempSync(join(tmpdir(),"subscription-test-"));
  const profiles = new LibraryProfileStore(join(root,"data"),join(root,"unused.library"));
  const profile = await profiles.createVault(join(root,"Test.vault"),"Test");
  await profiles.activate(profile.id);
  const manager = new LibraryEngineManager(profiles,join(root,"data"),{readPoolSize:1,bypassFreeSpaceCheck:true});
  const sync = new CreatorSync(()=>manager.getVaultService(),transport);
  try {
    expect((await manager.tryMountActiveOnStartup()).ok).toBe(true);
    const vault = manager.getVaultService()!;
    const id = await vault.changeCreator({action:"create",name:"Prints"});
    await vault.changeCreator({action:"setSource",id,provider:"gelbooru",tag:"prints",autoSubscribe:true});
    await vault.changeCreator({action:"setSource",id,provider:"pixiv",tag:"123"});
    await run(vault,sync,id);
  } finally {
    sync.close();
    await manager.safeEjectIfVault();
    rmSync(root,{recursive:true,force:true});
  }
}

describe("creator subscriptions",()=>{
  it("saves schedule, account priority and rules atomically and keeps remaining bindings on removal", async () => {
    await exercise({ async enumerate() { return []; }, async download() {} }, async (vault, _sync, id) => {
      await vault.changeCreator({ action: "setSource", id, provider: "pixiv", tag: "456", append: true });
      const policy = { mode: "priority", order: ["pixiv", "gelbooru"], review: true, accounts: [
        { provider: "pixiv", tag: "456", enabled: true },
        { provider: "pixiv", tag: "123", enabled: false },
        { provider: "gelbooru", tag: "prints", enabled: true },
      ] };
      const rules = { ratings: ["g"], includeTags: ["print"], excludeTags: [], initialAfter: "", convert: "inherit" };
      const change = { action: "saveSync", id, policy, rules, hours: 6 };
      await expect(vault.changeCreator({ ...change, hours: 999 })).rejects.toThrow();
      expect((await vault.creatorDetail(id)).subscription).toBeNull();
      expect((await vault.creatorSyncBinding(id, false)).rules).toEqual({});
      await vault.changeCreator(change);
      const binding = await vault.creatorSyncBinding(id, false);
      expect(binding.sources.map(a => a.tag)).toEqual(["456", "prints"]);
      expect(binding.rules).toMatchObject({ ratings: ["g"], includeTags: ["print"] });
      await vault.changeCreator({ action: "setSource", id, provider: "gelbooru", tag: "prints", remove: true, unbind: true });
      expect((await vault.creatorSyncBinding(id, false)).sources.map(a => a.tag)).toEqual(["456"]);
      await vault.changeCreator({ action: "saveSync", id, policy: { ...policy, accounts: [], order: [] } });
      await expect(vault.creatorSyncBinding(id, false)).rejects.toThrow(/未绑定/);
    });
  });

  it("orders synced artwork by publication across tied and undated pages", async () => {
    const dates = ["2024-01-01T01:00:00+08:00", "invalid", "2023-12-31T18:00:00Z", undefined, "2023-12-31T17:00:00Z"];
    await exercise({
      async enumerate({ provider }) {
        return provider === "gelbooru" ? dates.map((createdAt, i) => ({
          provider, id: String(i + 1), md5: "", rating: "g", tags: [], createdAt,
        })) : [];
      },
      async download(post, dir) {
        const background = { r: Number(post.id) * 45, g: 80, b: 100 };
        writeFileSync(join(dir, "original"), await sharp({ create: { width: 80, height: 60, channels: 3, background } }).png().toBuffer());
      },
    }, async (vault, sync, creatorId) => {
      const { plan } = await sync.handle(vault, { action: "preview", creatorId, full: true });
      await sync.handle(vault, { action: "start", creatorId, planId: plan!.id });
      for (const sortOrder of ["asc", "desc"] as const) {
        const query = { sort: "published", sortOrder, limit: 1 } as const;
        let page = await vault.searchAssets(query);
        const names = [];
        for (let i = 0; i < dates.length; i++) {
          names.push(page.items[0]?.name);
          if (!page.nextCursor) break;
          page = await vault.searchAssets({ ...query, cursor: page.nextCursor });
        }
        expect(page.nextCursor).toBeNull();
        expect(names.slice(3).sort()).toEqual(["gelbooru_2", "gelbooru_4"]);
        const dated = names.slice(0, 3);
        if (sortOrder === "desc") dated.reverse();
        expect(dated[2]).toBe("gelbooru_3");
        expect(dated.slice(0, 2).sort()).toEqual(["gelbooru_1", "gelbooru_5"]);
      }
      dates[1] = "2025-01-01T00:00:00Z";
      await sync.handle(vault, { action: "preview", creatorId, full: true });
      expect((await vault.searchAssets({ sort: "published", limit: 1 })).items[0].name).toBe("gelbooru_2");
    });
  }, 15000);

  it("keeps the homepage as profile data and separates matched, direct and archive intents", async () => {
    await exercise({ async enumerate() { return []; }, async download() {} }, async vault => {
      await vault.creatorSettings({ subscription: { mode: "priority", order: ["gelbooru"], review: true } });
      const homepage = "https://x.com/ma_tsukasa";
      const add = { action: "addHomepage", homepage };
      const matched = await vault.changeCreator({ ...add, intent: "matched", provider: "gelbooru", tag: "artist_tag" });
      expect((await vault.creatorSyncBinding(matched, false)).sources).toMatchObject([{ provider: "gelbooru", tag: "artist_tag" }]);
      expect(await vault.creatorDetail(matched)).toMatchObject({ note: homepage, subscription: null });
      const direct = await vault.changeCreator({ ...add, intent: "direct" });
      expect((await vault.creatorSyncBinding(direct, false)).sources).toMatchObject([{ provider: "x", tag: homepage }]);
      expect((await vault.creatorDetail(direct)).subscription).toMatchObject({ order: ["x"], review: true });
      const archive = await vault.changeCreator({ ...add, intent: "archive" });
      expect((await vault.listCreators()).creators.find(c => c.id === archive)).toMatchObject({ subscribed: false, hours: null });
      expect((await vault.creatorSettings()).subscription.order).toEqual(["gelbooru"]);
    });
  });

  it("enriches homepage imports and repairs legacy placeholders without changing the subscription", async () => {
    await exercise({ async enumerate() { return []; }, async download() {} }, async vault => {
      const homepage = "https://x.com/ya2607520948";
      const add = { action: "addHomepage", homepage, intent: "direct" };
      const profile = { id: "413756", tag: "haidao_mao", aliases: ["Ya2607520948", "xinjinjumin9451525", "海盗猫", "海盗猫HDM"],
        urls: ["https://www.pixiv.net/users/60472252", "https://space.bilibili.com/439963852"] };
      const legacy = await vault.changeCreator(add);
      expect(await vault.completeHomepage(legacy, homepage, profile)).toBe(true);
      expect(await vault.completeHomepage(legacy, homepage, profile)).toBe(false);
      expect(await vault.creatorDetail(legacy)).toMatchObject({
        identities: [{ provider: "danbooru", tag: profile.id }], remoteUrls: [homepage, ...profile.urls],
        avatarAccounts: expect.arrayContaining([expect.objectContaining({ site: "pixiv", account: "60472252" })]),
      });
      const matched = await vault.changeCreator({ ...add, intent: "matched", provider: "gelbooru", tag: profile.tag }, profile);
      const creators = (await vault.listCreators()).creators;
      for (const id of [legacy, matched]) {
        expect(creators.find(c => c.id === id)).toMatchObject({
          name: "海盗猫", aliases: ["haidao_mao", "Ya2607520948", "xinjinjumin9451525", "海盗猫HDM", "@ya2607520948"],
        });
      }
      expect((await vault.creatorSyncBinding(legacy, false)).sources).toMatchObject([{ provider: "x", tag: homepage }]);
      expect((await vault.creatorSyncBinding(matched, false)).sources).toMatchObject([{ provider: "gelbooru", tag: profile.tag }]);
      const edited = await vault.changeCreator(add);
      await vault.changeCreator({ action: "update", id: edited, name: "自定义" });
      await vault.completeHomepage(edited, homepage, profile);
      expect((await vault.listCreators()).creators.find(c => c.id === edited)?.name).toBe("自定义");
    });
  });

  it("starts only newly imported subscriptions immediately and advances their schedules", async () => {
    const image = await sharp({ create: { width: 64, height: 48, channels: 3, background: "#7b8e39" } }).png().toBuffer();
    const downloads: string[] = [];
    await exercise({
      async enumerate({ provider, tag }) { return [{ provider, id: tag, md5: "", tags: [], rating: "g" }]; },
      async download(post, dir) {
        downloads.push(post.id);
        writeFileSync(join(dir, "original"), image);
      },
    }, async (vault, sync, id) => {
      await vault.creatorSettings({ subscription: { mode: "priority", order: ["pixiv"], review: false } });
      await vault.changeCreator({ action: "schedule", id, hours: 0 });
      const candidates = ["81", "82"].map(id => ({ provider: "pixiv" as const, id, name: id, alias: "" }));
      await vault.creatorDiscovery(false, candidates);
      const entries = candidates.map(c => ({ provider: c.provider, externalId: c.id }));
      expect(await sync.importCandidates(vault, entries)).toMatchObject({ queued: 2 });
      await vi.waitFor(async () => {
        expect((await vault.creatorTasks()).tasks.map(t => t.state)).toEqual(["completed", "completed"]);
      }, { timeout: 5000 });
      expect(downloads.sort()).toEqual(["81", "82"]);
      expect(await sync.importCandidates(vault, entries)).toMatchObject({ queued: 0 });
      expect(await vault.enqueueScheduledCreators(Date.now() + 1000)).toBe(0);
    });
  }, 10000);

  it("queues an import behind running and waiting tasks even on another provider", async () => {
    const scans: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await exercise({
      async enumerate({ tag }) {
        scans.push(tag);
        if (tag === "prints") await gate;
        return [];
      },
      async download() { throw new Error("unexpected download"); },
    }, async (vault, sync, id) => {
      await vault.creatorSettings({ subscription: { mode: "priority", order: ["gelbooru", "pixiv"], review: false } });
      const other = await vault.changeCreator({ action: "create", name: "Second" });
      await vault.changeCreator({ action: "setSource", id: other, provider: "gelbooru", tag: "second" });
      await vault.enqueueCreatorTasks({ kind: "sync", targets: [id, other] });
      const draining = sync.drain();
      try {
        await vi.waitFor(() => expect(scans).toContain("prints"));
        await vault.creatorDiscovery(false, [{ provider: "pixiv", id: "83", name: "Artist", alias: "" }]);
        const result = await sync.importCandidates(vault, [{ provider: "pixiv", externalId: "83" }]);
        expect(result.queued).toBe(1);
        expect(await vault.takeCreatorTask(false, new Set(["gelbooru"]))).toBeNull();
        expect(await vault.peekQueuedSyncCreators()).toEqual([other, ...result.touchedCreatorIds]);
      } finally {
        release();
        await draining;
      }
      expect(scans).toEqual(["prints", "second", "83"]);
    });
  }, 15000);

  it("keeps unselected accounts dormant across global changes, artist overrides and saved plans",async()=>{
    const scans:Provider[]=[];
    await exercise({
      async enumerate({provider}){
        scans.push(provider);
        return [{provider,id:"37",md5:"",tags:[],rating:"g"}];
      },
      async download(){throw new Error("unexpected download");},
    },async(vault,sync,id)=>{
      const policy=(site:Provider)=>({mode:"priority" as const,order:[site],review:false});
      const {plan}=await sync.handle(vault,{action:"preview",creatorId:id});
      await vault.creatorSettings({subscription:policy("danbooru")});
      await expect(sync.handle(vault,{action:"start",creatorId:id,planId:plan!.id})).rejects.toThrow("下载站已停用");
      await sync.handle(vault,{action:"discard",creatorId:id,planId:plan!.id});
      await vault.enqueueCreatorTasks({kind:"sync",targets:[id]});
      await sync.drain();
      expect((await vault.creatorTasks()).tasks[0].detail).toContain("已跳过");
      expect(scans).toEqual(["gelbooru"]);
      await vault.changeCreator({action:"subscription",id,policy:policy("pixiv")});
      await vault.creatorSettings({subscription:policy("gelbooru")});
      expect((await vault.creatorSyncBinding(id,false)).sources.map(s=>s.provider)).toEqual(["pixiv"]);
      await vault.changeCreator({action:"subscription",id,policy:null});
      expect((await vault.creatorSyncBinding(id,false)).sources.map(s=>s.provider)).toEqual(["gelbooru"]);
    });
  },20000);

  it("scans every account on the selected site, deduplicates and only falls back after all accounts fail",async()=>{
    const scans:string[]=[];
    let downloads=0;
    let mode="both";
    const image=await sharp({create:{width:64,height:48,channels:3,background:"#7b8e39"}}).png().toBuffer();
    await exercise({
      async enumerate({provider,tag}){
        scans.push(tag);
        if (provider!=="pixiv") return [];
        if (mode==="offline" || (mode==="partial" && tag==="123")) throw new Error("offline");
        return [{provider,id:"22",md5:"",tags:[],rating:"g"}];
      },
      async download(_,dir){downloads++;writeFileSync(join(dir,"original"),image);},
    },async(vault,sync,id)=>{
      await vault.changeCreator({action:"setSource",id,provider:"pixiv",tag:"456",append:true});
      expect((await vault.creatorSyncBinding(id,false)).sources.map(s=>s.tag)).toEqual(["prints"]);
      await vault.changeCreator({action:"subscription",id,policy:{mode:"priority",order:["pixiv","gelbooru"],review:false}});
      const scan=async()=>{
        scans.length=0;
        const {plan}=await sync.handle(vault,{action:"preview",creatorId:id});
        await sync.handle(vault,{action:"start",creatorId:id,planId:plan!.id});
        return plan;
      };
      expect(await scan()).toMatchObject({total:1,sources:["pixiv"]});
      expect(scans).toEqual(["123","456"]);
      const first=(await vault.creatorSyncBinding(id,false)).sources[0].after;
      mode="partial";
      await scan();
      expect(scans).toEqual(["123","456"]);
      expect((await vault.creatorSyncBinding(id,false)).sources[0].after).toBe(first);
      mode="offline";
      expect(await scan()).toMatchObject({fallback:true,sources:["gelbooru"]});
      expect(scans).toEqual(["123","456","prints"]);
      expect(downloads).toBe(1);
    });
  },20000);

  it("retains failed IDs without exposing transport diagnostics and clears them on retry",async()=>{
    let fail=true;
    const image=await sharp({create:{width:64,height:48,channels:3,background:"#7b8e39"}}).png().toBuffer();
    await exercise({
      async enumerate({provider}){return [{provider,id:"455",md5:"",rating:"g",tags:[]}];},
      async download(_,dir){
        if (fail) throw new Error("private diagnostic");
        writeFileSync(join(dir,"original"),image);
      },
    },async(vault,sync,id)=>{
      await vault.enqueueCreatorTasks({kind:"sync",targets:[id]});
      await sync.drain();
      const {progress}=await vault.creatorTasks();
      expect(progress).toMatchObject({failed:true,count:1,processed:0,failures:[{id:"455",reason:expect.any(String)}]});
      expect(JSON.stringify(progress)).not.toContain("private diagnostic");
      fail=false;
      await vault.changeCreatorTask(progress!.taskId!,"resume");
      await sync.drain();
      expect((await vault.creatorTasks()).progress).toBeUndefined();
      expect((await vault.listCreators()).creators[0].count).toBe(1);
    });
  },20000);

  it("reports scan, downloads and saved outcomes, pausing only the current batch",async()=>{
    const image=await sharp({create:{width:64,height:48,channels:3,background:"#7b8e39"}}).png().toBuffer();
    const scanning=Promise.withResolvers<void>();
    const proceed=Promise.withResolvers<void>();
    const downloading=Promise.withResolvers<void>();
    const visits:string[]=[];
    let first=true;
    await exercise({
      async enumerate({provider,tag},_signal,_settings,report){
        if (tag!=="prints") return [];
        report?.(3);
        scanning.resolve();
        await proceed.promise;
        return ["101","102","103"].map(id=>({id,provider,md5:"",rating:"g",tags:[]}));
      },
      async download(post,dir,signal){
        visits.push(post.id);
        if (post.id==="103" && first) {
          first=false;
          downloading.resolve();
          await new Promise<void>((_,reject)=>signal.addEventListener("abort",()=>reject(signal.reason),{once:true}));
        }
        writeFileSync(join(dir,"original"),image);
      },
    },async(vault,sync,id)=>{
      const other=await vault.changeCreator({action:"create",name:"Next"});
      await vault.changeCreator({action:"setSource",id:other,provider:"gelbooru",tag:"other"});
      await vault.creatorSettings({downloads:1});
      await vault.enqueueCreatorTasks({kind:"sync",targets:[id,"missing",other]});
      const drain=sync.drain();
      await scanning.promise;
      const snapshot=()=>sync.queue(vault,{action:"tasks"});
      const scan=await snapshot();
      expect(scan).toMatchObject({progress:{id,position:1,count:2,next:"Next",discovered:3,phase:"scan"}});
      if (!("progress" in scan) || !scan.progress) throw new Error("Missing scan progress");
      const taskId=scan.progress.taskId;
      proceed.resolve();
      await downloading.promise;
      expect(await snapshot()).toMatchObject({progress:{processed:2,total:3,added:1,downloading:["103"],
        items:[{id:"101",result:{uid:expect.any(String)}},{id:"102"}]}});
      await sync.queue(vault,{action:"pause",id:taskId,wholeBatch:true});
      await drain;
      expect(await snapshot()).toMatchObject({progress:{paused:true,processed:2,next:"Next"},tasks:[
        {state:"paused"},{state:"paused"},
      ]});
      await vault.changeCreatorTask(taskId!,"resume");
      await sync.drain();
      expect(visits).toEqual(["101","102","103","103"]);
      expect((await vault.creatorTasks()).progress).toBeUndefined();
      expect((await vault.creatorTasks()).tasks.map(t=>t.state)).toEqual(["completed","completed"]);
    });
  },20000);

  it.each([true,false])("auto-converts synced images with replacement set to %s",async replace=>{
    const image = await sharp({create:{width:320,height:240,channels:3,background:"#358ba6"}})
      .png({compressionLevel:0}).toBuffer();
    await exercise({
      async enumerate({provider}){return provider==="gelbooru" ? [{provider,id:"555",md5:"",tags:[],rating:"g"}] : [];},
      async download(_,dir){writeFileSync(join(dir,"original"),image);},
    },async(vault,sync,id)=>{
      const defaults = await vault.creatorSettings();
      expect(defaults.replaceAfterConvert).toBe(true);
      if (!replace) await vault.creatorSettings({replaceAfterConvert:false});
      await vault.creatorSettings({autoConvert:true,conversion:{...defaults.conversion,format:"webp",minBytes:0}});
      expect((await vault.creatorSettings()).replaceAfterConvert).toBe(replace);
      const {plan}=await sync.handle(vault,{action:"preview",creatorId:id,full:true});
      await sync.handle(vault,{action:"start",creatorId:id,planId:plan!.id});
      const asset=(await vault.creatorDetail(id)).banner!;
      const {tasks}=await vault.creatorTasks();
      expect(tasks.find(t=>t.kind==="sync")?.planId).toBe(plan!.id);
      expect(tasks.find(t=>t.kind==="convert")).toMatchObject({planId:plan!.id,creatorId:id});
      expect(asset.ext).toBe("png");
      await sync.drain();
      expect(await vault.getAssetDetail(asset.id)).toMatchObject({
        ext:replace ? "webp" : "png",sourceKeys:["gelbooru:555"],
      });
      expect((await vault.listCreators()).creators[0].count).toBe(replace ? 1 : 2);
    });
  },20000);

  it("batch subscribes only bound artists and preserves existing schedules on retry",async()=>{
    await exercise({
      async enumerate(){return [];},
      async download(){throw new Error("unexpected download");},
    },async(vault,_sync,id)=>{
      await vault.changeCreator({action:"schedule",id,hours:6});
      const artist=await vault.changeCreator({action:"create",name:"Artist"});
      const local=await vault.changeCreator({action:"create",name:"Local"});
      const topic=await vault.changeCreator({action:"create",name:"Landscape",topic:true});
      for (const target of [artist,topic])
        await vault.changeCreator({action:"setSource",id:target,provider:"gelbooru",tag:target});
      const batch={action:"subscribeCreators",ids:[id,artist,artist,local,topic,"missing"]};
      await vault.changeCreator(batch);
      const directory=await vault.listCreators();
      expect(directory.creators.find(c=>c.id===artist)).toMatchObject({subscribed:true,hours:-1});
      await vault.changeCreator({action:"schedule",id:artist,hours:0});
      await vault.changeCreator(batch);
      const {creators}=await vault.listCreators();
      expect(creators.find(c=>c.id===artist)).toMatchObject({subscribed:true,hours:null});
      expect(creators.find(c=>c.id===id)).toMatchObject({subscribed:true,hours:6});
      expect(creators.filter(c=>c.subscribed)).toHaveLength(2);
    });
  },20000);

  it("stops on a healthy empty result, falls back on failure, and keeps independent checkpoints",async()=>{
    const scans:Provider[]=[];
    let offline=false;
    await exercise({
      async enumerate({provider}) {
        scans.push(provider);
        if (offline && provider==="gelbooru") throw new Error("offline");
        return [];
      },
      async download(){ throw new Error("unexpected download"); },
    },async(vault,sync,id)=>{
      const now=Date.now()+1000;
      await sync.tick(now);
      expect(scans).toEqual(["gelbooru"]);
      const before=(await vault.creatorSyncBinding(id,false)).sources[0].after;
      expect(before).toBeTruthy();
      offline=true;
      await expect(sync.handle(vault,{action:"preview",creatorId:id})).rejects.toThrow("offline");
      expect(scans).toEqual(["gelbooru","gelbooru"]);
      await vault.changeCreator({action:"subscription",id,policy:{mode:"priority",order:["gelbooru","pixiv"],review:false}});
      for (let day=1;day<=3;day++) await sync.tick(now+day*86400000);
      expect(scans.slice(-2)).toEqual(["gelbooru","pixiv"]);
      const binding=await vault.creatorSyncBinding(id,false);
      expect(binding.sources[0].after).toBe(before);
      expect(binding.sources[1].after).toBeTruthy();
      const reviews=await vault.creatorReviews();
      expect(reviews.failures).toEqual([]);
      expect(reviews.diagnostics[0].items).toMatchObject([{id,provider:"gelbooru",failures:4}]);
      await expect(vault.changeCreator({action:"reviewSource",...reviews.diagnostics[0].items[0],disable:true})).rejects.toThrow("来源状态已变化");
      expect((await vault.creatorSyncBinding(id,false)).sources.map(s=>s.provider)).toEqual(["gelbooru","pixiv"]);
      offline=false;
      await sync.recheckSource(vault,{id,provider:"gelbooru",tag:"prints"});
      expect((await vault.creatorReviews()).diagnostics).toEqual([]);
      await vault.creatorSettings({subscription:{mode:"all",order:["gelbooru"],review:true}});
      expect((await vault.creatorSyncBinding(id,false)).policy.review).toBe(false);
      await vault.changeCreator({action:"subscription",id,policy:null});
      expect((await vault.creatorSyncBinding(id,false)).policy.review).toBe(true);
    });
  },20000);

  it("requires matching account responses and only disables the reviewed source",async()=>{
    let probes=0;
    await exercise({
      async enumerate(){throw new Error("HTTP 404");},
      async probeUser(){return ++probes===2?null:"账号已注销";},
      async download(){throw new Error("unexpected download");},
    },async(vault,sync,id)=>{
      await vault.changeCreator({action:"subscription",id,policy:{mode:"all",order:["pixiv","gelbooru"],review:false}});
      await expect(sync.handle(vault,{action:"preview",creatorId:id})).rejects.toThrow("404");
      expect((await vault.creatorReviews()).failures).toEqual([]);
      await sync.recheckSource(vault,{id,provider:"pixiv",tag:"123"});
      const reviews=await vault.creatorReviews();
      expect(reviews.failures).toMatchObject([{id,provider:"pixiv",reason:"账号已注销"}]);
      expect(reviews.diagnostics).toMatchObject([{site:"Gelbooru"}]);
      const decision={action:"reviewSource",...reviews.failures[0],disable:true};
      await expect(vault.changeCreator({...decision,checked:0})).rejects.toThrow("来源状态已变化");
      await vault.changeCreator(decision);
      expect((await vault.creatorReviews()).failures).toEqual([]);
      expect((await vault.creatorSyncBinding(id,false)).sources.map(s=>s.provider)).toEqual(["gelbooru"]);
    });
  },20000);

  it("reuses a pre-existing artist asset by hash across sites before making any download",async()=>{
    const image=await sharp({create:{width:96,height:64,channels:3,background:"#358ba6"}}).png().toBuffer();
    const md5=createHash("md5").update(image).digest("hex");
    let downloads=0;
    await exercise({
      async enumerate({provider}){return [{provider,id:"55",md5,tags:[],rating:"g"}];},
      async download(){ downloads++;throw new Error("duplicate"); },
    },async(vault,sync,id)=>{
      const path=join(vault.getCanonicalVaultRoot(),"tmp","source.png");
      writeFileSync(path,image);
      const {assetUid}=await vault.importFile({sourcePath:path,name:"Previously imported",ext:"png"});
      await vault.changeCreator({action:"assign",id,assetUids:[assetUid]});
      await vault.changeCreator({action:"subscription",id,policy:{mode:"all",order:["gelbooru","pixiv"],review:false}});
      await sync.tick();
      expect(downloads).toBe(0);
      expect(await vault.getAssetDetail(assetUid)).toMatchObject({sourceKeys:["gelbooru:55","pixiv:55"]});
      expect((await vault.listCreators()).creators[0].count).toBe(1);
    });
  },20000);

  it("groups scheduled retries, stops a failing source and keeps other sites running",async()=>{
    let offline=true;
    const scans:Provider[]=[];
    await exercise({
      async enumerate({provider}) {
        scans.push(provider);
        if (offline && provider==="gelbooru") throw new Error("ETIMEDOUT private-token");
        return [];
      },
      async download(){throw new Error("unexpected download");},
    },async(vault,sync,id)=>{
      await vault.changeCreator({action:"subscription",id,policy:{mode:"priority",order:["pixiv"],review:false}});
      const ids:string[]=[];
      for(let i=0;i<5;i++){
        const creator=await vault.changeCreator({action:"create",name:"Artist"+i});
        ids.push(creator);
        await vault.changeCreator({action:"setSource",id:creator,provider:"gelbooru",tag:"artist"+i,autoSubscribe:true});
      }
      await vault.enqueueCreatorTasks({kind:"sync",targets:[ids[0]]});
      const retry=await vault.takeCreatorTask();
      await vault.finishCreatorTask(retry!.id,"failed","old failure");
      await sync.tick(Date.now()+1000);
      const {tasks}=await vault.creatorTasks();
      const batch=tasks[0].batch!;
      expect(tasks).toHaveLength(6);
      expect(tasks.every(t=>t.batch===batch && t.scheduled && t.batchCount===6)).toBe(true);
      expect(scans.filter(s=>s==="gelbooru")).toHaveLength(3);
      const held=tasks.filter(t=>t.blockedProvider==="gelbooru");
      expect(held).toHaveLength(5);
      expect(held.every(t=>t.state==="paused" && t.retryAt===held[0].retryAt)).toBe(true);
      expect(tasks.find(t=>t.target===id)?.state).toBe("completed");
      expect(held[0].detail).toContain("超时");
      expect(JSON.stringify(tasks)).not.toContain("private-token");
      const first=held[0].retryAt!;
      expect(await vault.resumeDueSources(first-1)).toBe(first);
      await vault.resumeDueSources(first);
      await sync.drain();
      expect(scans.filter(s=>s==="gelbooru")).toHaveLength(4);
      const next=(await vault.creatorTasks()).tasks.find(t=>t.retryAt)!.retryAt!;
      expect(next-first).toBeGreaterThanOrEqual(30000);
      await sync.queue(vault,{action:"pause",batch,provider:"gelbooru"});
      await vault.resumeDueSources(next+1);
      expect((await vault.creatorTasks()).tasks.filter(t=>t.state==="paused")).toHaveLength(5);
      offline=false;
      await vault.changeSyncBatch(batch,"resume","gelbooru");
      await sync.drain();
      expect((await vault.creatorTasks()).tasks.every(t=>t.state==="completed")).toBe(true);
      expect(scans.filter(s=>s==="pixiv")).toHaveLength(1);
    });
  },20000);

  it("holds late chunks and ramps downloads from one after a real queue retry",async()=>{
    let offline=true, active=0;
    const parallel:number[]=[];
    const image=await sharp({create:{width:64,height:48,channels:3,background:"#7b8e39"}}).png().toBuffer();
    await exercise({
      async enumerate({provider,tag}) {
        if (offline) throw new Error("HTTP 502");
        return tag==="prints" ? Array.from({length:10},(_,i)=>({provider,id:String(i+1),rating:"g",tags:[],md5:""})) : [];
      },
      async download(_post,directory) {
        parallel.push(++active);
        // After five successful downloads a second slot must open, even on slow disks.
        if (parallel.length === 6) {
          await vi.waitFor(() => expect(parallel.length).toBeGreaterThan(6), { timeout: 3000 });
        } else {
          await new Promise(resolve=>setTimeout(resolve,15));
        }
        writeFileSync(join(directory,"original"),image);
        active--;
      },
    },async(vault,sync,id)=>{
      await vault.creatorSettings({downloads:4});
      const targets=[id];
      for(let i=0;i<3;i++) {
        const artist=await vault.changeCreator({action:"create",name:"Retry"+i});
        await vault.changeCreator({action:"setSource",id:artist,provider:"gelbooru",tag:"retry"+i});
        targets.push(artist);
      }
      const batch="a".repeat(32);
      await vault.enqueueCreatorTasks({kind:"sync",batch,targets:targets.slice(0,3)});
      await sync.drain();
      await vault.enqueueCreatorTasks({kind:"sync",batch,offset:3,targets:targets.slice(3)});
      const held=(await vault.creatorTasks()).tasks;
      expect(held).toHaveLength(4);
      expect(held.every(t=>t.retryAt && t.retryAt===held[0].retryAt)).toBe(true);
      offline=false;
      const now=Date.now;
      const offset=held[0].retryAt!-now();
      const clock=vi.spyOn(Date,"now").mockImplementation(()=>now()+offset);
      try {
        await sync.drain();
      } finally {
        clock.mockRestore();
      }
      expect(parallel.slice(0,4)).toEqual([1,1,1,1]);
      expect(Math.max(...parallel)).toBe(2);
      expect((await vault.creatorSettings()).downloads).toBe(4);
      expect((await vault.creatorTasks()).tasks.every(t=>t.state==="completed")).toBe(true);
    });
  },20000);

  it("aborts the running request and cancels queued peers without disabling subscriptions",async()=>{
    const started=Promise.withResolvers<void>();
    let scans=0;
    await exercise({
      async enumerate(_source,signal){
        scans++;
        started.resolve();
        await new Promise<void>((_,reject)=>signal.addEventListener("abort",()=>reject(signal.reason),{once:true}));
        return [];
      },
      async download(){throw new Error("unexpected download");},
    },async(vault,sync)=>{
      const id=await vault.changeCreator({action:"create",name:"Second"});
      await vault.changeCreator({action:"setSource",id,provider:"gelbooru",tag:"second",autoSubscribe:true});
      const draining=sync.tick(Date.now()+1000);
      await started.promise;
      const {tasks}=await vault.creatorTasks();
      await sync.queue(vault,{action:"cancel",batch:tasks[0].batch});
      await draining;
      expect(scans).toBe(1);
      expect((await vault.creatorTasks()).tasks.map(t=>t.state)).toEqual(["cancelled","cancelled"]);
      expect((await vault.listCreators()).creators.every(c=>c.subscribed)).toBe(true);
    });
  },20000);

  it("respects scheduling changes while a batch is queued",async()=>{
    await exercise({
      async enumerate(){throw new Error("disabled subscriptions must not scan");},
      async download(){throw new Error("unexpected download");},
    },async(vault,sync,id)=>{
      await vault.enqueueScheduledCreators(Date.now()+1000);
      await vault.creatorSettings({enabled:false});
      await sync.drain();
      expect((await vault.creatorTasks()).tasks[0].state).toBe("paused");
      await vault.creatorSettings({enabled:true});
      expect((await vault.creatorTasks()).tasks[0].state).toBe("queued");
      await vault.changeCreator({action:"schedule",id,hours:0});
      expect((await vault.creatorTasks()).tasks[0].state).toBe("cancelled");
    });
  },20000);

  it("cancels only the selected batch, retaining completed records past the 80-row boundary",async()=>{
    await exercise({
      async enumerate(){return [];},
      async download(){throw new Error("unexpected download");},
    },async(vault,sync,id)=>{
      const batch="a".repeat(32);
      for(let i=0;i<81;i++){
        await vault.enqueueCreatorTasks({kind:"sync",targets:[id],batch});
        const task=await vault.takeCreatorTask();
        await vault.finishCreatorTask(task!.id,"completed","done");
      }
      await vault.enqueueCreatorTasks({kind:"sync",targets:[id],batch});
      const other=await vault.changeCreator({action:"create",name:"Other"});
      await vault.changeCreator({action:"setSource",id:other,provider:"gelbooru",tag:"other"});
      await vault.enqueueCreatorTasks({kind:"sync",targets:[other]});
      await sync.queue(vault,{action:"cancel",batch});
      const {tasks}=await vault.creatorTasks();
      expect(tasks.filter(t=>t.state==="completed")).toHaveLength(81);
      expect(tasks.filter(t=>t.state==="cancelled")).toHaveLength(1);
      expect(tasks.find(t=>t.target===other)?.state).toBe("queued");
    });
  },20000);

  it("drains due creators in one round without rescheduling manual or unsubscribed artists",async()=>{
    const scans:string[]=[];
    await exercise({
      async enumerate(source) { scans.push(source.tag);return []; },
      async download(){ throw new Error("unexpected download"); },
    },async(vault,sync)=>{
      for (const tag of ["second","manual","paused"]) {
        const id=await vault.changeCreator({action:"create",name:tag});
        await vault.changeCreator({action:"setSource",id,provider:"gelbooru",tag,autoSubscribe:true});
        if (tag==="manual") await vault.changeCreator({action:"schedule",id,hours:0});
        if (tag==="paused") await vault.changeCreator({action:"update",id,subscribed:false});
      }
      const now=Date.now()+100;
      await sync.tick(now);
      expect(scans.sort()).toEqual(["prints","second"]);
      await sync.tick(now);
      expect(scans).toHaveLength(2);
    });
  },20000);

  it("defers selected subscriptions, upgrades a cross-site copy in place and never re-downloads it", async()=>{
    const art=Buffer.from('<svg width="768" height="512"><rect width="768" height="512" fill="#214375"/><circle cx="296" cy="256" r="199" fill="#ebece0"/><path d="M0 512L420 54L768 512" fill="#dc5141"/></svg>');
    const original=await sharp(art).png().toBuffer();
    const compressed=await sharp(art).resize(384).jpeg({quality:92}).toBuffer();
    const downloads:string[]=[];
    await exercise({
      async enumerate({provider}){
        return (provider==="gelbooru"?["10","11"]:["20"]).map(id=>({provider,id,md5:"",rating:"g",tags:["print"]}));
      },
      async download(post,dir){
        downloads.push(post.id);
        writeFileSync(join(dir,"original"),post.provider==="pixiv"?original:compressed);
      },
    },async(vault,sync,id)=>{
      const first={mode:"priority",order:["gelbooru","pixiv"],review:true};
      await vault.changeCreator({action:"subscription",id,policy:first});
      await sync.tick();
      const [review]=(await vault.creatorReviews()).works;
      expect(review.posts).toHaveLength(2);
      expect(downloads).toEqual([]);
      const decision={action:"reviewWorks",id,planId:review.planId,accepted:["gelbooru:10"]};
      await vault.changeCreator(decision);
      expect((await vault.creatorTasks()).tasks.find(t=>t.planId===review.planId)?.batch).toBeTruthy();
      await expect(vault.changeCreator(decision)).rejects.toThrow("审核记录");
      await sync.drain();
      const asset=(await vault.creatorDetail(id)).banner!;
      expect(asset.ext).toBe("jpg");
      await vault.mutateAssets({op:"update",assetUid:asset.id,star:5,annotation:"reference"});
      await vault.changeCreator({action:"profileImage",id,slot:"banner",assetUid:asset.id,position:57});
      await vault.changeCreator({action:"subscription",id,policy:{...first,mode:"all",review:false}});
      const scan=async()=>{
        const {plan}=await sync.handle(vault,{action:"preview",creatorId:id,full:true});
        return (await sync.handle(vault,{action:"start",creatorId:id,planId:plan!.id})).completed!;
      };
      expect(await scan()).toMatchObject({upgraded:1,imported:0});
      expect(await vault.creatorDetail(id)).toMatchObject({banner:{id:asset.id,ext:"png"},bannerPosition:57,unread:1});
      expect(await vault.getAssetDetail(asset.id)).toMatchObject({
        star:5,annotation:"reference",sourceKeys:["gelbooru:10","pixiv:20"],width:768,height:512,
      });
      expect((await vault.listCreators()).creators[0].count).toBe(1);
      expect(await scan()).toMatchObject({total:0});
      expect(downloads).toEqual(["10","20"]);
    });
  },20000);

  it("commits succeeded items past a failed item in a batch and retries only the failed download", async()=>{
    let failed = false;
    const downloads:string[] = [];
    await exercise({
      async enumerate({provider}) {
        return provider === "pixiv" ? ["1","2","3"].map(id=>({provider,id,md5:"",rating:"g",tags:[]})) : [];
      },
      async download(post,directory) {
        downloads.push(post.id);
        if (post.id === "2" && !failed) { failed = true; throw new Error("temporary failure"); }
        const itemImage = await sharp({create:{width:96,height:64,channels:3,background:post.id === "1" ? "#358ba6" : post.id === "2" ? "#a6358b" : "#8ba635"}}).png().toBuffer();
        writeFileSync(join(directory,"original"),itemImage);
      },
    },async(vault,sync,id)=>{
      await vault.changeCreator({action:"subscription",id,policy:{mode:"all",order:["gelbooru","pixiv"],review:false}});
      await vault.creatorSettings({downloads:3});
      const {plan} = await sync.handle(vault,{action:"preview",creatorId:id,full:true});
      await expect(sync.handle(vault,{action:"start",creatorId:id,planId:plan!.id})).rejects.toThrow("temporary failure");
      expect([...downloads].sort()).toEqual(["1","2","3"]);
      // Both item 1 and item 3 succeeded and must be committed without advancing cursor past item 2.
      expect((await vault.listCreators()).creators[0].count).toBe(2);
      expect(await vault.getCreatorSync(id)).toMatchObject({next:1});
      const {completed} = await sync.handle(vault,{action:"start",creatorId:id,planId:plan!.id});
      expect(completed).toMatchObject({total:3,next:3});
      expect((await vault.listCreators()).creators[0].count).toBe(3);
      // Item 3 must NOT be downloaded a second time on retry.
      expect(downloads.filter(item => item === "1")).toHaveLength(1);
      expect(downloads.filter(item => item === "2")).toHaveLength(2);
      expect(downloads.filter(item => item === "3")).toHaveLength(1);
    });
  },20000);

  it("skips soft-deleted and hard-deleted auto-synced media on auto sync, but recovers them on manual full sync", async () => {
    const downloads: string[] = [];
    let remoteIds = ["1", "2", "3"];
    await exercise({
      async enumerate({ provider }) {
        return provider === "gelbooru"
          ? remoteIds.map((id) => ({ provider, id, md5: "", rating: "g", tags: [] }))
          : [];
      },
      async download(post, dir) {
        downloads.push(post.id);
        const color = post.id === "1" ? "#336699" : post.id === "2" ? "#993366" : post.id === "3" ? "#669933" : "#ccaa33";
        const buf = await sharp({ create: { width: 80, height: 60, channels: 3, background: color } }).png().toBuffer();
        writeFileSync(join(dir, "original"), buf);
      },
    }, async (vault, sync, id) => {
      const runSync = async (full: boolean) => {
        const { plan } = await sync.handle(vault, { action: "preview", creatorId: id, full });
        return (await sync.handle(vault, { action: "start", creatorId: id, planId: plan!.id })).completed!;
      };
      await runSync(false);
      expect([...downloads].sort()).toEqual(["1", "2", "3"]);
      expect((await vault.listCreators()).creators[0].count).toBe(3);

      const assets = (await vault.searchAssets({ limit: 20 })).items;
      const item2 = assets.find((a) => a.name === "gelbooru_2")!;
      const item3 = assets.find((a) => a.name === "gelbooru_3")!;
      await vault.mutateAssets({ op: "softDelete", assetUids: [item2.uid] });
      await vault.mutateAssets({ op: "hardDelete", assetUids: [item3.uid], onlyDeleted: false });
      expect((await vault.listCreators()).creators[0].count).toBe(1);

      // Incremental/auto sync sees deleted items plus new item 4: must ONLY download 4.
      downloads.length = 0;
      remoteIds = ["1", "2", "3", "4"];
      await runSync(false);
      expect(downloads).toEqual(["4"]);
      expect((await vault.listCreators()).creators[0].count).toBe(2);

      // Manual full sync must recover missing items 2 and 3 without re-downloading 1 or 4.
      downloads.length = 0;
      await runSync(true);
      expect(downloads.sort()).toEqual(["2", "3"]);
      expect((await vault.listCreators()).creators[0].count).toBe(4);

      // Deleting recovered item 3 again must STILL be skipped on subsequent incremental sync.
      const recovered = (await vault.searchAssets({ limit: 20 })).items.find((a) => a.name === "gelbooru_3")!;
      await vault.mutateAssets({ op: "hardDelete", assetUids: [recovered.uid], onlyDeleted: false });
      downloads.length = 0;
      await runSync(false);
      expect(downloads).toEqual([]);
      expect((await vault.listCreators()).creators[0].count).toBe(3);
    });
  }, 20000);

  it("propagates includeVideos toggle to enumerator and accepts built-in gallery hosts only", async () => {
    const seenVideoFlags: boolean[] = [];
    await exercise({
      async enumerate(source, _signal, settings) {
        if (source.provider === "misskey") seenVideoFlags.push(Boolean(settings?.includeVideos));
        return [];
      },
      async download() { throw new Error("unexpected download"); },
    }, async (vault, sync, id) => {
      await expect(vault.changeCreator({ action: "setSource", id, provider: "gallery", tag: "https://www.instagram.com/artist/" }))
        .resolves.toBe(id);
      await expect(vault.changeCreator({ action: "setSource", id, provider: "gallery", tag: "https://www.instagram.com.example.org/artist/" }))
        .rejects.toThrow("RAVEN_GALLERY_HOSTS");
      await vault.changeCreator({ action: "setSource", id, provider: "misskey", tag: "https://misskey.io/@artist" });
      await vault.changeCreator({ action: "subscription", id, policy: { mode: "priority", order: ["misskey"], review: false } });
      const { plan } = await sync.handle(vault, { action: "preview", creatorId: id });
      await sync.handle(vault, { action: "start", creatorId: id, planId: plan!.id });
      await vault.creatorSettings({ includeVideos: true });
      const second = await sync.handle(vault, { action: "preview", creatorId: id });
      await sync.handle(vault, { action: "start", creatorId: id, planId: second.plan!.id });
      expect(seenVideoFlags).toEqual([false, true]);
    });
  }, 20000);
});
