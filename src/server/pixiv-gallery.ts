import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { resolveEffectiveProxy } from "./network-settings.js";

const execute = promisify(execFile);
type Cursor = Record<string, string>;
type Query = {
  mode: string; page: number; q?: string; period?: string; userId?: string;
  date?: string; from?: string; to?: string; sort?: string; lastId?: string; id?: string;
};
type Result = { rows: { id: string; original?: string }[]; nextId?: string; more: boolean; cursor?: Cursor };

async function readPage(query: Query, cursor: Cursor | undefined, dataDir: string): Promise<Result> {
  const python = process.env.RAVEN_PYTHON || (process.platform === "win32" ? "python" : "python3");
  const { proxyUrl } = await resolveEffectiveProxy(dataDir);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(path|systemroot|windir|appdata|localappdata|userprofile|home|temp|tmp|lang|xdg_cache_home|ssl_cert_file|requests_ca_bundle)$/i.test(name)));
  const task = execute(python, ["-B", "-P", "-X", "utf8", resolve("scripts/pixiv-gallery.py")],
    { env, windowsHide: true, timeout: 35000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" });
  task.child.stdin?.on("error", () => {}).end(JSON.stringify({ ...query, cursor, proxy: proxyUrl }));
  try {
    const { stdout } = await task;
    const result: Result = JSON.parse(stdout);
    if (!Array.isArray(result.rows)) throw new Error();
    return result;
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : null;
    if (code === "ENOENT" || code === 2) throw new Error("需要安装 Python 3.11+ 和 gallery-dl Python 包");
    if (code === 3) throw new Error("本机 gallery-dl 的 Pixiv 授权不可用，请重新授权");
    throw new Error("gallery-dl 获取 Pixiv 数据失败，请检查网络、授权或筛选条件");
  }
}

/** One instance per Raven service. Only gallery-dl handles its local authorization. */
export class PixivGallery {
  private readonly flag: string;
  private readonly originals = new Map<string, string>();
  private readonly cursors = new Map<string, Cursor>();
  private generation = 0;
  private running = 0;
  enabled: boolean;

  constructor(private dataDir: string, private fetchPage = readPage) {
    this.flag = join(dataDir, "pixiv-gallery-dl.enabled");
    this.enabled = existsSync(this.flag);
  }

  async connect(enabled: boolean) {
    if (enabled) {
      await this.load({ mode: "following", page: 1 });
      await writeFile(this.flag, "1\n", { mode: 0o600 });
    } else {
      await rm(this.flag, { force: true });
    }
    this.generation++;
    this.enabled = enabled;
    this.originals.clear();
    this.cursors.clear();
  }

  private async load(query: Query, cursor?: Cursor) {
    if (this.running >= 4) throw new Error("Pixiv 请求过多，请稍后重试");
    const generation = this.generation;
    this.running++;
    try {
      const result = await this.fetchPage(query, cursor, this.dataDir);
      if (generation !== this.generation) throw new Error("Pixiv 账号状态已变化，请刷新");
      return result;
    } finally {
      this.running--;
    }
  }

  async page(query: Query) {
    if (!this.enabled) throw new Error("尚未启用 gallery-dl");
    const keyed = query.mode === "favorites" || query.mode === "recommended" || query.mode === "discovery";
    const key = (page: number) => JSON.stringify([query.mode, query.q, page]);
    const cursor = keyed && query.page > 1 ? this.cursors.get(key(query.page)) : undefined;
    if (keyed && query.page > 1 && !cursor) throw new Error("请从第一组重新浏览");
    const result = await this.load(query, cursor);
    if (keyed) {
      if (result.cursor) this.cursors.set(key(query.page + 1), result.cursor);
      else this.cursors.delete(key(query.page + 1));
      while (this.cursors.size > 300) this.cursors.delete(this.cursors.keys().next().value!);
    }
    for (const row of result.rows) {
      if (row.original) this.originals.set(row.id, row.original);
    }
    while (this.originals.size > 2000) this.originals.delete(this.originals.keys().next().value!);
    return result;
  }

  async original(id: string) {
    if (!this.enabled) return;
    if (!this.originals.has(id)) await this.page({ mode: "detail", id, page: 1 });
    return this.originals.get(id);
  }
}
