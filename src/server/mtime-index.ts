import { readStableJson } from "./stable-json.js";

export interface MtimeIndex {
  all: number;
  maximum: number;
  entries: Array<[string, number]>;
}

// Return only changes so a large mtime.json never needs to be cloned onto the HTTP thread.
export async function readMtimeIndex(path: string, after: number): Promise<MtimeIndex | null> {
  const result = await readStableJson<Record<string, number>>(path);
  if (result.state !== "ok" || !result.value) return null;
  const entries: Array<[string, number]> = [];
  let maximum = 0;
  for (const [id, raw] of Object.entries(result.value)) {
    if (id === "all") continue;
    const value = Number(raw);
    if (!Number.isFinite(value)) continue;
    maximum = Math.max(maximum, value);
    if (value > after) entries.push([id, value]);
  }
  entries.sort((left, right) => left[1] - right[1]);
  return { all: Number(result.value.all) || 0, maximum, entries };
}
