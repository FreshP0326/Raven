import { readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { mkdir } from "node:fs/promises";
import { Worker } from "node:worker_threads";
import type { EagleFolder } from "./types.js";
import { ViewerDatabase } from "./db.js";

interface StoredLibrarySnapshot {
  revision: string;
  folders: EagleFolder[];
}

function findFolder(folders: EagleFolder[], id: string): EagleFolder | null {
  for (const folder of folders) {
    if (folder.id === id) return folder;
    const child = findFolder(folder.children ?? [], id);
    if (child) return child;
  }
  return null;
}

export class LibrarySnapshotService {
  private snapshot: StoredLibrarySnapshot | null = null;
  private loading: { promise: Promise<StoredLibrarySnapshot> } | null = null;

  constructor(private readonly db: ViewerDatabase, private readonly path: string) {}

  async get(rootFolderId?: string, waitForFresh = true): Promise<{ revision: string; folders: EagleFolder[] }> {
    const snapshot = await this.getFullSnapshot(waitForFresh);
    if (!rootFolderId) return snapshot;
    const root = findFolder(snapshot.folders, rootFolderId);
    return { revision: `${snapshot.revision}:${rootFolderId}`, folders: root ? [root] : [] };
  }

  private async getFullSnapshot(waitForFresh: boolean): Promise<StoredLibrarySnapshot> {
    let attempts = 0;
    while (true) {
      const revision = this.db.getFolderSnapshotRevision();
      if (this.snapshot?.revision === revision) return this.snapshot;
      if (!this.loading) {
        const promise = this.loadOrBuild(revision).then((snapshot) => {
          if (this.db.getFolderSnapshotRevision() === snapshot.revision) this.snapshot = snapshot;
          return snapshot;
        }).finally(() => {
          if (this.loading?.promise === promise) this.loading = null;
        });
        this.loading = { promise };
      }
      const loading = this.loading.promise;
      if (this.snapshot && !waitForFresh) {
        // Keep browsing responsive while updated counts are computed off-thread.
        void loading.catch(() => undefined);
        return this.snapshot;
      }
      const snapshot = await loading;
      if (!waitForFresh || snapshot.revision === this.db.getFolderSnapshotRevision()) return snapshot;
      if (++attempts >= 5) throw new Error("素材库文件夹变化过于频繁，请稍后重试");
    }
  }

  private async loadOrBuild(revision: string): Promise<StoredLibrarySnapshot> {
    try {
      const parsed = JSON.parse(await readFile(this.path, "utf8")) as Partial<StoredLibrarySnapshot>;
      if (parsed.revision === revision && Array.isArray(parsed.folders)) {
        return { revision, folders: parsed.folders };
      }
    } catch {
      // Missing or damaged snapshots are rebuilt from SQLite.
    }
    const snapshot = process.env.VITEST
      ? { revision, folders: this.db.getFolderTree() }
      : await this.buildInWorker();
    await mkdir(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(snapshot));
    await rename(temporary, this.path);
    return snapshot;
  }

  private buildInWorker(): Promise<StoredLibrarySnapshot> {
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL("./library-snapshot-worker.js", import.meta.url), {
        workerData: { databasePath: this.db.path },
      });
      let snapshot: StoredLibrarySnapshot | undefined;
      worker.once("message", (result: StoredLibrarySnapshot) => { snapshot = result; });
      worker.once("error", reject);
      worker.once("exit", (code) => {
        if (code === 0 && snapshot) resolve(snapshot);
        else reject(new Error(`Folder snapshot worker exited with code ${code}`));
      });
    });
  }
}
