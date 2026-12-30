import type { TagSummary } from "./types";

export const tagCollator = new Intl.Collator("zh-CN");

export function normalizeTagKey(value: string): string {
  const len = value.length;
  if (len === 0) return "";
  let needsLower = false;
  for (let i = 0; i < len; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0x80) return value.normalize("NFKC").trim().toLowerCase();
    if (code >= 65 && code <= 90) needsLower = true;
  }
  const trimmed = value.charCodeAt(0) <= 32 || value.charCodeAt(len - 1) <= 32 ? value.trim() : value;
  return needsLower ? trimmed.toLowerCase() : trimmed;
}

export interface IndexedTag {
  readonly entry: TagSummary;
  readonly tag: string;
  readonly count: number;
  readonly key: string;
}

export interface TagIndex {
  readonly source: readonly TagSummary[];
  readonly entries: readonly IndexedTag[];
  getCountByKey(): ReadonlyMap<string, number>;
  getKeyByTag(): ReadonlyMap<string, string>;
  getSortedByCountFast(): readonly IndexedTag[];
  getSortedByCount(): readonly IndexedTag[];
  getSortedByName(): readonly IndexedTag[];
}

export interface MatchTopTagsOptions {
  mode?: "includes" | "startsWith";
  limit?: number;
  excludeKeys?: ReadonlySet<string>;
  sortByCount?: boolean;
}

const tagIndexCache = new WeakMap<readonly TagSummary[], TagIndex>();

export function getTagIndex(tags: readonly TagSummary[]): TagIndex {
  const cached = tagIndexCache.get(tags);
  if (cached) return cached;

  const entries: IndexedTag[] = new Array(tags.length);
  let alreadyCountDesc = true;
  let prevCount = Infinity;

  for (let i = 0; i < tags.length; i += 1) {
    const entry = tags[i]!;
    const tag = entry.tag;
    const count = entry.count;
    entries[i] = { entry, tag, count, key: normalizeTagKey(tag) };
    if (count > prevCount) alreadyCountDesc = false;
    prevCount = count;
  }

  let countByKey: Map<string, number> | null = null;
  let keyByTag: Map<string, string> | null = null;
  let sortedByCountFast: readonly IndexedTag[] | null = alreadyCountDesc ? entries : null;
  let sortedByCount: readonly IndexedTag[] | null = null;
  let sortedByName: readonly IndexedTag[] | null = null;

  const index: TagIndex = {
    source: tags,
    entries,
    getCountByKey() {
      if (!countByKey) {
        countByKey = new Map<string, number>();
        for (let i = 0; i < entries.length; i += 1) {
          const item = entries[i]!;
          countByKey.set(item.key, item.count);
        }
      }
      return countByKey;
    },
    getKeyByTag() {
      if (!keyByTag) {
        keyByTag = new Map<string, string>();
        for (let i = 0; i < entries.length; i += 1) {
          const item = entries[i]!;
          keyByTag.set(item.tag, item.key);
        }
      }
      return keyByTag;
    },
    getSortedByCountFast() {
      if (!sortedByCountFast) {
        sortedByCountFast = entries.slice().sort((left, right) => right.count - left.count);
      }
      return sortedByCountFast;
    },
    getSortedByCount() {
      if (!sortedByCount) {
        sortedByCount = entries
          .slice()
          .sort((left, right) => right.count - left.count || tagCollator.compare(left.tag, right.tag));
      }
      return sortedByCount;
    },
    getSortedByName() {
      if (!sortedByName) {
        sortedByName = entries.slice().sort((left, right) => tagCollator.compare(left.tag, right.tag));
      }
      return sortedByName;
    },
  };

  tagIndexCache.set(tags, index);
  return index;
}

export function matchTopTags(
  tagsOrIndex: readonly TagSummary[] | TagIndex,
  query: string,
  options: MatchTopTagsOptions = {},
): TagSummary[] {
  const limit = options.limit ?? 100;
  if (limit <= 0) return [];

  const index = Array.isArray(tagsOrIndex) ? getTagIndex(tagsOrIndex) : (tagsOrIndex as TagIndex);
  const needle = normalizeTagKey(query);
  const mode = options.mode ?? "includes";
  const excludeKeys = options.excludeKeys;
  const pool = options.sortByCount ? index.getSortedByCountFast() : index.entries;
  const out: TagSummary[] = [];

  for (let i = 0; i < pool.length; i += 1) {
    const item = pool[i]!;
    if (excludeKeys?.has(item.key)) continue;
    if (needle) {
      const matched = mode === "startsWith" ? item.key.startsWith(needle) : item.key.includes(needle);
      if (!matched) continue;
    }
    out.push(item.entry);
    if (out.length >= limit) break;
  }

  return out;
}
