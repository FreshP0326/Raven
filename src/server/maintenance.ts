import { copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import Database from "better-sqlite3";
import type { ViewerDatabase } from "./db.js";

export interface IndexBackup {
  fileName: string;
  size: number;
  createdAt: number;
  kind: "manual" | "safety";
}

interface RestoreMarker {
  fileName: string;
  safetyFileName: string;
  createdAt: number;
}

const backupNamePattern = /^(?:raven|eagle)-index-\d{8}-\d{6}-\d{3}-(manual|safety)\.sqlite$/;

function timestamp(date = new Date()): string {
  const pad = (value: number, width = 2): string => value.toString().padStart(width, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}-${pad(date.getMilliseconds(), 3)}`;
}

function validateDatabase(path: string): void {
  const database = new Database(path, { readonly: true, fileMustExist: true });
  try {
    const quickCheck = database.prepare("PRAGMA quick_check").pluck().get() as string | undefined;
    if (quickCheck !== "ok") throw new Error(`数据库完整性检查失败：${quickCheck ?? "unknown"}`);
    const tables = database.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view')").pluck().all() as string[];
    for (const required of ["items", "folders", "meta"]) {
      if (!tables.includes(required)) throw new Error(`备份缺少必要数据表：${required}`);
    }
    const itemColumns = database.prepare("PRAGMA table_info(items)").all() as Array<{ name: string }>;
    for (const required of ["id", "name", "ext", "is_deleted"]) {
      if (!itemColumns.some((column) => column.name === required)) throw new Error(`备份格式不兼容：items.${required}`);
    }
  } finally {
    database.close();
  }
}

export class IndexBackupService {
  readonly markerPath: string;
  readonly pendingPath: string;

  constructor(
    private readonly db: ViewerDatabase,
    readonly databasePath: string,
    readonly backupDir: string,
    dataDir: string,
  ) {
    this.markerPath = join(dataDir, "restore.pending.json");
    this.pendingPath = `${databasePath}.restore.pending`;
  }

  async list(): Promise<IndexBackup[]> {
    await mkdir(this.backupDir, { recursive: true });
    const entries = await readdir(this.backupDir, { withFileTypes: true });
    const backups: IndexBackup[] = [];
    for (const entry of entries) {
      const match = backupNamePattern.exec(entry.name);
      if (!entry.isFile() || !match) continue;
      const info = await stat(join(this.backupDir, entry.name));
      backups.push({
        fileName: entry.name,
        size: info.size,
        createdAt: info.mtimeMs,
        kind: match[1] as IndexBackup["kind"],
      });
    }
    return backups.sort((left, right) => right.createdAt - left.createdAt);
  }

  async create(kind: IndexBackup["kind"] = "manual"): Promise<IndexBackup> {
    await mkdir(this.backupDir, { recursive: true });
    const fileName = `raven-index-${timestamp()}-${kind}.sqlite`;
    const destination = join(this.backupDir, fileName);
    const temporary = `${destination}.tmp`;
    await rm(temporary, { force: true });
    await this.db.backupTo(temporary);
    validateDatabase(temporary);
    await rename(temporary, destination);
    await this.prune();
    const info = await stat(destination);
    return { fileName, size: info.size, createdAt: info.mtimeMs, kind };
  }

  async stageRestore(fileName: string): Promise<{ safetyBackup: IndexBackup }> {
    const source = this.resolveBackup(fileName);
    validateDatabase(source);
    const safetyBackup = await this.create("safety");
    await rm(this.pendingPath, { force: true });
    await copyFile(source, this.pendingPath);
    validateDatabase(this.pendingPath);
    const marker: RestoreMarker = { fileName, safetyFileName: safetyBackup.fileName, createdAt: Date.now() };
    await writeFile(this.markerPath, JSON.stringify(marker), "utf8");
    return { safetyBackup };
  }

  private resolveBackup(fileName: string): string {
    if (basename(fileName) !== fileName || !backupNamePattern.test(fileName)) throw new Error("非法备份文件名");
    const path = resolve(this.backupDir, fileName);
    if (!path.startsWith(`${resolve(this.backupDir)}\\`) && !path.startsWith(`${resolve(this.backupDir)}/`)) throw new Error("备份路径超出允许范围");
    return path;
  }

  private async prune(): Promise<void> {
    const backups = await this.list();
    const manual = backups.filter((backup) => backup.kind === "manual").slice(20);
    const safety = backups.filter((backup) => backup.kind === "safety").slice(5);
    await Promise.all([...manual, ...safety].map((backup) => rm(join(this.backupDir, backup.fileName), { force: true })));
  }
}

export async function applyPendingRestore(databasePath: string, backupDir: string, dataDir: string): Promise<"none" | "restored" | "rolled-back"> {
  const markerPath = join(dataDir, "restore.pending.json");
  const pendingPath = `${databasePath}.restore.pending`;
  let marker: RestoreMarker;
  try {
    marker = JSON.parse(await readFile(markerPath, "utf8")) as RestoreMarker;
  } catch {
    return "none";
  }

  let source = pendingPath;
  let result: "restored" | "rolled-back" = "restored";
  try {
    validateDatabase(source);
  } catch {
    source = join(backupDir, marker.safetyFileName);
    validateDatabase(source);
    result = "rolled-back";
  }

  await rm(`${databasePath}-wal`, { force: true });
  await rm(`${databasePath}-shm`, { force: true });
  await copyFile(source, databasePath);
  validateDatabase(databasePath);
  await rm(pendingPath, { force: true });
  await rm(markerPath, { force: true });
  return result;
}
