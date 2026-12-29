import { setImmediate } from "node:timers/promises";
import { parsePixivUserTag, publicationLookup, type PublicationSite } from "./creator-gallery.js";
import type { VaultApplicationService } from "./vault/index.js";

type Row = Awaited<ReturnType<VaultApplicationService["publicationCandidates"]>>["rows"][number];
type Source = { site: PublicationSite | "x"; id: string };

export function publicationSource(url: string, keys: string | null): Source | undefined {
  if (url) {
    try {
      const { protocol, hostname, pathname, searchParams } = new URL(url);
      const host = hostname.replace(/^(www|mobile)\./, "");
      if (protocol === "https:" || protocol === "http:") {
        if (host === "pixiv.net") {
          const id = pathname.match(/^\/(?:[a-z]{2}\/)?artworks\/(\d+)\/?$/)?.[1] ??
            (pathname === "/member_illust.php" ? searchParams.get("illust_id") : null);
          if (id && /^\d+$/.test(id)) return { site: "pixiv", id };
        }
        if (host === "x.com" || host === "twitter.com") {
          const id = pathname.match(/^\/(?:i\/web|[\w]+)\/status(?:es)?\/(\d+)(?:\/|$)/)?.[1];
          if (id) return { site: "x", id };
        }
        if (host === "danbooru.donmai.us") {
          const id = pathname.match(/^\/posts\/(\d+)\/?$/)?.[1];
          if (id) return { site: "danbooru", id };
        }
        if (host === "gelbooru.com" && searchParams.get("page") === "post") {
          const id = searchParams.get("id");
          if (id && /^\d+$/.test(id)) return { site: "gelbooru", id };
        }
      }
    } catch { /* Imported assets can have malformed URLs and valid sync keys. */ }
  }
  for (const key of keys?.split(",") ?? []) {
    const match = /^(pixiv|danbooru|gelbooru|x):(\d+)(?::p\d+)?$/.exec(key);
    if (match) return { site: match[1] as Source["site"], id: match[2] };
  }
}

export function tweetTime(id: string) {
  if (!/^\d{15,19}$/.test(id)) return;
  const time = Number(BigInt(id) >> 22n) + 1288834974657;
  if (time <= Date.now()) return time;
}

export interface PublicationStatus {
  state: "idle" | "running" | "stopped" | "completed" | "failed";
  checked: number;
  updated: number;
  unsupported: number;
  missing: number;
  failed: number;
}

const idle: PublicationStatus = { state: "idle", checked: 0, updated: 0, unsupported: 0, missing: 0, failed: 0 };

export class PublicationBackfill {
  private job?: { vault: VaultApplicationService; controller: AbortController; status: PublicationStatus };

  constructor(private current: () => VaultApplicationService | null, private lookup = publicationLookup) {}

  status(vault: VaultApplicationService) {
    return this.job?.vault === vault ? { ...this.job.status } : { ...idle };
  }

  stop(vault?: VaultApplicationService) {
    if (!vault || this.job?.vault === vault) this.job?.controller.abort();
  }

  start(vault: VaultApplicationService) {
    if (this.job?.vault === vault && this.job.status.state === "running") return this.status(vault);
    this.stop();
    const controller = new AbortController();
    const status: PublicationStatus = { ...idle, state: "running" };
    this.job = { vault, controller, status };
    void this.run(vault, controller.signal, status).then(
      () => { status.state = controller.signal.aborted ? "stopped" : "completed"; },
      () => { status.state = controller.signal.aborted || this.current() !== vault ? "stopped" : "failed"; },
    );
    return this.status(vault);
  }

  private async run(vault: VaultApplicationService, signal: AbortSignal, status: PublicationStatus) {
    const check = () => {
      signal.throwIfAborted();
      if (this.current() !== vault) throw new Error("图库已切换");
    };
    const cache = new Map<string, number | undefined | "failed">();
    let lookup: Awaited<ReturnType<typeof publicationLookup>> | undefined;
    let after = 0;
    let through: number | undefined;
    for (;;) {
      if (after) await setImmediate(undefined, { signal });
      check();
      const { rows, end } = await vault.publicationCandidates(after, through);
      if (!rows.length) return;
      through = end;
      after = rows[rows.length - 1].id;
      const groups = new Map<string, { site: PublicationSite; artist?: string; works: Map<string, Row[]> }>();
      const updates: { uid: string; url: string; time: number }[] = [];
      const record = (row: Row, time?: number | "failed") => {
        status.checked++;
        if (time === undefined) status.missing++;
        else if (time === "failed") status.failed++;
        else updates.push({ uid: row.uid, url: row.url, time });
      };
      const flush = async () => {
        check();
        if (updates.length) status.updated += await vault.savePublicationDates(updates.splice(0));
      };
      for (const row of rows) {
        const source = publicationSource(row.url, row.keys);
        if (!source) {
          status.checked++;
          status.unsupported++;
          continue;
        }
        const { site, id } = source;
        if (site === "x") {
          record(row, tweetTime(id));
          continue;
        }
        const key = site + ":" + id;
        if (cache.has(key)) {
          record(row, cache.get(key));
          continue;
        }
        const artist = site === "pixiv" ? parsePixivUserTag(row.artist ?? row.extraArtist ?? "")?.userId : undefined;
        const groupKey = site + ":" + (artist ?? "");
        let group = groups.get(groupKey);
        if (!group) {
          group = { site, artist, works: new Map() };
          groups.set(groupKey, group);
        }
        const pages = group.works.get(id) ?? [];
        pages.push(row);
        group.works.set(id, pages);
      }
      await flush();
      for (const { site, artist, works } of groups.values()) {
        lookup ??= await this.lookup(await vault.creatorSettings(), signal);
        const ids = [...works.keys()];
        const size = site === "danbooru" ? 100 : artist ? 48 : 1;
        for (let i = 0; i < ids.length; i += size) {
          check();
          const batch = ids.slice(i, i + size);
          const pending = batch.filter(id => !cache.has(site + ":" + id));
          if (pending.length) {
            const { dates, failed } = await lookup(site, pending, artist).catch(() => {
              check();
              return { dates: new Map<string, number>(), failed: new Set(pending) };
            });
            for (const id of pending) cache.set(site + ":" + id, failed.has(id) ? "failed" : dates.get(id));
          }
          for (const id of batch) {
            for (const row of works.get(id) ?? []) record(row, cache.get(site + ":" + id));
          }
          await flush();
        }
      }
    }
  }
}
