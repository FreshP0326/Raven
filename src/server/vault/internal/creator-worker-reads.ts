import type Database from "better-sqlite3";
import type { CreatorActivity, ConversionBarProgress, LiveSync, SyncBarProgress, TaskState } from "./creator-tasks.js";
import type { SyncPlan } from "./creator-sync.js";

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

function readSavedSyncPlan(db: Database.Database, creatorId: string): SyncPlan | null {
  const row = db.prepare("SELECT plan FROM creator_sync_jobs WHERE creator_id=?").pluck().get(creatorId);
  if (typeof row !== "string") return null;
  const plan = JSON.parse(row) as SyncPlan;
  if (!plan.posts) {
    const raw = db.prepare("SELECT posts FROM creator_sync_payload WHERE creator_id=?").pluck().get(creatorId);
    if (typeof raw !== "string") throw new Error("同步计划缺少作品清单");
    plan.posts = JSON.parse(raw);
    for (const { position, result } of db.prepare("SELECT position,result FROM creator_sync_results WHERE creator_id=?")
      .iterate(creatorId) as Iterable<{ position: number; result: string }>) {
      plan.posts[position].result = JSON.parse(result);
    }
  }
  return plan;
}

export function findKnownSyncItems(
  db: Database.Database,
  creatorId: string,
  keys: readonly string[],
  md5s: readonly string[],
  full = false,
): { knownKeys: Set<string>; knownMd5s: Set<string> } {
  const knownKeys = new Set<string>();
  const knownMd5s = new Set<string>();
  const CHUNK = 400;

  const uniqueKeys = [...new Set(keys.filter(Boolean))];
  for (let i = 0; i < uniqueKeys.length; i += CHUNK) {
    const slice = uniqueKeys.slice(i, i + CHUNK);
    const placeholders = slice.map(() => "?").join(",");
    const keySql = full
      ? `SELECT s.source_key FROM creator_sync_items s
         JOIN assets a ON a.rowid_pk=s.asset_id
         WHERE s.asset_id IS NOT NULL AND a.is_deleted=0 AND s.source_key IN (${placeholders})`
      : `SELECT source_key FROM creator_sync_items WHERE source_key IN (${placeholders})`;
    for (const row of db.prepare(keySql).pluck().all(...slice)) {
      knownKeys.add(String(row));
    }
  }

  const uniqueMd5s = [...new Set(md5s.filter(Boolean))];
  for (let i = 0; i < uniqueMd5s.length; i += CHUNK) {
    const slice = uniqueMd5s.slice(i, i + CHUNK);
    const placeholders = slice.map(() => "?").join(",");
    const md5Sql = full
      ? `SELECT s.md5 FROM creator_sync_items s
         JOIN assets a ON a.rowid_pk=s.asset_id
         WHERE s.asset_id IS NOT NULL AND a.is_deleted=0 AND s.md5 IN (${placeholders})`
      : `SELECT md5 FROM creator_sync_items WHERE md5 IN (${placeholders})`;
    for (const row of db.prepare(md5Sql).pluck().all(...slice)) {
      knownMd5s.add(String(row));
    }
    for (const row of db.prepare(`SELECT s.md5 FROM creator_image_signatures s
      JOIN assets a ON a.rowid_pk=s.asset_id AND a.blob_id=s.blob_id
      JOIN asset_creators ac ON ac.asset_id=s.asset_id
      WHERE ac.creator_id=? AND a.is_deleted=0 AND s.md5 IN (${placeholders})`).pluck().all(creatorId, ...slice)) {
      knownMd5s.add(String(row));
    }
  }

  return { knownKeys, knownMd5s };
}

export function taskActivity(db: Database.Database, since: number, live?: LiveSync): CreatorActivity {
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
    const plan = readSavedSyncPlan(db, id);
    let count = live?.count ?? 1;
    let position = Number(task?.position ?? live?.position ?? 1);
    let next: string | undefined;
    if (task?.batch) {
      const group = db.prepare(`SELECT id, title, state,
        json_extract(options,'$.position') position, json_extract(options,'$.heldBy') heldBy,
        json_extract(options,'$.batchCount') batchCount
        FROM creator_tasks WHERE kind='sync' AND json_extract(options,'$.batch')=?`).all(task.batch) as BatchSyncRow[];
      count = Math.max(count, ...group.map((r) => Number(r.batchCount ?? r.position ?? 1)));
      next = group.filter((r) => r.state === "queued" || r.heldBy === task.id).sort((a, b) => a.id - b.id)[0]?.title;
      position = Number(task?.position ?? live?.position ?? 1);
    } else if (task) {
      const legacyGroup = db.prepare(`SELECT id, title, state
        FROM creator_tasks WHERE kind='sync' AND state IN ('running','queued') ORDER BY id`).all() as
        Array<{ id: number; title: string; state: TaskState }>;
      const currentIndex = legacyGroup.findIndex((row) => row.id === task.id);
      if (currentIndex >= 0) {
        position = currentIndex + 1;
        count = Math.max(count, legacyGroup.length);
        next = legacyGroup.find((row) => row.state === "queued")?.title;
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
