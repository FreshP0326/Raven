import type Database from "better-sqlite3";
import type { Provider } from "../../creator-gallery.js";

type Binding = {
  id: string;
  progress: string;
  settings: string;
};

type Settings = {
  danbooru: string;
  gelbooru?: { tag?: string };
  externalUrls?: string[];
  download?: { strategy?: string; customUrl?: string };
  rules?: Record<string, unknown>;
};

// Runs inside schema initialization. Keep the old tables intact for rollback.
export function migrateCreatorBindings(db: Database.Database) {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");
  if (!exists.get("pixie_bindings")) return false;

  // Only carry over plans whose saved sources still match the pre-upgrade configuration.
  const jobs = db.prepare(`SELECT j.creator_id id, j.plan, p.rules, s.provider, s.tag, b.settings
    FROM creator_sync_jobs j LEFT JOIN creator_preferences p ON p.creator_id=j.creator_id
    LEFT JOIN creator_sources s ON s.creator_id=j.creator_id
    LEFT JOIN pixie_bindings b ON b.creator_id=j.creator_id AND b.folder_uid=j.plan->>'bindingFolder'`).all() as {
      id:string; plan:string; rules:string|null; provider:string|null; tag:string|null; settings:string|null;
    }[];
  const tags = db.prepare("SELECT provider,tag FROM creator_extra_sources WHERE creator_id=? ORDER BY provider,rowid").raw();
  const resumable = jobs.filter(job => {
    const settings = job.settings ?? JSON.stringify({
      download:{strategy:job.provider + "-only"}, danbooru:job.tag, gelbooru:{tag:job.tag}, rules:{},
    });
    const base = job.rules ? JSON.stringify([settings,job.rules]) : settings;
    const accounts = tags.all(job.id);
    return JSON.parse(job.plan).sourceVersion === (accounts.length ? JSON.stringify([base,accounts]) : base);
  });

  if (exists.get("pixie_seen")) db.exec(`
    INSERT OR IGNORE INTO creator_review_skip(creator_id,source_key)
    SELECT b.creator_id, j.value FROM pixie_bindings b JOIN pixie_seen s USING(folder_uid),
      json_each(s.identities) j WHERE j.type='text'`);
  if (exists.get("pixie_exclusions")) db.exec(`
    INSERT OR IGNORE INTO creator_sync_exclusions(source_key)
    SELECT coalesce(identity->>'sourceKey','') || ':' || (identity->>'sourcePostId')
      FROM pixie_exclusions WHERE identity->>'sourcePostId' IS NOT NULL
    UNION SELECT identity->>'sourceItemKey' FROM pixie_exclusions WHERE identity->>'sourceItemKey' IS NOT NULL
    UNION SELECT 'md5:' || lower(identity->>'md5') FROM pixie_exclusions WHERE identity->>'md5' IS NOT NULL`);

  // A merged creator can have several folders. Use the chosen destination's
  // preferences and cursor, and keep seen items from every folder.
  const bindings = db.prepare(`SELECT id, settings, progress FROM (
    SELECT b.creator_id id,b.settings,b.progress,row_number() OVER (
      PARTITION BY b.creator_id ORDER BY b.folder_uid=m.destination DESC,b.folder_uid
    ) AS ordinal FROM pixie_bindings b LEFT JOIN creator_maintenance m ON m.creator_id=b.creator_id
  ) WHERE ordinal=1`).all() as Binding[];
  const primary = db.prepare("INSERT OR IGNORE INTO creator_sources VALUES (?,'danbooru',?,?)");
  const rules = db.prepare("INSERT OR IGNORE INTO creator_preferences VALUES (?,?)");
  const remote = db.prepare("INSERT OR IGNORE INTO creator_remote(creator_id,urls) VALUES (?,?)");
  const pixiv = db.prepare("SELECT external_id FROM creator_identities WHERE creator_id=? AND provider='pixiv' ORDER BY external_id").pluck();
  const extra = db.prepare("INSERT OR IGNORE INTO creator_extra_sources VALUES (?,?,?,?)");
  const overrides = db.prepare("SELECT DISTINCT provider FROM creator_extra_sources WHERE creator_id=?").pluck();
  const history = db.prepare(`SELECT 1 FROM asset_creators WHERE creator_id=?
    UNION ALL SELECT 1 FROM creator_review_skip WHERE creator_id=? LIMIT 1`);

  for (const { id, settings, progress } of bindings) {
    const s: Settings = JSON.parse(settings);
    const cursor = history.get(id,id) ? progress : "{}";
    rules.run(id, JSON.stringify(s.rules ?? {}));
    remote.run(id, JSON.stringify(s.externalUrls ?? []));
    if (!primary.run(id, s.danbooru, cursor).changes) continue;

    const existing = new Set(overrides.all(id));
    const stamps: { sourceSync?: Partial<Record<Provider, { initialSyncCompleted?: boolean; lastSuccessfulSyncAt?: string }>> } = JSON.parse(cursor);
    const accounts = new Map<Provider, string[]>();
    if (s.gelbooru?.tag) accounts.set("gelbooru", [s.gelbooru.tag]);
    const ids = pixiv.all(id).map(String);
    if (ids.length) accounts.set("pixiv", ids);
    const social = s.externalUrls?.filter(url => /^https:\/\/(?:www\.)?(?:x|twitter)\.com\/\w{1,15}\/?$/i.test(url));
    if (social?.length === 1) accounts.set("x", [social[0].replace(/^https:\/\/(?:www\.)?twitter\.com\//i, "https://x.com/").toLowerCase().replace(/\/$/, "")]);
    if (s.download?.strategy === "custom" && s.download.customUrl && URL.canParse(s.download.customUrl)) {
      const url = new URL(s.download.customUrl);
      const tags = url.searchParams.get("tags");
      if (url.protocol === "https:" && !url.port && !url.username && !url.password) {
        if (url.hostname === "www.pixiv.net" && /^\/(users|artworks|tags)\//.test(url.pathname))
          accounts.set("pixiv", [url.origin + url.pathname]);
        else if (tags && ["danbooru.donmai.us", "gelbooru.com"].includes(url.hostname))
          accounts.set(url.hostname === "gelbooru.com" ? "gelbooru" : "danbooru", [tags]);
        else accounts.set("gallery", [url.href]);
      }
    }
    for (const [provider, tags] of accounts) {
      if (existing.has(provider)) continue;
      const stamp = stamps.sourceSync?.[provider];
      for (const tag of tags) extra.run(id, provider, tag, stamp?.initialSyncCompleted ? stamp.lastSuccessfulSyncAt ?? null : null);
    }
  }
  const updated = db.prepare(`SELECT s.provider,s.tag,p.rules FROM creator_sources s
    LEFT JOIN creator_preferences p ON p.creator_id=s.creator_id WHERE s.creator_id=?`).raw();
  const resume = db.prepare("UPDATE creator_sync_jobs SET plan=json_set(plan,'$.sourceVersion',?) WHERE creator_id=?");
  for (const {id} of resumable) {
    const source = updated.get(id) as unknown[] | undefined;
    if (source) resume.run(JSON.stringify([...source,tags.all(id)]),id);
  }
  db.exec(`UPDATE creator_operations SET prior=json_remove(prior,'$.bindings'),result=json_remove(result,'$.bindings')
    WHERE undone=0 AND json_valid(prior) AND json_valid(result)`);
  return true;
}
