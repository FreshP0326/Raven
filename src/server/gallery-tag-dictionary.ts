import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import Database from "better-sqlite3";
import { networkFetch } from "./network-settings.js";

// ffdkj Danbooru Tag Chinese-English Translation Table (MIT).
const revision = "df1c4285c27aa3aa19589643143adda071adeda0";
const digest = "7e5144aa58ae2c63a7822ca99f088f009f46d3d2b3a2a75b4fc425d462439f53";
const url = `https://raw.githubusercontent.com/ffdkj/ffdkj-Danbooru_Tag-Chinese-English-Translation-Table/${revision}/tag.sqlite`;
const valid = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex") === digest;

export interface TagMatch {
  tag: string;
  translation: string | null;
  count: number | null;
}

export async function getTagDictionaryStatus(dataDir: string): Promise<{ installed: boolean; sizeBytes: number }> {
  const file = join(dataDir, `gallery-tags-${revision}.sqlite`);
  try {
    const info = await stat(file);
    return { installed: info.isFile() && info.size > 0, sizeBytes: info.isFile() ? info.size : 0 };
  } catch {
    return { installed: false, sizeBytes: 0 };
  }
}

async function load(dataDir: string) {
  const file = join(dataDir, `gallery-tags-${revision}.sqlite`);
  if (!(await readFile(file).then(valid, () => false))) {
    const response = await networkFetch(url, { redirect: "error" }, dataDir, 60000);
    if (!response.ok || !response.body) throw new Error("词典下载失败");
    const chunks: Buffer[] = [];
    let size = 0;
    const reader = response.body.getReader();
    for (;;) {
      const { value: chunk, done } = await reader.read();
      if (done) break;
      size += chunk.length;
      if (size > 25378816) {
        await reader.cancel();
        throw new Error("词典大小异常");
      }
      chunks.push(Buffer.from(chunk));
    }
    const bytes = Buffer.concat(chunks);
    if (!valid(bytes)) throw new Error("词典校验失败");
    await mkdir(dataDir, { recursive: true });
    const temp = file + "." + randomUUID();
    try {
      await writeFile(temp, bytes);
      await rename(temp, file);
    } finally {
      await rm(temp, { force: true });
    }
  }
  // The pinned digest covers the complete database, including schema and indexes.
  return new Database(file, { readonly: true });
}

export function createTagDictionary(dataDir: string) {
  let loading: Promise<Database.Database> | undefined;
  let database: Database.Database | undefined;
  let retryAfter = 0;
  return {
    async search(term: string) {
      if (Date.now() < retryAfter) throw new Error("词典暂不可用");
      loading ??= load(dataDir).catch((error: unknown) => {
        loading = undefined;
        retryAfter = Date.now() + 60000;
        throw error;
      });
      database = await loading;
      const prefix = term.toLowerCase();
      const chinese = /\p{Script=Han}/u.test(prefix);
      const where = chinese ? "instr(cn_name, @prefix) > 0" : "name >= @prefix AND name < @upper";
      return database.prepare<Record<string, string>, TagMatch>(`
        SELECT name AS tag, nullif(trim(cn_name), '') AS translation, post_count AS count
        FROM tags WHERE ${where}
        ORDER BY (name = @prefix OR cn_name = @prefix) DESC, post_count DESC LIMIT 10
      `).all({ prefix, upper: prefix + "\u{10ffff}" });
    },
    async translateMany(tags: string[]) {
      if (Date.now() < retryAfter) return new Map<string, string>();
      loading ??= load(dataDir).catch((error: unknown) => {
        loading = undefined;
        retryAfter = Date.now() + 60000;
        throw error;
      });
      database = await loading;
      const statement = database.prepare<[string], { cn_name: string | null }>(
        "SELECT cn_name FROM tags WHERE name = ?",
      );
      return new Map(
        tags.flatMap((tag) => {
          const key = tag.toLowerCase().replaceAll(" ", "_");
          const translation = statement.get(key)?.cn_name?.trim();
          return translation ? [[tag, translation] as const] : [];
        }),
      );
    },
    translate(tag: string) {
      return database?.prepare<[string], { cn_name: string | null }>("SELECT cn_name FROM tags WHERE name = ?")
        .get(tag.toLowerCase().replaceAll(" ", "_"))?.cn_name?.trim() || null;
    },
    async close() {
      (await loading?.catch(() => undefined))?.close();
    },
  };
}
