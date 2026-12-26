import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { savedSync } from "./creator-sync.js";
import { syncPolicy } from "./sync-settings.js";
import type { Provider } from "../../subscription.js";
import { CreatorInputError, isRecord } from "./creators.js";

type Db = Database.Database;
export type TaskKind = "sync" | "convert";
export type TaskState = "queued" | "running" | "paused" | "failed" | "completed" | "cancelled";
export type CreatorTask = {
  id:number; kind:TaskKind; title:string; target:string; state:TaskState; updated:number; detail:string;
  planId?:string|null; creatorId?:string|null; scheduled?:number|null; blockedProvider?:Provider|null; added?:number|null;
  retryAt?:number|null; retryAfter?:number|null; retryLimit?:number|null;
  recovery?:{provider:Provider;limit:number;current:number};
  scope?:"all"|"review"|null; batch?:string|null; batchCount?:number|null; position?:number|null; heldBy?:number|null;
};
export type Conversion = { format:"webp"|"avif"; quality:number; effort:number; minBytes:number; minSaving:number; replace:boolean };

export function conversionOptions(value:unknown):Conversion {
  if (!isRecord(value) || (value.format!=="webp" && value.format!=="avif")) throw new CreatorInputError("请选择 WebP 或 AVIF");
  function integer(n:unknown, min:number, max:number) {
    if (typeof n!=="number" || !Number.isInteger(n) || n<min || n>max) throw new CreatorInputError("转换参数超出范围");
    return n;
  }
  return {format:value.format, quality:integer(value.quality,1,100), effort:integer(value.effort,0,6),
    minBytes:integer(value.minBytes,0,1024**3), minSaving:integer(value.minSaving,0,100), replace:value.replace===true };
}

export function conversionDefaults(db:Db):Conversion {
  const saved=db.prepare("SELECT value FROM meta WHERE key='creator_conversion_defaults'").pluck().get();
  return typeof saved==="string"?conversionOptions(JSON.parse(saved)):
    {format:"avif",quality:60,effort:3,minBytes:1048576,minSaving:25,replace:false};
}

export function enqueue(db:Db, input:Record<string,unknown>, initialSync = false) {
  const {kind,targets} = input;
  // Other providers can run concurrently, but a new import waits for the existing queue.
  const afterTaskId = initialSync
    ? db.prepare("SELECT max(id) FROM creator_tasks WHERE state IN ('queued','running')").pluck().get() ?? undefined
    : undefined;
  if ((kind!=="sync" && kind!=="convert") || !Array.isArray(targets) || !targets.length || targets.length>500 ||
    !targets.every(id=>typeof id==="string" && id.length<=128)) throw new CreatorInputError("请选择 1 至 500 项");
  const options = kind==="convert" ? conversionOptions(input.options) : {full:input.full===true, scope:input.scope==="all" ? "all" : undefined};
  const find = db.prepare(kind==="sync" ? `SELECT name FROM creators c WHERE c.id=? AND
    EXISTS(SELECT 1 FROM creator_sources WHERE creator_id=c.id)
    AND NOT EXISTS(SELECT 1 FROM creator_sync_jobs WHERE creator_id=c.id)` :
    `SELECT a.name,b.content_hash FROM assets a JOIN blobs b ON a.blob_id=b.id WHERE a.uid=? AND a.is_deleted=0 AND a.media_type='image'`);
  const insert = db.prepare("INSERT OR IGNORE INTO creator_tasks(kind,target,title,options,updated) VALUES (?,?,?,?,?)");
  const batch = kind==="sync" ? (typeof input.batch==="string" && /^[a-f0-9-]{32,36}$/.test(input.batch)
    ? input.batch : randomUUID()) : undefined;
  const offset = batch && Number.isSafeInteger(input.offset) && Number(input.offset)>0 ? Number(input.offset) : 0;
  const batchCount = batch && Number.isSafeInteger(input.total) && Number(input.total)>0
    ? Number(input.total) : undefined;
  // The client sends large batches in chunks. Later chunks inherit an existing source hold.
  const holds = new Map<Provider,{detail:string;options:string}>();
  if (batch) {
    const blocked = db.prepare(`SELECT json_extract(options,'$.blockedProvider') provider,detail,
      json_object('blockedProvider',json_extract(options,'$.blockedProvider'),'retryAt',json_extract(options,'$.retryAt'),
        'retryRound',json_extract(options,'$.retryRound'),'retryAfter',json_extract(options,'$.retryAfter'),
        'retryLimit',json_extract(options,'$.retryLimit')) options
      FROM creator_tasks WHERE kind='sync' AND state='paused' AND json_extract(options,'$.batch')=?
        AND json_extract(options,'$.blockedProvider') IS NOT NULL GROUP BY provider`).all(batch) as
        {provider:Provider;detail:string;options:string}[];
    for (const hold of blocked) holds.set(hold.provider,hold);
  }
  const inherit = db.prepare("UPDATE creator_tasks SET state='paused',detail=?,options=json_patch(options,?) WHERE id=?");
  let added = 0;
  for (const id of new Set(targets)) {
    const row = find.get(id) as {name:string; content_hash?:string} | undefined;
    if (!row) continue;
    const provider = kind === "sync" ? effectiveSyncProvider(db, id) : null;
    const inserted = insert.run(kind,id,row.name,JSON.stringify({
      ...options,
      ...(provider ? { provider } : {}),
      scheduled:initialSync || undefined,afterTaskId,hash:row.content_hash,batch,
      batchCount, position:batch ? offset+added+1 : undefined,
    }),Date.now());
    added += inserted.changes;
    if (inserted.changes && holds.size) {
      const hold = provider && holds.get(provider);
      if (hold) inherit.run(hold.detail,hold.options,inserted.lastInsertRowid);
    }
  }
  return {added, skipped:targets.length-added};
}

export type LiveSync = {
  creatorId:string; phase:"scan"|"index"|"download"|"save"; discovered:number;
  provider?:Provider; downloading:string[]; paused?:boolean; failures:{id:string;reason:string}[];
  /** Shared progress for a scheduled round containing several creators. */
  batch?: string;
  position?: number;
  count?: number;
};

export type SyncBarProgress = {
  id: string;
  name: string;
  taskId?: number;
  batch?: string | null;
  position: number;
  count: number;
  next?: string;
  running: boolean;
  paused: boolean;
  failed: boolean;
  phase: LiveSync["phase"];
  discovered: number;
  provider?: Provider;
  downloading: string[];
  total?: number;
  processed: number;
  added: number;
  upgraded: number;
  failedCount: number;
  lastFailure?: string;
};

export type ConversionBarProgress = {
  running: number;
  queued: number;
  done: number;
  total: number;
  hasTotal: boolean;
  failed: number;
  currentTitle?: string;
};

export type CreatorActivity = {
  updated: number;
  pending: number;
  completed: number;
  failed: number;
  reviews: number;
  active: boolean;
  queuedSync: number;
  failedTotal: number;
  sync?: SyncBarProgress;
  conversion?: ConversionBarProgress;
};

type ActivitySyncRow = {
  id: number;
  title: string;
  target: string;
  state: TaskState;
  batch: string | null;
  position: number | null;
  heldBy: number | null;
};

type BatchSyncRow = {
  id: number;
  title: string;
  state: TaskState;
  position: number | null;
  heldBy: number | null;
  batchCount: number | null;
};

export function taskActivity(db: Db, since: number, live?: LiveSync): CreatorActivity {
  const updated = Number(db.prepare("SELECT max(updated) FROM creator_tasks").pluck().get() ?? 0);
  const pending = Number(
    db.prepare("SELECT count(*) FROM creator_tasks WHERE state IN ('queued','running')").pluck().get(),
  );
  const counts = db
    .prepare(
      `SELECT count(*) FILTER(WHERE state='completed') completed,
      count(*) FILTER(WHERE state='failed') failed FROM creator_tasks WHERE updated>?`,
    )
    .get(since) as { completed: number; failed: number };
  const reviews = Number(db.prepare(`SELECT
    (SELECT count(*) FROM creator_sync_jobs WHERE json_extract(plan,'$.review')=1) +
    (SELECT count(*) FROM creator_source_health WHERE state='confirmed') +
    (SELECT count(*) FROM creator_maintenance m,json_each(m.findings) f WHERE json_extract(f.value,'$.kind')='urls')`).pluck().get());
  const queuedSync = Number(
    db.prepare("SELECT count(*) FROM creator_tasks WHERE kind='sync' AND state='queued'").pluck().get(),
  );
  const failedTotal = Number(
    db.prepare("SELECT count(*) FROM creator_tasks WHERE state='failed'").pluck().get(),
  );

  let task: ActivitySyncRow | undefined;
  if (live) {
    task = db.prepare(`SELECT id, title, target, state,
      json_extract(options,'$.batch') batch, json_extract(options,'$.position') position, json_extract(options,'$.heldBy') heldBy
      FROM creator_tasks WHERE kind='sync' AND state='running' AND target=? ORDER BY id LIMIT 1`).get(live.creatorId) as ActivitySyncRow | undefined;
  } else {
    task = (db.prepare(`SELECT id, title, target, state,
      json_extract(options,'$.batch') batch, json_extract(options,'$.position') position, json_extract(options,'$.heldBy') heldBy
      FROM creator_tasks WHERE kind='sync' AND state='running' ORDER BY updated DESC, id DESC LIMIT 1`).get()
      ?? db.prepare(`SELECT id, title, target, state,
      json_extract(options,'$.batch') batch, json_extract(options,'$.position') position, json_extract(options,'$.heldBy') heldBy
      FROM creator_tasks WHERE kind='sync' AND state='paused' AND json_extract(options,'$.heldBy') IS NULL AND json_extract(options,'$.blockedProvider') IS NULL
      ORDER BY updated DESC, id DESC LIMIT 1`).get()
      ?? db.prepare(`SELECT t.id, t.title, t.target, t.state,
      json_extract(t.options,'$.batch') batch, json_extract(t.options,'$.position') position, json_extract(t.options,'$.heldBy') heldBy
      FROM creator_tasks t JOIN creator_sync_jobs j ON j.creator_id=t.target
      WHERE t.kind='sync' AND t.state='failed' AND json_array_length(j.plan,'$.failures') > 0
      ORDER BY t.updated DESC, t.id DESC LIMIT 1`).get()) as ActivitySyncRow | undefined;
  }

  let sync: SyncBarProgress | undefined;
  const id = live?.creatorId ?? task?.target;
  if (id) {
    const plan = savedSync(db, id);
    let count = live?.count ?? 1;
    let position = Number(task?.position ?? live?.position ?? 1);
    let next: string | undefined;
    if (task?.batch) {
      const group = db.prepare(`SELECT id, title, state,
        json_extract(options,'$.position') position, json_extract(options,'$.heldBy') heldBy,
        json_extract(options,'$.batchCount') batchCount
        FROM creator_tasks WHERE kind='sync' AND json_extract(options,'$.batch')=?`).all(task.batch) as BatchSyncRow[];
      count = Math.max(count, ...group.map(r => Number(r.batchCount ?? r.position ?? 1)));
      next = group.filter(r => r.state === "queued" || r.heldBy === task.id).sort((a, b) => a.id - b.id)[0]?.title;
      position = Number(task?.position ?? live?.position ?? 1);
    } else if (task) {
      // Older queued tasks predate batch metadata. Treat the active sync queue as one batch
      // so a restart does not hide the multi-creator progress indicator.
      const legacyGroup = db.prepare(`SELECT id, title, state
        FROM creator_tasks WHERE kind='sync' AND state IN ('running','queued') ORDER BY id`).all() as
        Array<{ id: number; title: string; state: TaskState }>;
      const currentIndex = legacyGroup.findIndex(row => row.id === task.id);
      if (currentIndex >= 0) {
        position = currentIndex + 1;
        count = Math.max(count, legacyGroup.length);
        next = legacyGroup.find(row => row.state === "queued")?.title;
      }
    }
    const name = task?.title ?? String(db.prepare("SELECT name FROM creators WHERE id=?").pluck().get(id) ?? id);
    const failures = live?.failures ?? plan?.failures ?? [];
    const paused = task?.state === "paused" || !!live?.paused;
    const failed = !live && task?.state === "failed";
    const running = (!!live && !live.paused) || (!paused && !failed && task?.state === "running");
    const current = plan?.posts[plan.next];
    const provider = current?.provider ?? live?.provider ?? plan?.sources[0];
    sync = {
      id,
      name,
      taskId: task?.id,
      batch: task?.batch ?? live?.batch,
      position,
      count,
      next,
      running,
      paused,
      failed,
      phase: live?.phase ?? "scan",
      discovered: live?.discovered ?? 0,
      provider,
      downloading: live ? [...live.downloading] : [],
      total: plan?.posts.length,
      processed: plan?.next ?? 0,
      added: plan?.imported ?? 0,
      upgraded: plan?.upgraded ?? 0,
      failedCount: failures.length,
      lastFailure: failures.at(-1)?.reason,
    };
  }

  const convActive = db.prepare(`SELECT
    count(*) FILTER (WHERE state='running') running,
    count(*) FILTER (WHERE state='queued') queued,
    count(*) FILTER (WHERE state IN ('running','queued') AND json_extract(options,'$.planId') IS NULL) standalone
    FROM creator_tasks WHERE kind='convert' AND state IN ('running','queued')`).get() as {
      running: number; queued: number; standalone: number;
    };
  let conversion: ConversionBarProgress | undefined;
  if (convActive.running + convActive.queued > 0) {
    let done = 0;
    let convFailed = 0;
    let total = convActive.running + convActive.queued;
    const hasTotal = convActive.standalone === 0;
    if (hasTotal) {
      const planStats = db.prepare(`SELECT
        count(*) FILTER (WHERE state IN ('completed','cancelled')) AS done,
        count(*) FILTER (WHERE state='failed') AS failed
        FROM creator_tasks
        WHERE kind='convert'
          AND json_extract(options,'$.planId') IN (
            SELECT DISTINCT json_extract(options,'$.planId')
            FROM creator_tasks
            WHERE kind='convert' AND state IN ('running','queued') AND json_extract(options,'$.planId') IS NOT NULL
          )`).get() as { done: number; failed: number };
      done = planStats.done;
      convFailed = planStats.failed;
      total = done + convActive.running + convActive.queued;
    }
    const currentTitle = db.prepare(
      "SELECT title FROM creator_tasks WHERE kind='convert' AND state='running' ORDER BY updated DESC, id DESC LIMIT 1",
    ).pluck().get() as string | undefined;
    conversion = {
      running: convActive.running,
      queued: convActive.queued,
      done,
      total,
      hasTotal,
      failed: convFailed,
      currentTitle,
    };
  }

  return {
    ...counts,
    updated,
    pending,
    reviews,
    active: Boolean(live),
    queuedSync,
    failedTotal,
    sync,
    conversion,
  };
}

export function taskList(db:Db, live?:LiveSync) {
  const tasks = db.prepare(`WITH latest AS (
      SELECT max(id) AS id FROM creator_tasks WHERE kind='sync' AND state IN ('completed','cancelled')
      GROUP BY coalesce(json_extract(options,'$.batch'),id) ORDER BY max(updated) DESC,id DESC LIMIT 80
    ), recent AS (
      SELECT id FROM latest
      UNION SELECT id FROM creator_tasks WHERE kind='sync' AND json_extract(options,'$.batch') IN (
        SELECT json_extract(options,'$.batch') FROM creator_tasks WHERE kind='sync'
        AND (id IN latest OR state NOT IN ('completed','cancelled')))
    ), parents AS (
      SELECT json_extract(options,'$.planId') plan FROM creator_tasks WHERE kind='convert' AND state NOT IN ('completed','cancelled')
      UNION SELECT json_extract(options,'$.planId') FROM creator_tasks WHERE id IN recent OR (kind='sync' AND state NOT IN ('completed','cancelled'))
    )
    SELECT id,kind,title,target,state,updated,detail,json_extract(options,'$.planId') planId,
    CASE WHEN kind='convert' THEN coalesce(json_extract(options,'$.creatorId'),
      (SELECT ac.creator_id FROM assets a JOIN asset_creators ac ON ac.asset_id=a.rowid_pk WHERE a.uid=t.target GROUP BY a.rowid_pk HAVING count(*)=1)) END creatorId,
    json_extract(options,'$.batch') batch,json_extract(options,'$.position') position,json_extract(options,'$.heldBy') heldBy,
    json_extract(options,'$.batchCount') batchCount,json_extract(options,'$.scheduled') scheduled,
    json_extract(options,'$.retryAt') retryAt,json_extract(options,'$.retryAfter') retryAfter,
    json_extract(options,'$.retryLimit') retryLimit,json_extract(options,'$.scope') scope,json_extract(options,'$.blockedProvider') blockedProvider,json_extract(options,'$.added') added FROM creator_tasks t
    WHERE state NOT IN ('completed','cancelled') OR id IN recent OR json_extract(options,'$.planId') IN parents
      OR id IN (SELECT id FROM creator_tasks WHERE kind='convert' AND json_extract(options,'$.planId') IS NULL ORDER BY updated DESC LIMIT 500)
    ORDER BY CASE state WHEN 'running' THEN 0 WHEN 'queued' THEN 1 WHEN 'failed' THEN 2 WHEN 'paused' THEN 3 ELSE 4 END,
      CASE WHEN state='queued' THEN id ELSE -updated END,id DESC`).all() as CreatorTask[];
  const plans = db.prepare(`SELECT c.id,c.name,json_extract(j.plan,'$.next') AS processed,coalesce(json_extract(j.plan,'$.total'),json_array_length(j.plan,'$.posts')) AS total,
    json_array_length(j.plan,'$.failures') AS failed
    FROM creator_sync_jobs j JOIN creators c ON c.id=j.creator_id`).all() as {id:string;name:string;processed:number;total:number;failed:number|null}[];
  const window=db.prepare("SELECT start,end FROM creator_sync_window WHERE id=1").get() as {start:number;end:number}|undefined;
  const parallelism=Number(db.prepare("SELECT value FROM meta WHERE key='creator_conversion_limit'").pluck().get() ?? 2);
  const task = tasks.find(t=>t.kind==="sync" && t.state==="running" && (!live || t.target===live.creatorId))
    ?? (!live ? tasks.find(t=>t.kind==="sync" && t.state==="paused" && !t.heldBy && !t.blockedProvider)
      ?? tasks.find(t=>t.kind==="sync" && t.state==="failed" && plans.some(p=>p.id===t.target && p.failed)) : undefined);
  const id = live?.creatorId ?? task?.target;
  const plan = id ? savedSync(db,id) : null;
  const group = task?.batch ? tasks.filter(t=>t.batch===task.batch) :
    task ? tasks.filter(t=>t.kind==="sync" && (t.state==="running" || t.state==="queued")).sort((a,b)=>a.id-b.id) : [];
  const currentIndex = task ? group.findIndex(t=>t.id===task.id) : -1;
  const next = group.filter(t=>t.state==="queued" || t.heldBy===task?.id).sort((a,b)=>a.id-b.id)[0];
  const current = plan?.posts[plan.next];
  const progress = id ? {
    id, name:task?.title ?? String(db.prepare("SELECT name FROM creators WHERE id=?").pluck().get(id) ?? id),
    planId:plan?.id, taskId:task?.id, batch:task?.batch ?? live?.batch, scheduled:!!task?.scheduled,
    position:task?.position ?? live?.position ?? (currentIndex >= 0 ? currentIndex + 1 : 1),
    count:live?.count ?? Math.max(1,...group.map(t=>t.batchCount ?? t.position ?? 1), group.length), next:next?.title,
    paused:task?.state==="paused" || !!live?.paused, phase:live?.phase ?? "scan",
    discovered:live?.discovered ?? 0, provider:current?.provider ?? live?.provider ?? plan?.sources[0],
    downloading:live?.downloading ?? [], total:plan?.posts.length, processed:plan?.next ?? 0,
    added:plan?.imported ?? 0, upgraded:plan?.upgraded ?? 0,
    items:plan?.posts.slice(0,plan.next).map(({id,page,provider,result})=>({id,page,provider,result})) ?? [],
    failed:task?.state==="failed",
    failures:live?.failures ?? plan?.failures ?? [],
  } : undefined;
  return {tasks,plans,progress,parallelism,defaults:conversionDefaults(db),window:window ?? {start:0,end:0}};
}

export function effectiveSyncProvider(db: Db, creatorId: string): Provider | null {
  const primary = db.prepare("SELECT provider FROM creator_sources WHERE creator_id=?").pluck().get(creatorId) as Provider | undefined;
  if (!primary) return null;
  const prefRaw = db.prepare("SELECT policy FROM creator_subscription WHERE creator_id=?").pluck().get(creatorId);
  const policy = typeof prefRaw === "string"
    ? (JSON.parse(prefRaw) as { order?: Provider[] })
    : syncPolicy(db).subscription;
  const order = Array.isArray(policy.order) ? policy.order : [];
  if (!order.length) return primary;
  const available = new Set<Provider>([primary]);
  const hasPixiv = db.prepare("SELECT 1 FROM creator_identities WHERE creator_id=? AND provider='pixiv' AND external_id NOT GLOB '*[^0-9]*' LIMIT 1").get(creatorId);
  if (hasPixiv) available.add("pixiv");
  for (const extra of db.prepare("SELECT provider FROM creator_extra_sources WHERE creator_id=?").pluck().all(creatorId) as Provider[]) {
    available.add(extra);
  }
  const disabled=db.prepare("SELECT DISTINCT provider FROM creator_source_health WHERE creator_id=? AND state='disabled'").pluck().all(creatorId) as Provider[];
  for(const provider of disabled) {
    if(!db.prepare(`SELECT 1 FROM creator_extra_sources e WHERE e.creator_id=? AND e.provider=? AND e.tag<>''
      AND NOT EXISTS(SELECT 1 FROM creator_source_health h WHERE h.creator_id=e.creator_id AND h.provider=e.provider
        AND h.tag=e.tag AND h.state='disabled')`).get(creatorId,provider)) available.delete(provider);
  }
  return order.find((p) => available.has(p)) ?? null;
}

const readyToRun = `state='queued' AND (json_extract(options,'$.afterTaskId') IS NULL OR NOT EXISTS (
  SELECT 1 FROM creator_tasks prior WHERE prior.state IN ('queued','running')
    AND prior.id <= json_extract(creator_tasks.options,'$.afterTaskId')
))`;

export function invalidateQueuedSyncProviders(db: Db, creatorId?: string): void {
  if (creatorId) {
    db.prepare(
      "UPDATE creator_tasks SET options=json_remove(options,'$.provider') WHERE kind='sync' AND state IN ('queued','paused') AND target=?",
    ).run(creatorId);
  } else {
    db.prepare(
      "UPDATE creator_tasks SET options=json_remove(options,'$.provider') WHERE kind='sync' AND state IN ('queued','paused')",
    ).run();
  }
}

export function takeTask(db:Db,onlyConversion=false,busyProviders?:ReadonlySet<string>) {
  let task: (CreatorTask & {options:string}) | undefined;
  if (!onlyConversion && busyProviders && busyProviders.size > 0) {
    const busyJson = JSON.stringify([...busyProviders]);
    const rows = db.prepare(`SELECT * FROM creator_tasks WHERE ${readyToRun} AND kind='sync'
      AND (json_extract(options,'$.provider') IS NULL
           OR json_extract(options,'$.provider') NOT IN (SELECT value FROM json_each(?)))
      ORDER BY id`).all(busyJson) as Array<CreatorTask & {options:string}>;
    const updateProvider = db.prepare("UPDATE creator_tasks SET options=json_set(options,'$.provider',?) WHERE id=?");
    for (const row of rows) {
      const provider = effectiveSyncProvider(db, row.target);
      if (provider && busyProviders.has(provider)) {
        updateProvider.run(provider, row.id);
        continue;
      }
      task = row;
      break;
    }
  } else {
    task = db.prepare(`SELECT * FROM creator_tasks WHERE ${readyToRun}
      AND (?=0 OR kind='convert') ORDER BY CASE WHEN kind='sync' THEN 0 ELSE 1 END,id LIMIT 1`).get(Number(onlyConversion)) as CreatorTask & {options:string} | undefined;
  }
  if (!task) return null;
  const limit=Number(db.prepare("SELECT value FROM meta WHERE key='creator_conversion_limit'").pluck().get() ?? 2);
  if(task.kind==="convert" && Number(db.prepare("SELECT count(*) FROM creator_tasks WHERE kind='convert' AND state='running'").pluck().get())>=limit)return null;
  const options:unknown = JSON.parse(task.options);
  if (!isRecord(options)) throw new CreatorInputError("任务参数异常");
  db.prepare("UPDATE creator_tasks SET state='running',updated=?,options=json_remove(options,'$.probeRound','$.afterTaskId') WHERE id=?").run(Date.now(),task.id);
  return {...task,options};
}

export function changeTask(db:Db, id:number, action:"pause"|"resume"|"cancel", wholeBatch=false) {
  const task = db.prepare("SELECT * FROM creator_tasks WHERE id=?").get(id) as CreatorTask|undefined;
  if (!task || action==="resume" && !["paused","failed"].includes(task.state) ||
    action==="pause" && !["queued","running"].includes(task.state) || ["completed","cancelled"].includes(task.state))
    throw new CreatorInputError("任务状态已变化，请刷新");
  if (action==="resume" && db.prepare("SELECT 1 FROM creator_tasks WHERE id=? AND json_extract(options,'$.blockedProvider') IS NOT NULL").get(id))
    throw new CreatorInputError("请按来源恢复同步");
  const state = action==="resume" ? "queued" : action==="cancel" ? "cancelled" : "paused";
  if (task.kind==="sync" && action==="pause" && wholeBatch) {
    db.prepare(`UPDATE creator_tasks SET state='paused',options=json_set(options,'$.heldBy',?)
      WHERE kind='sync' AND state IN ('queued','running') AND id<>? AND json_extract(options,'$.batch')=
      (SELECT json_extract(options,'$.batch') FROM creator_tasks WHERE id=?)`).run(id,id,id);
  }
  if (task.kind==="sync" && action!=="pause") {
    db.prepare(`UPDATE creator_tasks SET state='queued',options=json_remove(options,'$.heldBy')
      WHERE state='paused' AND json_extract(options,'$.heldBy')=?`).run(id);
  }
  db.prepare("UPDATE creator_tasks SET options=json_remove(options,'$.heldBy','$.blockedProvider','$.schedulerHeld','$.retryAt','$.retryAfter','$.retryRound','$.retryLimit') WHERE id=?").run(id);
  db.prepare("UPDATE creator_tasks SET state=?,updated=?,detail='' WHERE id=?").run(state,Date.now(),id);
  if (action==="cancel" && task.kind==="sync") db.prepare(`DELETE FROM creator_sync_jobs
    WHERE creator_id=? AND json_extract(plan,'$.taskId')=?`).run(task.target,id);
  return task;
}

export function finishTask(db:Db, id:number, state:"failed"|"completed", detail:string) {
  db.prepare("UPDATE creator_tasks SET state=?,detail=?,updated=? WHERE id=? AND state='running'").run(state,detail,Date.now(),id);
}
