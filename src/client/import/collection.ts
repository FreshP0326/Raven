import { classifyLink } from "../../server/links";
export type { LinkKind } from "../../server/links";
import type { ImportEntry } from "./types";

export type CollectionDraft =
  | { kind: "note" | "links"; text: string }
  | { kind: "edit"; text: string; name: string; id: string; profileId: string; version: string };


export function parseLinks(text: string) {
  const seen = new Set<string>();
  return text.split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(raw => {
    try {
      const url = new URL(raw);
      if (!/^https?:\/\//i.test(raw) || url.href.length > 2048 || url.username || url.password || /\s/.test(raw)) throw new Error();
      const duplicate = seen.has(url.href);
      seen.add(url.href);
      const kind = classifyLink(url);
      return { raw, url, kind, error: duplicate ? "重复" : "" };
    } catch {
      return { raw, error: "无效网址" } as const;
    }
  });
}

function safeName(value: string) {
  const name = Array.from(value.replace(/[\\/:*?"<>|]/g, "_").replace(/\p{Cc}/gu, " ").trim()).slice(0, 90).join("").replace(/[. ]+$/, "");
  return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name) ? "_" + name : name || "未命名";
}

let sequence = 0;
export function localEntry(file: File, sourceUrl?: string): ImportEntry {
  return { id: "collect-" + ++sequence, file, relativePath: file.name, sourceUrl };
}

export function noteEntry(title: string, text: string) {
  return localEntry(new File([text], safeName(title.trim() || text.trim().split("\n")[0]!) + ".txt", { type: "text/plain" }));
}
