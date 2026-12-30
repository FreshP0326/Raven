import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { postKey, resolvePostUrl } from "../../creator-keys.js";
import { CreatorInputError, validateGalleryUrl } from "./creators.js";
import { checkpointSync, readSyncBinding, savedSync, type SyncPlan } from "./creator-sync.js";
import { syncPolicy } from "./sync-settings.js";
import { accountChoices, type Finding } from "./creator-maintenance.js";
import { sourceDiagnostics } from "./source-health.js";
import type { Subscription } from "../../subscription.js";

type Db = Database.Database;
export function reviewInbox(db: Db) {
  const plans = db.prepare("SELECT plan FROM creator_sync_jobs WHERE json_extract(plan,'$.review')=1").pluck().all() as string[];
  const works = plans.map(raw => {
    const plan = JSON.parse(raw) as SyncPlan;
    return {id:plan.creatorId, planId:plan.id, posts:plan.posts.map(post=>{
      let url = "";
      try {
        url = resolvePostUrl(post, {
          validateGalleryUrl,
          createInputError: (message) => new CreatorInputError(message),
        });
      } catch { /* A custom host may have been disabled since the preview. */ }
      return {key:postKey(post),tags:post.tags.slice(0,5),url};
    })};
  });
  const rows = db.prepare("SELECT creator_id id,findings FROM creator_maintenance WHERE findings<>'[]'").all() as {id:string;findings:string}[];
  const global=syncPolicy(db).subscription;
  const preference=db.prepare("SELECT policy FROM creator_subscription WHERE creator_id=?").pluck();
  function policyFor(id:string):Subscription {
    const value=preference.get(id);
    return typeof value==="string" ? JSON.parse(value) : global;
  }
  const changes = rows.flatMap(row => (JSON.parse(row.findings) as Finding[])
    .filter(f=>f.kind==="urls").map(({kind,message,value})=>({id:row.id,kind,message,policy:policyFor(row.id),
      accounts:kind==="urls" && Array.isArray(value) ? accountChoices(db,row.id,value) : []})));
  return {works,changes,...sourceDiagnostics(db)};
}

export function decideReview(db:Db, input: Record<string,unknown>) {
  const {id,planId,accepted} = input;
  if (typeof id!=="string") throw new CreatorInputError("请选择画师");
  if (input.action==="reviewSource") {
    const {provider,tag} = input;
    if (typeof provider!=="string" || typeof tag!=="string" || typeof input.checked!=="number")
      throw new CreatorInputError("来源状态已变化");
    if (input.disable===true) {
      const {sources} = readSyncBinding(db,id,false,true);
      if (!sources.some(s=>s.provider===provider && s.tag===tag)) throw new CreatorInputError("来源已变更");
      if (savedSync(db,id)) throw new CreatorInputError("请先完成或放弃当前同步计划");
    }
    if (!db.prepare(`UPDATE creator_source_health SET state=? WHERE creator_id=? AND provider=? AND tag=?
        AND state='confirmed' AND checked=?`).run(input.disable===true?"disabled":"ignored",id,provider,tag,input.checked).changes)
      throw new CreatorInputError("来源状态已变化");
    return id;
  }
  const plan = savedSync(db,id);
  if (!plan?.review || plan.id!==planId || plan.next!==0 || !Array.isArray(accepted))
    throw new CreatorInputError("审核记录已变化，请刷新");
  const keys = new Set(plan.posts.map(postKey));
  if (!accepted.every(k=>typeof k==="string" && keys.has(k))) throw new CreatorInputError("所选作品无效");
  const selected = new Set(accepted);
  const originalCount = plan.posts.length;
  const skip = db.prepare("INSERT OR IGNORE INTO creator_review_skip VALUES (?,?)");
  plan.posts = plan.posts.filter(post=>{
    if (selected.has(postKey(post))) return true;
    for (const key of [postKey(post),...(post.aliases ?? [])]) skip.run(id,key);
    return false;
  });
  plan.review = false;
  plan.skipped = originalCount - plan.posts.length;
  const batch = typeof input.batch === "string" && /^[a-f0-9]{32}$/.test(input.batch) ? input.batch : randomUUID().replaceAll("-", "");
  if (!plan.posts.length) checkpointSync(db,plan,true,batch);
  else {
    const options = JSON.stringify({planId:plan.id,batch,scope:"review"});
    const result = db.prepare(`INSERT INTO creator_tasks(kind,target,title,options,updated)
      SELECT 'sync',id,name,?,? FROM creators WHERE id=?`).run(options,Date.now(),id);
    plan.taskId = Number(result.lastInsertRowid);
    db.prepare("UPDATE creator_sync_jobs SET plan=? WHERE creator_id=?").run(JSON.stringify(plan),id);
  }
  return id;
}

export function decideReviewBatch(db: Db, input: Record<string, unknown>): string[] {
  const { items, batch } = input;
  if (!Array.isArray(items) || !items.length || items.length > 500) {
    throw new CreatorInputError("请选择 1 至 500 组待审核作品");
  }
  const batchId = typeof batch === "string" && /^[a-f0-9]{32}$/.test(batch) ? batch : randomUUID().replaceAll("-", "");
  const ids: string[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new CreatorInputError("审核项无效");
    }
    const rec = item as Record<string, unknown>;
    ids.push(decideReview(db, { action: "reviewWorks", id: rec.id, planId: rec.planId, accepted: rec.accepted, batch: batchId }));
  }
  return ids;
}
