import { parseCreatorHomepageUrl, type ArtistMatch, type HomepageMatches, type Provider } from "./subscription.js";
import {
  type Probe,
  type Finding,
  type VaultApplicationService,
  type Candidate,
  CreatorInputError,
  isRecord,
} from "./vault/index.js";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { rawProxiedFetch } from "./network-settings.js";
import { getGalleryDlCredentials, readSiteAccounts, type StoredSiteAccounts } from "./site-accounts.js";
import { bucketForUrl, syncRateLimiter } from "./sync-rate-limiter.js";

const dataDir = () => resolve(process.env.DATA_DIR ?? "data");

async function limitedFetch(url: string | URL, init: RequestInit, timeoutMs = 15_000): Promise<Response> {
  const parsed = typeof url === "string" ? new URL(url) : url;
  const bucketId = bucketForUrl(parsed, "api");
  const release = await syncRateLimiter.acquire(bucketId, init.signal ?? undefined);
  try {
    const response = await rawProxiedFetch(parsed, init, dataDir(), { timeoutMs });
    if (response.status === 429 || response.status === 503) {
      syncRateLimiter.reportRateLimit(bucketId, response.status, response.headers.get("retry-after"));
    } else if (response.ok) {
      syncRateLimiter.reportSuccess(bucketId);
    }
    return response;
  } finally {
    release();
  }
}

async function query(path: string, params: Record<string, string>, signal?: AbortSignal) {
  const url = new URL(path, "https://danbooru.donmai.us");
  url.search = new URLSearchParams(params).toString();
  const creds = await getGalleryDlCredentials(dataDir());
  const hasAuth = Boolean(creds.danbooru?.username && creds.danbooru?.apiKey);
  const headers: Record<string, string> = { "User-Agent": "Raven/1.0" };
  if (hasAuth && creds.danbooru) {
    headers.Authorization = "Basic " + Buffer.from(creds.danbooru.username + ":" + creds.danbooru.apiKey).toString("base64");
  }
  let response = await limitedFetch(url, {
    redirect: "error",
    signal,
    headers,
  }, 15_000);
  if (response.status === 401 && hasAuth) {
    await response.body?.cancel();
    response = await limitedFetch(url, {
      redirect: "error",
      signal,
      headers: { "User-Agent": "Raven/1.0" },
    }, 15_000);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new CreatorInputError("Danbooru 查询失败 (" + response.status + ")");
  }
  const value: unknown = await response.json();
  return (Array.isArray(value) ? value : [value]).filter(isRecord);
}

async function fetchArtistUrlsBatch(artistIds: string[], signal?: AbortSignal): Promise<Record<string, unknown>[]> {
  const ids = artistIds.join(",");
  const rows = await query("/artist_urls.json", { "search[artist_id]": ids, limit: "1000" }, signal);
  if (rows.length < 1000) return rows;

  const collected = [...rows];
  let prevMinId: bigint | null = null;
  for (const row of rows) {
    const rawId = String(row.id ?? "");
    if (/^\d+$/.test(rawId)) {
      const id = BigInt(rawId);
      if (prevMinId === null || id < prevMinId) prevMinId = id;
    }
  }
  if (prevMinId !== null) {
    let page = 1;
    while (page < 10) {
      signal?.throwIfAborted();
      const nextRows = await query(
        "/artist_urls.json",
        { "search[artist_id]": ids, limit: "1000", page: "b" + prevMinId.toString() },
        signal,
      );
      collected.push(...nextRows);
      if (nextRows.length < 1000) return collected;
      let nextMinId: bigint | null = null;
      for (const row of nextRows) {
        const rawId = String(row.id ?? "");
        if (/^\d+$/.test(rawId)) {
          const id = BigInt(rawId);
          if (nextMinId === null || id < nextMinId) nextMinId = id;
        }
      }
      if (nextMinId === null || nextMinId >= prevMinId) break;
      prevMinId = nextMinId;
      page++;
    }
    throw new Error("url limit reached");
  }

  if (artistIds.length >= 4) {
    const mid = Math.floor(artistIds.length / 2);
    const [left, right] = await Promise.all([
      fetchArtistUrlsBatch(artistIds.slice(0, mid), signal),
      fetchArtistUrlsBatch(artistIds.slice(mid), signal),
    ]);
    return [...left, ...right];
  }
  throw new Error("url limit reached");
}

async function gelbooruArtistsBatch(tags: string[], signal?: AbortSignal): Promise<Map<string, boolean> | null> {
  const accounts: StoredSiteAccounts = await readSiteAccounts(dataDir()).catch((): StoredSiteAccounts => ({ version: 1 }));
  const apiKey = accounts.gelbooru?.apiKey ?? process.env.GELBOORU_API_KEY;
  const userId = accounts.gelbooru?.login ?? process.env.GELBOORU_USER_ID;
  if (!apiKey || !userId) return null;

  const singleTags = [...new Set(tags.filter((t) => t.length > 0 && !/\s/.test(t)))];
  if (!singleTags.length) return new Map();

  const chunks: string[][] = [];
  let current: string[] = [];
  let currentLen = 0;
  for (const tag of singleTags) {
    const addLen = tag.length + (current.length ? 1 : 0);
    if (current.length >= 50 || (current.length > 0 && currentLen + addLen > 1400)) {
      chunks.push(current);
      current = [];
      currentLen = 0;
    }
    current.push(tag);
    currentLen += tag.length + 1;
  }
  if (current.length) chunks.push(current);

  const matched = new Map<string, boolean>();
  for (const chunk of chunks) {
    signal?.throwIfAborted();
    for (const tag of chunk) matched.set(tag, false);
    const response = await limitedFetch(
      "https://gelbooru.com/index.php?" + new URLSearchParams({
        page: "dapi",
        s: "tag",
        q: "index",
        json: "1",
        names: chunk.join(" "),
        limit: "100",
        api_key: apiKey,
        user_id: userId,
      }),
      { redirect: "error", signal },
      15_000,
    );
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const data: unknown = await response.json();
    if (!isRecord(data)) return null;
    const rows = Array.isArray(data.tag)
      ? data.tag
      : isRecord(data["@attributes"]) && Number(data["@attributes"].count) === 0
        ? []
        : null;
    if (!rows) return null;
    for (const row of rows) {
      if (isRecord(row) && Number(row.type) === 1 && typeof row.name === "string") {
        matched.set(row.name, true);
      }
    }
  }
  return matched;
}

export async function lookupArtists(vault: VaultApplicationService, input: Record<string, unknown>) {
  const names = new Set<string>();
  if (typeof input.asset === "string") {
    const source = await vault.openMediaStream({ assetUid: input.asset, role: "admin", kind: "original" });
    const hash = createHash("md5");
    try {
      if (source.size > 256 * 1024 ** 2) throw new CreatorInputError("请选择小于 256 MiB 的图片");
      for await (const chunk of source.stream) hash.update(chunk);
    } finally {
      source.stream.destroy();
      source.release();
    }
    const [post] = await query("/posts.json", {
      tags: "md5:" + hash.digest("hex"),
      limit: "1",
      only: "tag_string_artist",
    });
    if (typeof post?.tag_string_artist === "string")
      for (const name of post.tag_string_artist.split(" ").filter(Boolean).slice(0, 5)) names.add(name);
  } else if (typeof input.name === "string" && input.name.trim() && input.name.length <= 200)
    names.add(input.name.trim());
  else throw new CreatorInputError("请输入名称或主页链接");
  return findArtistCandidates(names, Boolean(input.asset));
}

export async function findArtistCandidates(names: Set<string>, exact = false) {
  const result = new Map<string, Candidate>();
  for (const name of names) {
    const direct = name.match(/^https:\/\/danbooru\.donmai\.us\/artists\/(\d+)\/?$/);
    const url = /^https?:\/\//i.test(name);
    if (url && (/[?#]/.test(name) || (name.includes("@") && !parseCreatorHomepageUrl(name)))) throw new CreatorInputError("请使用不含查询参数的公开主页链接");
    const artists = direct
      ? await query("/artists/" + direct[1] + ".json", {})
      : await query("/artists.json", {
          [url ? "search[url_matches]" : exact ? "search[name]" : "search[any_name_matches]"]: url
            ? name
            : name.replace(/\s+/g, "_"),
          limit: "12",
        });
    for (const artist of artists) {
      if (
        typeof artist.id !== "number" ||
        !Number.isSafeInteger(artist.id) ||
        typeof artist.name !== "string" ||
        artist.is_deleted
      )
        continue;
      const id = String(artist.id);
      result.set(id, {
        provider: "danbooru",
        id,
        name: artist.name,
        alias: Array.isArray(artist.other_names)
          ? artist.other_names
              .filter((x) => typeof x === "string")
              .slice(0, 5)
              .join(", ")
          : "",
      });
    }
  }
  return [...result.values()];
}

async function gelbooruArtist(tag: string, signal?: AbortSignal) {
  const accounts: StoredSiteAccounts = await readSiteAccounts(dataDir()).catch((): StoredSiteAccounts => ({ version: 1 }));
  const apiKey = accounts.gelbooru?.apiKey ?? process.env.GELBOORU_API_KEY;
  const userId = accounts.gelbooru?.login ?? process.env.GELBOORU_USER_ID;
  const request = (params: Record<string, string>) =>
    limitedFetch(
      "https://gelbooru.com/index.php?" + new URLSearchParams(params),
      { redirect: "error", signal },
      15_000,
    );
  if (apiKey && userId) {
    const response = await request({ page: "dapi", s: "tag", q: "index", json: "1", name_pattern: tag, limit: "20", api_key: apiKey, user_id: userId });
    if (response.ok) {
      const data: unknown = await response.json();
      if (isRecord(data) && isRecord(data["@attributes"]) && Number(data["@attributes"].count) === 0) return false;
      if (!isRecord(data) || !Array.isArray(data.tag)) throw new Error();
      return data.tag.some(t => isRecord(t) && Number(t.type) === 1 && t.name === tag);
    }
    await response.body?.cancel();
    if (response.status !== 401 && response.status !== 403) throw new Error();
  }
  // Suggestions can prove an exact match, but absence from a short list cannot invalidate a binding.
  const response = await request({ page: "autocomplete2", term: tag });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error();
  }
  const rows: unknown = await response.json();
  if (!Array.isArray(rows)) throw new Error();
  return rows.some(t => isRecord(t) && t.value === tag && t.category === "artist") ? true : undefined;
}

function diffProbeArtist(probe: Probe, artist: Record<string, unknown> | undefined, urlRows: Record<string, unknown>[]): Finding[] {
  const findings: Finding[] = [];
  if (!artist || artist.is_deleted || typeof artist.name !== "string") {
    return [{ kind: "error", message: "未能核对 Danbooru 资料，请检查网络或画师编号" }];
  }
  if (artist.name !== probe.name) {
    findings.push({ kind: "rename", message: "Danbooru 更名为 " + artist.name, value: artist.name });
  }
  const urls = urlRows
    .flatMap((r) =>
      r.is_active !== false && typeof r.url === "string" && /^https?:\/\/[^@?#]+$/.test(r.url) ? [r.url] : [],
    )
    .sort();
  if (JSON.stringify(urls) !== JSON.stringify([...probe.urls].sort())) {
    findings.push({ kind: "urls", message: "更新外部主页（" + urls.length + " 条）", value: urls });
  }
  return findings;
}

export async function checkRemote(probe: Probe, signal?: AbortSignal) {
  const findings: Finding[] = [];
  try {
    const [artist] = await query("/artists/" + probe.artist + ".json", {}, signal);
    if (artist?.is_deleted || typeof artist?.name !== "string") throw new Error();
    const rows = await query("/artist_urls.json", { "search[artist_id]": probe.artist, limit: "100" }, signal);
    findings.push(...diffProbeArtist(probe, artist, rows));
  } catch {
    signal?.throwIfAborted();
    findings.push({ kind: "error", message: "未能核对 Danbooru 资料，请检查网络或画师编号" });
  }
  const tag = probe.name;
  if (tag && !probe.hasGelbooru) {
    try {
      const matched = await gelbooruArtist(tag, signal);
      if (matched) findings.push({ kind: "verifiedTag", message: "已核对 Gelbooru 画师标签", value: tag });
    } catch {
      signal?.throwIfAborted();
      findings.push({ kind: "error", message: "无法验证 Gelbooru 标签，请检查网络和站点配置" });
    }
  }
  return findings;
}

export async function checkRemoteBatch(probes: Probe[], signal?: AbortSignal): Promise<Map<string, Finding[]>> {
  const results = new Map<string, Finding[]>();
  const CHUNK_SIZE = 50;

  for (let offset = 0; offset < probes.length; offset += CHUNK_SIZE) {
    signal?.throwIfAborted();
    const chunk = probes.slice(offset, offset + CHUNK_SIZE);
    if (chunk.length === 1) {
      results.set(chunk[0].id, await checkRemote(chunk[0], signal));
      continue;
    }

    const uniqueIds = [...new Set(chunk.map((p) => p.artist))];
    const ids = uniqueIds.join(",");
    let artistById: Map<string, Record<string, unknown>> | null = null;
    let urlsByArtist: Map<string, Record<string, unknown>[]> | null = null;

    try {
      const [artists, urlRows] = await Promise.all([
        query("/artists.json", { "search[id]": ids, limit: "100" }, signal),
        fetchArtistUrlsBatch(uniqueIds, signal),
      ]);
      artistById = new Map();
      for (const artist of artists) {
        const key = String(artist.id ?? "");
        if (key) artistById.set(key, artist);
      }
      urlsByArtist = new Map();
      for (const row of urlRows) {
        const key = String(row.artist_id ?? "");
        if (!key) continue;
        const list = urlsByArtist.get(key) ?? [];
        list.push(row);
        urlsByArtist.set(key, list);
      }
    } catch {
      signal?.throwIfAborted();
    }

    if (!artistById || !urlsByArtist) {
      for (const probe of chunk) {
        signal?.throwIfAborted();
        results.set(probe.id, await checkRemote(probe, signal));
      }
      continue;
    }

    const needGelbooru: Probe[] = [];
    for (const probe of chunk) {
      results.set(probe.id, diffProbeArtist(probe, artistById.get(probe.artist), urlsByArtist.get(probe.artist) ?? []));
      if (probe.name && !probe.hasGelbooru) needGelbooru.push(probe);
    }

    if (needGelbooru.length > 0) {
      const batchTags = needGelbooru.length >= 2
        ? await gelbooruArtistsBatch(needGelbooru.map((p) => p.name), signal).catch(() => {
            signal?.throwIfAborted();
            return null;
          })
        : null;
      const remainingGelbooru: Probe[] = [];
      for (const probe of needGelbooru) {
        if (batchTags && batchTags.has(probe.name)) {
          if (batchTags.get(probe.name)) {
            results.get(probe.id)!.push({ kind: "verifiedTag", message: "已核对 Gelbooru 画师标签", value: probe.name });
          }
        } else {
          remainingGelbooru.push(probe);
        }
      }
      let cursor = 0;
      const workers = Math.min(2, remainingGelbooru.length);
      await Promise.all(
        Array.from({ length: workers }, async () => {
          while (cursor < remainingGelbooru.length) {
            signal?.throwIfAborted();
            const probe = remainingGelbooru[cursor++];
            const findings = results.get(probe.id)!;
            try {
              const matched = await gelbooruArtist(probe.name, signal);
              if (matched) findings.push({ kind: "verifiedTag", message: "已核对 Gelbooru 画师标签", value: probe.name });
            } catch {
              signal?.throwIfAborted();
              findings.push({ kind: "error", message: "无法验证 Gelbooru 标签，请检查网络和站点配置" });
            }
          }
        }),
      );
    }
  }
  return results;
}

// Preview only. Never populate the persistent discovery inbox while the user types.
async function homepageArtists(raw: unknown) {
  const home = typeof raw === "string" && parseCreatorHomepageUrl(raw);
  if (!home) throw new CreatorInputError("请输入有效的公开主页链接");
  const byTag = home.provider === "gelbooru" || home.provider === "danbooru";
  const url = home.provider === "pixiv"
    ? "https://www.pixiv.net/users/" + home.tag.match(/\d+/)?.[0]
    : home.tag;
  if (!byTag && /[?#]/.test(url)) throw new CreatorInputError("请使用不含查询参数的公开主页链接");
  const search = async (value: string) => {
    const rows = await query("/artists.json", {
      [byTag ? "search[name]" : "search[url_matches]"]: value,
      only: "id,name,other_names,urls,is_deleted", limit: "12",
    });
    return rows.flatMap(row => {
      if (row.is_deleted || !Number.isSafeInteger(row.id) || typeof row.name !== "string" ||
          !row.name || (byTag && row.name !== value)) return [];
      const aliases = Array.isArray(row.other_names)
        ? row.other_names.filter((n): n is string => typeof n === "string" && !!n.trim() && n.length <= 200).map(n => n.trim())
        : [];
      const urls = new Set<string>();
      if (Array.isArray(row.urls)) for (const link of row.urls) {
        if (!isRecord(link) || link.is_active === false || typeof link.url !== "string" || !URL.canParse(link.url)) continue;
        const parsed = new URL(link.url);
        if (parsed.protocol === "https:" && !parsed.username && !parsed.password) urls.add(link.url);
      }
      return [{ id: String(row.id), tag: row.name, aliases, urls: [...urls] }];
    });
  };
  let artists = await search(url);
  if (!artists.length && home.provider === "x") {
    artists = await search(url.replace("https://x.com/", "https://twitter.com/"));
  }
  return artists;
}

export async function lookupHomepageProfile(raw: unknown, selectedTag?: unknown) {
  const artists = await homepageArtists(raw);
  const matches = selectedTag === undefined ? artists : artists.filter(a => a.tag === selectedTag);
  return matches.length === 1 ? matches[0] : undefined;
}

export async function matchHomepage(raw: unknown, order: Provider[]): Promise<HomepageMatches> {
  const home = typeof raw === "string" && parseCreatorHomepageUrl(raw);
  if (home && (home.provider === "gelbooru" || home.provider === "danbooru")) {
    return { candidates: [], preferred: null };
  }
  const artists = await homepageArtists(raw);
  const tags = [...new Set(artists.map(a => a.tag))];
  const candidates: ArtistMatch[] = tags.map(tag => ({ provider: "danbooru", tag }));
  let warning: string | undefined;
  if (tags.length) {
    const batch = await gelbooruArtistsBatch(tags).catch(() => null);
    for (const tag of tags) {
      try {
        if (batch?.get(tag) ?? await gelbooruArtist(tag)) candidates.push({ provider: "gelbooru", tag });
      } catch {
        warning = "Gelbooru 核验失败";
      }
    }
  }
  const rank = (provider: Provider) => order.includes(provider) ? order.indexOf(provider) : order.length;
  candidates.sort((a,b) => rank(a.provider) - rank(b.provider));
  const preferred = artists.length === 1 ? candidates.find(c => order.includes(c.provider)) ?? null : null;
  return { candidates, preferred, warning };
}
