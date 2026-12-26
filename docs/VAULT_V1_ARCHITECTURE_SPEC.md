# Vault-V1 图库存储架构详细设计规范（v8.0 · 终审定稿版）

> **定位**：抛弃 Eagle `.library` 格式束缚的原生高性能图库存储引擎规范，同时在应用层提供 **Eagle 旧库 ↔ Vault-V1 新库运行期切换设置**。
> **目标规模**：基准 **10 万张素材 / ~1 TB**，平滑扩展至 **50 万张素材 / ~5 TB**。
> **运行时门禁**：Node `>= 24.0.0`（Phase 1 合入 `package.json#engines.node` 并做启动硬校验）+ `better-sqlite3` 12.x + `sharp` + `child_process.fork()` + `worker_threads`。**不依赖 `better-sqlite3` 不存在的 `progress_handler`/`interrupt` 或已废弃的 `PRAGMA temp_store_directory`**。
> **明确边界（Non-Goals）**：
> - **不支持** OneDrive / Syncthing / 坚果云 / SMB / NFS 多机并发直连权威 SQLite；多端访问经由“单机常驻服务进程 + HTTP API”。
> - **不支持**同一时刻由多个独立进程挂载同一 Vault（含独立只读进程与独立外部备份进程；外部备份固定运行于当前已挂载的唯一宿主进程内）。
> - **V1 不做**自研二进制 Packfile 容器、硬链接迁移（`--link`）或硬链接导出。

---

## 0. 模块边界、严格 DAG、生命周期状态机与 Eagle↔Vault 切换

### 0.1 四子系统与严格 DAG（零循环依赖）

依赖方向严格单向：**`HTTP Routes / CLI / LibrarySwitcher` → `VaultApplicationService` → `S2 / S3 / S4` → `S1`**。
`S1.VaultWriterGateway` 保持 **Schema 无关**：仅独占管理串行写队列、单事务分片上限、双信号 WAL 背压与维护调度，由 S2/S4 注入类型化 `WriteCommand<T>` 执行 SQL，杜绝 S1↔S2 循环依赖。离线迁移 CLI（`S4`）在目标 Vault 未被服务挂载时获取 `VaultOwnerLock`，并**复用同一套 S1 `VaultWriterGateway` 与 S2 `ObjectStore`**，绝不旁路直写。

| 子系统 | 窄端口接口 | 独占守卫的核心不变量 |
| :--- | :--- | :--- |
| **S1. 基础所有权与调度层** | `PortabilityFs` · `VaultOwnerLock` · `ObjectLeaseManager` · `VaultWriterGateway` | 平台显式耐久原语；OS 内核单进程独占锁（永不运行期自动删锁）；主进程集中管理的全局字典序租约与 `DeleteBarrier`；单写队列、≤500 条/事务切片与双信号 WAL 背压 |
| **S2. 内容、容灾与审计内核** | `ObjectStore` · `ProtectionCatalog` · `RecoveryCoordinator` · `VaultAuditService` | `library.db` 强约束 DDL；因果发布不变量；`protectionWriteMutex` 串行保护 5 态快照与异盘备份；影响 GC/轮换安全性的保护真相可确定性自愈；恢复日志 × 磁盘事实双判与全量对账审计 |
| **S3. 可抢占检索与色彩引擎** | `VaultReadPool`（`child_process.fork()` 进程池）· `ColorScanWorker` · `color-core.ts` · `VaultCursor` | 主线程零阻塞；OS `SIGKILL` 强制超时中止与 WAL 释放；统一 NFKC 检索代数（零 `name_bigrams`）；单快照 `O(Δ)` 增量色彩索引与零漂移共享色彩真值 |
| **S4. 派生层与离线迁移 CLI** | `VaultDerivedPipeline` · `eagle-to-vault` CLI | `derived/` 可丢弃重建且与 GC 联动清理；独立断点缓存库与目标库主键权威对账；仅 `--copy` / 真 CoW |

### 0.2 Eagle 旧库 ↔ Vault-V1 新库双向切换设置与全仓库隔离门禁

- **双引擎配置注册表（`AppData/libraries.json`）**：每条档案记录 `{ id, name, kind: 'eagle' | 'vault-v1', canonicalPath, vaultId?, maxKnownEpoch?, lastOpenedAt }`；注册/打开目录自动探测（含 `vault.json` 判 `vault-v1`，含 `metadata.json` 判 `eagle`，两者共存拒绝挂载）。
- **运行期切换线性化序**：`LibraryEngineManager` 仅持有一个活跃 `LibraryEngineAdapter`（`EagleLegacyAdapter` 或 `VaultApplicationService`），提供 `GET /api/libraries`、`POST /api/libraries/create-vault`、`POST /api/libraries/register`、`POST /api/libraries/switch` 及前端设置页切换/迁移向导。切换离场若当前为 Vault，必须先执行完整 **Safe Eject（§4.2，含 `stopAllDbClientsAndJoin()`）** 释放全部句柄与 `.vault-owner.db` 后，才挂载目标 Eagle 或 Vault 库。
- **Phase 1 即交付的全仓库静态隔离门禁**：CI 静态 AST/import 检测覆盖**所有非 `src/server/vault/` 下的模块**（含 `db.ts`、`media.ts`、`import-service.ts`、`similarity-cleanup.ts`、`maintenance.ts`、`library-snapshot-worker.ts`、`preview-renderers.ts` 等），强制禁止直接导入 `src/server/vault/internal/*` 或直接以 `better-sqlite3` 打开 `.vault` / `library.db`。

### 0.3 统一 6 态生命周期状态机、`VaultApplicationService` 契约与所有权矩阵

**统一生命周期互斥状态机**（彻底消除恢复、弹出、挂载之间的状态交接歧义）：
`UNMOUNTED → MOUNTING → RUNNING`；仅 `RUNNING` 允许原子转入互斥维护态 **`RESTORING`** 或 **`EJECTING`**（两者第一步均原子关闭 Admission Gate 拒收新请求并返回 `503`）：
- `RUNNING → RESTORING` → 校验成功/自动回滚后回到 `RUNNING`；若不可自动恢复（如回滚亦失败）转入 `EJECTING_FAILED`；
- `RUNNING → EJECTING` → 步骤 1–2 失败可安全回滚 `RUNNING`；步骤 3（开始关闭子进程/连接）后全通转 `UNMOUNTED`，任一步超时/失败锁死为 **`EJECTING_FAILED`**；
- **`EJECTING_FAILED` 唯一退出路径**：调用 `forceCloseAndRemount()`（强清残余句柄/子进程并释放锁，或重启宿主进程）回归 `UNMOUNTED`，随后由标准 `mount()` 走完整启动崩溃恢复（§4.4）。

```ts
export type VaultLifecycleState =
  | 'UNMOUNTED' | 'MOUNTING' | 'RUNNING' | 'RESTORING' | 'EJECTING' | 'EJECTING_FAILED';

export interface VaultHealthSnapshot {
  lifecycleState: VaultLifecycleState;
  walState: 'NORMAL' | 'PRESSURED' | 'REJECTING';
  protectionState: 'HEALTHY' | 'REBUILDING' | 'FAIL_CLOSED';
  activeReaders: number;
  committedColorRev: number;     // Writer 提交后回传主进程的单调最新 color_revision
  colorWorkerAppliedRev: number;
}

export interface VaultApplicationService {
  // 生命周期与控制面
  mount(vaultPath: string): Promise<VaultMountInfo>;
  safeEject(timeoutMs?: number): Promise<SafeEjectResult>;
  forceCloseAndRemount(vaultPath: string): Promise<VaultMountInfo>;
  getHealth(): VaultHealthSnapshot;

  // 只读检索与受控媒体流（全经 VaultReadPool，主进程代持 ReadLease）
  searchAssets(query: VaultSearchQuery): Promise<VaultPage<AssetSummary, VaultCursor>>;
  getAssetDetail(assetUid: string): Promise<AssetDetail | null>;
  getFolderTree(): Promise<FolderTreeNode[]>;
  openMediaStream(req: MediaAccessRequest): Promise<LeasedMediaStream>;

  // 写入与导入（importFile 为 30 天 requestKey 幂等；其余变更遵循业务幂等/at-least-once）
  importFile(cmd: ImportFileCommand): Promise<ImportResult>;             // P1
  mutateAssets(cmd: AssetMutationCommand): Promise<MutationResult>;      // P0（单条）/ P1（<=500）
  mutateFolders(cmd: FolderMutationCommand): Promise<MutationResult>;    // P0
  mutateTags(cmd: TagMutationCommand): Promise<MutationResult>;          // P0
  mutateWorkspace(cmd: WorkspaceMutationCommand): Promise<void>;         // P0

  // 容灾、备份、清理与审计
  createSnapshot(kind: 'manual' | 'scheduled'): Promise<SnapshotRecord>;
  restoreSnapshot(snapshotId: string): Promise<RestoreResult>;
  runExternalBackup(targetDir: string, opts?: { deepVerify?: boolean }): Promise<BackupResult>;
  runGcCycle(budget?: { maxObjects?: number }): Promise<GcReport>;
  runAudit(opts?: { verifyObjectHashes?: boolean; repairCounts?: boolean }): Promise<AuditReport>;
}
```

| 操作域 | 谁开/提交 DB 事务 | 互斥锁 / 对象租约（统一在主进程） | 错误码约定 |
| :--- | :--- | :--- | :--- |
| 检索 / 色彩查询 | `VaultReadPool` 只读子进程 `BEGIN ... COMMIT` | 无文件租约；主进程协调 `committedColorRev` | `429` 队满 / `504` 超时已 SIGKILL / `503` 维护或预热 |
| 媒体流 / 派生读取 | 仅验权（`VaultReadPool`） | `VaultApplicationService` 持 `ReadLease` 至流关闭 | `403` / `404` / `503` |
| 两阶段导入 | `ObjectStore` 阶段 1 → `VaultWriterGateway` 阶段 2 | `ObjectStore` 持 `PublishLease` 至 Writer `COMMIT` | `409` / `507` 空间不足 / `503` REJECTING |
| 快照 / 备份 / 轮换 | `ProtectionCatalog` 写 `protection.db` | **`protectionWriteMutex` 串行** + 快照持 `DeleteBarrier` + 备份复制持 `ReadLease` | `503` 维护中 / `409` 状态冲突 |
| 恢复 / 安全弹出 | `RecoveryCoordinator` 统一调用 `stopAllDbClientsAndJoin()` | 生命周期态切至 `RESTORING`/`EJECTING` + `protectionWriteMutex` | `503` / `409` |
| GC 物理删对象 | `VaultWriterGateway` 标记 `deleting` 与删行 | `ObjectStore.gc` 持 `DeleteLease` 全程包裹 | 静默退避；保护异常 fail-closed |

---

## 1. 物理布局、容量预算、平台耐久契约与 OS 排他锁

### 1.1 物理目录布局（固定 4096 桶，永不迁桶）与容量预算

```text
MyLibrary.vault/                           # 经“安全弹出”后可整目录跨平台搬迁
├── vault.json                             # [静态只读探针] 永不修改: {"format":"vault-v1"}
├── .vault-owner.db                        # [OS 排他锁] 非 WAL、永不运行期自动删锁重建
├── library.db                             # [唯一权威源] SQLite (WAL + synchronous=FULL)
├── objects/ab/c/<sha256_hex>              # [不可变 CAS] 固定 4096 桶，纯 64 位小写 hex 无扩展名
├── staging/
│   ├── publish-<sha256>-<opId>.tmp        # [同卷发布暂存] 文件已 fsync；启动重放兜底
│   ├── old-library-<restoreId>.db         # [仅恢复期间] 旧库完整保留直至新库校验通过
│   ├── library.db.restoring               # [仅恢复期间] 已校验新库副本（零旁路 wal/shm）
│   ├── recovery-state.json                # [耐久恢复日志] 含 schemaVersion 与 sha256
│   ├── migration-state.sqlite             # [离线迁移断点缓存] 启动清理白名单排除
│   └── quarantine/<ts>_<name>             # [损坏隔离区] 保留 7 天由 P2 清理
├── derived/                               # [可丢弃派生层] 损坏/缺失可全量重建，备份排除
│   ├── thumbs/ab/c/<sha256>_v1_480.webp
│   └── cache/                             # LRU 裁剪
├── tmp/                                   # [库内临时目录] 注入读写子进程 TMP/TEMP/SQLITE_TMPDIR
└── exports/                               # [单向脱敏导出] 白名单 JSONL

本机 AppData/（设备级状态，绝不随 library.db 恢复回滚）
├── libraries.json                         # 双引擎注册表 (id, kind: eagle|vault-v1, canonicalPath, vaultId, maxKnownEpoch)
├── settings.json
└── backups/<vaultId>/
    ├── protection.db                      # [可自愈安全保护索引]
    ├── snap-<id>.db                       # 本地快照（先于 .meta.json 落盘，删除时后于 .meta.json）
    ├── snap-<id>.meta.json                # 冻结 Schema，含 sha256
    └── external-running/<backupId>.json   # 冻结 Schema，含 mountSessionId 与 sha256
```

**规模与容量预算模型（10 万 → 50 万素材 / 1–5 TB）**：

| 资源项 | 10 万素材（~1 TB） | 50 万素材（~5 TB） | 强制空间预检门禁 |
| :--- | :---: | :---: | :--- |
| 每桶对象数（4096 桶） | ~24 文件/桶 | ~122 文件/桶（NTFS/ext4/APFS B 树均无退化） | 首日固定 4096 桶 |
| `library.db` 体积 | ~85 MB | ~420 MB（含 FTS5 约 ~600 MB 峰值） | `staging` 写入要求所在卷剩余 `> 2 GiB` |
| 本地快照（默认保留 7 份） | ~600 MB | ~3.0–4.2 GB（仅库副本，不复制对象） | 快照卷预检 `>= library.db * 2.5 + 1 GiB` |
| `derived/thumbs` + `cache` | ~3–6 GB | ~15–30 GB（`cache` 按配额 LRU 上限裁剪） | 可随时清空重建，不阻塞核心写入 |
| 异盘全量目标空间 | `objects + library.db`（~1 TB） | `objects + library.db`（~5 TB） | 异盘备份启动预检目标卷剩余 `>= deltaObjectsBytes + library.db * 2.5 + 1 GiB` |

### 1.2 `PortabilityFs` 耐久原语与诚实故障模型（Platform Durability Envelope）

`src/server/vault/internal/portability-fs.ts` 提供 4 个可测试原语，**禁止静默吞错**：
1. `durableWriteFile(targetPath, data)`：同目录写 `.tmp` → `fh.sync()` → `fh.close()` → `rename` → `syncParentDir(dirname(targetPath))`；
2. `durableRename(srcPath, dstPath)`：源已 `fsync` 后执行同卷 `rename`（Windows 目标若为只读 `0o444` 需先显式 `chmod 0o666`）→ `syncParentDir(dirname(dstPath))`（跨目录改名则先后同步 `dirname(dstPath)` 与 `dirname(srcPath)`）；
3. `durableUnlink(targetPath)`：Windows 只读文件先 `chmod 0o666` → `unlink` → `syncParentDir(dirname(targetPath))`；
4. `durableReplaceDatabase(oldDbPath, backupPath, newDbPath)`：前置断言无活跃 SQLite 连接且无非空 `-wal`/`-shm`，按“旧库改名保留 → 新库就位”两步执行 `durableRename`。

**`syncParentDir(dir)` 精确平台语义与诚实边界**：
- **POSIX（Linux / macOS）**：`open(dir, O_RDONLY)` → `fsync(dirFd)` → `close(dirFd)`；任一非 `EINVAL/EROFS` 错误向上抛出，不降级。在存储设备诚实响应 flush 前提下，覆盖进程崩溃与主机突然断电。
- **Windows（NTFS / ReFS，非特权标准 Node.js）**：Win32 非管理员进程无法对目录句柄调用 `FlushFileBuffers`；`syncParentDir` 显式记为 no-op（仅记录平台能力标志 `dirSyncSupported: false`，绝不伪称等价 POSIX `fsync(dir)`）。
  - **进程崩溃 / SIGKILL / OOM**：文件载荷经 `FlushFileBuffers(fd)` 落盘、`library.db` 经 `synchronous=FULL` 落盘，OS 文件系统缓存与 NTFS 日志在进程崩溃后保留，具备完整崩溃一致性。
  - **主机瞬时硬件断电**：存在有界的 NTFS 元数据日志提交窗口（不能宣称零窗口）。系统提供两层显式防线：① 若断电导致 `rename` 回退而 `staging/publish-<sha256>-*` 仍幸存，启动阶段 ④ 自动核验并补完发布；② 若极端断电导致 `blobs` 已提交而临时名与目标名均不可见，审计/访问立即 **fail-closed 显式报错**列出缺失 `asset_uid`，绝不静默掩盖。

### 1.3 OS 排他锁（`.vault-owner.db`）、路径门禁与四层身份

1. **永不运行期自动删锁**：`.vault-owner.db` 由 `VaultOwnerLock` 模块级单例打开，禁止进连接池或同进程二次打开。挂载执行 `PRAGMA journal_mode = DELETE; PRAGMA locking_mode = EXCLUSIVE; PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE; ... COMMIT;` 并断言 `locking_mode === 'exclusive'`（充分证明由双独立进程争抢返回 `SQLITE_BUSY` 的集成测试守卫）。
2. 遇 `SQLITE_BUSY` 立即拒挂（`VAULT_ALREADY_MOUNTED`）；遇 `SQLITE_CORRUPT`/`SQLITE_NOTADB` **严禁运行期自动 `unlink` 重建（杜绝 POSIX inode 替换双活脑裂）**，直接 fail-closed 返回 `VAULT_OWNER_LOCK_CORRUPT`，须确认无活跃服务后执行离线 CLI `vault repair-owner-lock --confirm-offline`。
3. **路径与介质门禁**：冻结 `canonicalVaultRoot = realpath(path)`，拒绝越界 symlink/junction/reparse point、UNC、Windows `DRIVE_REMOTE` 映射盘、POSIX 网络挂载及云同步目录。
4. **四层身份与移动/克隆分叉**：`vault_id`（永久 UUID）、`vault_epoch`（恢复/克隆严格递增）、`incarnation_id`（初始化/恢复/克隆新 UUIDv4）、`mount_session_id` + `mount_generation`（每次挂载唯一 UUID + 进程内递增，全异步消息强校验）。`vault_id` 命中 `libraries.json` 但 `canonicalPath` 不同时暂停挂载，强制用户二选一：① 已移动（更新路径）；② 克隆分叉（新 `vault_id` + 新 `incarnation_id` + `vault_epoch+1` + 暂停分享 + 新建空 `protection.db`）。

---

## 2. 权威数据库 DDL、保护库 DDL 与冻结耐久 Schema

### 2.1 `meta` 键与版本演进

- 必写键：`schema_version('1')`、`min_reader_version('1')`、`vault_id`、`incarnation_id`、`vault_epoch('1')`、`hash_algorithm('sha256')`、`mutation_seq('0')`、`content_revision('0')`、`folder_revision('0')`、`color_revision('0')`、`fts_version('1')`、`search_norm_version('nfkc-lower-v1')`、`palette_algo_version('1')`、`phash_algo_version('2')`、`thumbs_audit_pending('0')`。
- `app_schema_version < min_reader_version` 拒绝打开；正向升级前生成 `pre_upgrade` 快照。
- **`fts_version` 零混存原子升级**：建新表 `assets_fts_next` → P2 切片（5,000 行/批）顺序填充并记录游标 `fts_rebuild_cursor`（期间正常 Writer 对 `rowid <= cursor` 双写 `assets_fts` 与 `assets_fts_next`）→ 追平后在**单次 `BEGIN IMMEDIATE` 事务**执行 `DROP TABLE assets_fts; ALTER TABLE assets_fts_next RENAME TO assets_fts; UPDATE meta SET value=:newVer WHERE key='fts_version';`（中途崩溃丢弃 `assets_fts_next` 即可重来，全程无新旧词条混存、无漏写）。

### 2.2 权威库完整 DDL（`library.db`）

```sql
-- 临时文件隔离（Windows + POSIX 双实效）：
--   VaultReadPool 以独立 child_process.fork() OS 子进程运行，独立注入 { SQLITE_TMPDIR, TMP, TEMP: <vault>/tmp/ }，
--   确保大查询排序与 TEMP 表绝不污染宿主进程与系统盘；
--   VaultWriterGateway 仅执行受限于 <=500 条 / <=64 MiB 的短切片事务，设 PRAGMA temp_store=MEMORY（零系统盘落盘）。
-- Writer 连接：PRAGMA journal_mode=WAL; synchronous=FULL; foreign_keys=ON; busy_timeout=5000; cache_size=-64000; temp_store=MEMORY; mmap_size=268435456;
-- Read 连接（new Database(path, { readonly: true })，禁止 query_only=ON！允许私有 TEMP 表 _color_hits）：
--   PRAGMA busy_timeout=5000; cache_size=-32000; temp_store=FILE; mmap_size=268435456;
--   初始化一次：CREATE TEMP TABLE IF NOT EXISTS _color_hits (blob_id INTEGER PRIMARY KEY);

CREATE TABLE meta (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE blobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,       -- 禁止 rowid 复用
  content_hash TEXT NOT NULL UNIQUE
    CHECK(length(content_hash) = 64 AND content_hash NOT GLOB '*[^0-9a-f]*'),
  size INTEGER NOT NULL CHECK(size >= 0),
  detected_mime TEXT NOT NULL DEFAULT '',
  canonical_ext TEXT NOT NULL DEFAULT '',
  width INTEGER NOT NULL DEFAULT 0 CHECK(width >= 0),
  height INTEGER NOT NULL DEFAULT 0 CHECK(height >= 0),
  aspect_ratio REAL NOT NULL DEFAULT 1.0 CHECK(aspect_ratio > 0),
  shape_bucket INTEGER NOT NULL DEFAULT 0 CHECK(shape_bucket >= 0),
  duration_ms INTEGER NOT NULL DEFAULT 0 CHECK(duration_ms >= 0),
  palette_version INTEGER NOT NULL DEFAULT 0 CHECK(palette_version >= 0),
  color_updated_rev INTEGER NOT NULL DEFAULT 0 CHECK(color_updated_rev >= 0),
  palettes_json TEXT NOT NULL DEFAULT '[]',
  palette_primary_css TEXT,
  palette_presence INTEGER NOT NULL DEFAULT 0 CHECK(palette_presence >= 0),
  palette0_rgb INTEGER, palette0_ratio REAL, palette0_l REAL, palette0_a REAL, palette0_b REAL,
  palette1_rgb INTEGER, palette1_ratio REAL, palette1_l REAL, palette1_a REAL, palette1_b REAL,
  phash_version INTEGER NOT NULL DEFAULT 0 CHECK(phash_version >= 0),
  phash_hi INTEGER, phash_lo INTEGER,
  thumb_version INTEGER NOT NULL DEFAULT 0 CHECK(thumb_version >= 0),
  verified_at INTEGER NOT NULL DEFAULT 0 CHECK(verified_at >= 0),
  file_stat_sig TEXT NOT NULL DEFAULT '',
  ref_count INTEGER NOT NULL DEFAULT 1 CHECK(ref_count >= 0),
  created_seq INTEGER NOT NULL CHECK(created_seq >= 0),
  unreferenced_seq INTEGER,
  gc_state TEXT NOT NULL DEFAULT 'live' CHECK(gc_state IN ('live', 'pending_gc', 'deleting')),
  gc_generation INTEGER NOT NULL DEFAULT 0 CHECK(gc_generation >= 0),
  gc_marked_at INTEGER,
  gc_retry_count INTEGER NOT NULL DEFAULT 0 CHECK(gc_retry_count >= 0),
  gc_next_retry_at INTEGER NOT NULL DEFAULT 0 CHECK(gc_next_retry_at >= 0),
  gc_last_error TEXT,
  created_at INTEGER NOT NULL CHECK(created_at >= 0),
  CHECK(gc_state <> 'deleting' OR gc_generation > 0),
  CHECK(
    (gc_state = 'live' AND ref_count > 0 AND unreferenced_seq IS NULL AND gc_marked_at IS NULL)
    OR
    (gc_state IN ('pending_gc', 'deleting') AND ref_count = 0
      AND unreferenced_seq IS NOT NULL AND unreferenced_seq >= created_seq
      AND gc_marked_at IS NOT NULL)
  )
);
CREATE INDEX idx_blobs_gc ON blobs(gc_state, gc_next_retry_at, id)
  WHERE gc_state IN ('pending_gc', 'deleting');
CREATE INDEX idx_blobs_color_rev ON blobs(color_updated_rev, id) WHERE gc_state = 'live';

-- 色彩增量删行/离活墓碑（复合主键支持单事务批量 GC/转 pending_gc！同一事务共享递增一次后的 newRev）
CREATE TABLE blob_color_tombstones (
  rev INTEGER NOT NULL,
  blob_id INTEGER NOT NULL,
  PRIMARY KEY(rev, blob_id)
) WITHOUT ROWID;

CREATE TABLE assets (
  rowid_pk INTEGER PRIMARY KEY AUTOINCREMENT,
  uid TEXT NOT NULL UNIQUE,
  blob_id INTEGER NOT NULL REFERENCES blobs(id) ON DELETE RESTRICT,
  name TEXT NOT NULL CHECK(length(name) <= 512),
  name_norm TEXT NOT NULL CHECK(length(name_norm) <= 512),
  ext TEXT NOT NULL DEFAULT '',
  media_type TEXT NOT NULL DEFAULT 'image',
  size INTEGER NOT NULL DEFAULT 0 CHECK(size >= 0),
  width INTEGER NOT NULL DEFAULT 0 CHECK(width >= 0),
  height INTEGER NOT NULL DEFAULT 0 CHECK(height >= 0),
  has_thumbnail INTEGER NOT NULL DEFAULT 0 CHECK(has_thumbnail IN (0, 1)),
  source_url TEXT NOT NULL DEFAULT '',
  source_domain TEXT NOT NULL DEFAULT '',
  btime INTEGER NOT NULL,                   -- created:
  mtime INTEGER NOT NULL,                   -- modified:
  modification_time INTEGER NOT NULL,       -- updated:
  star INTEGER NOT NULL DEFAULT 0 CHECK(star BETWEEN 0 AND 5),
  random_key INTEGER NOT NULL,
  is_deleted INTEGER NOT NULL DEFAULT 0 CHECK(is_deleted IN (0, 1)),
  deleted_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_assets_mod ON assets(is_deleted, modification_time DESC, rowid_pk DESC);
CREATE INDEX idx_assets_name ON assets(is_deleted, name COLLATE NOCASE, rowid_pk);
CREATE INDEX idx_assets_live_name ON assets(is_deleted, name_norm, rowid_pk);
CREATE INDEX idx_assets_random ON assets(is_deleted, random_key, rowid_pk);
CREATE INDEX idx_assets_blob ON assets(blob_id);
CREATE INDEX idx_assets_ext ON assets(is_deleted, ext, rowid_pk);
CREATE INDEX idx_assets_media_type ON assets(is_deleted, media_type, modification_time DESC);
CREATE INDEX idx_assets_star ON assets(is_deleted, star, modification_time DESC);
CREATE INDEX idx_assets_size ON assets(is_deleted, size);
CREATE INDEX idx_assets_dims ON assets(is_deleted, width, height);
CREATE INDEX idx_assets_btime ON assets(is_deleted, btime);
CREATE INDEX idx_assets_mtime ON assets(is_deleted, mtime);
CREATE INDEX idx_assets_domain ON assets(is_deleted, source_domain) WHERE source_domain <> '';

-- 稀疏备注副表（仅存非空备注；全文索引覆盖前 1,024 码点，原备注保留 20,000 字符）
CREATE TABLE asset_annotations (
  asset_rowid INTEGER PRIMARY KEY REFERENCES assets(rowid_pk) ON DELETE CASCADE,
  annotation TEXT NOT NULL CHECK(length(annotation) > 0 AND length(annotation) <= 20000),
  annotation_norm TEXT NOT NULL CHECK(length(annotation_norm) <= 1024)
);

-- 独立 FTS5 trigram 索引（rowid === assets.rowid_pk，由 Writer 仓库同事务维护；查询必须 JOIN assets 过滤 is_deleted）
CREATE VIRTUAL TABLE assets_fts USING fts5(
  name_norm, annotation_norm,
  tokenize='trigram'
);

CREATE TABLE folders (
  id INTEGER PRIMARY KEY,
  uid TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL CHECK(length(name) <= 200),
  parent_id INTEGER REFERENCES folders(id) ON DELETE RESTRICT,
  depth INTEGER NOT NULL DEFAULT 0 CHECK(depth >= 0),
  order_index INTEGER NOT NULL DEFAULT 0,
  full_path TEXT NOT NULL DEFAULT '',
  cover_asset_uid TEXT REFERENCES assets(uid) ON DELETE SET NULL,
  direct_count INTEGER NOT NULL DEFAULT 0 CHECK(direct_count >= 0),
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_folders_parent ON folders(parent_id, order_index);

CREATE TABLE asset_folders (
  asset_id INTEGER NOT NULL REFERENCES assets(rowid_pk) ON DELETE RESTRICT,
  folder_id INTEGER NOT NULL REFERENCES folders(id) ON DELETE RESTRICT,
  PRIMARY KEY(asset_id, folder_id)
) WITHOUT ROWID;
CREATE INDEX idx_af_folder ON asset_folders(folder_id, asset_id);

CREATE TABLE tags (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL CHECK(length(name) <= 100),
  name_norm TEXT NOT NULL UNIQUE CHECK(length(name_norm) <= 100),
  created_at INTEGER NOT NULL
);
CREATE TABLE asset_tags (
  asset_id INTEGER NOT NULL REFERENCES assets(rowid_pk) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY(asset_id, tag_id)
) WITHOUT ROWID;
CREATE INDEX idx_at_tag ON asset_tags(tag_id, asset_id);

CREATE TABLE tag_groups (
  id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL UNIQUE,
  color TEXT, order_index INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE tag_group_members (
  group_id TEXT NOT NULL REFERENCES tag_groups(id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY(group_id, tag_id)
) WITHOUT ROWID;
CREATE INDEX idx_tgm_tag ON tag_group_members(tag_id, group_id);

CREATE TABLE item_region_annotations (
  id TEXT PRIMARY KEY NOT NULL,
  asset_uid TEXT NOT NULL REFERENCES assets(uid) ON DELETE CASCADE,
  x REAL NOT NULL, y REAL NOT NULL, width REAL NOT NULL, height REAL NOT NULL,
  note TEXT NOT NULL DEFAULT '', color TEXT NOT NULL DEFAULT '#6ee7b7',
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX idx_region_ann_asset ON item_region_annotations(asset_uid, created_at ASC);

CREATE TABLE item_timeline_bookmarks (
  id TEXT PRIMARY KEY NOT NULL,
  asset_uid TEXT NOT NULL REFERENCES assets(uid) ON DELETE CASCADE,
  time_sec REAL NOT NULL, frame_index INTEGER,
  note TEXT NOT NULL DEFAULT '', color TEXT NOT NULL DEFAULT '#6ee7b7',
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX idx_timeline_bm_asset ON item_timeline_bookmarks(asset_uid, time_sec ASC);

CREATE TABLE shares (
  id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, root_folder_uid TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE, password_hash TEXT, password_salt TEXT,
  allow_original_download INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'revoked', 'paused_after_restore')),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  expires_at INTEGER, revoked_at INTEGER,
  session_version INTEGER NOT NULL DEFAULT 1,
  last_accessed_at INTEGER, access_count INTEGER NOT NULL DEFAULT 0,
  CHECK(status <> 'revoked' OR revoked_at IS NOT NULL)
);

CREATE TABLE derived_jobs (
  id INTEGER PRIMARY KEY,
  blob_id INTEGER NOT NULL REFERENCES blobs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('thumb', 'palette', 'phash', 'design_preview')),
  variant_key TEXT NOT NULL,
  job_version INTEGER NOT NULL DEFAULT 1 CHECK(job_version >= 1),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'running', 'done', 'failed')),
  lease_owner TEXT,
  lease_expires_at INTEGER NOT NULL DEFAULT 0 CHECK(lease_expires_at >= 0),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
  next_retry_at INTEGER NOT NULL DEFAULT 0 CHECK(next_retry_at >= 0),
  last_error TEXT,
  updated_at INTEGER NOT NULL,
  UNIQUE(blob_id, kind, variant_key)
);
CREATE INDEX idx_derived_jobs_queue ON derived_jobs(status, next_retry_at, id)
  WHERE status IN ('pending', 'failed');
CREATE INDEX idx_derived_jobs_lease ON derived_jobs(lease_expires_at) WHERE status = 'running';

-- 幂等窗口 30 天（超窗重放视为新导入；软删期内重放返回 {assetUid, isDeleted:true}）
CREATE TABLE import_requests (
  request_key TEXT PRIMARY KEY NOT NULL,
  asset_id INTEGER NOT NULL REFERENCES assets(rowid_pk) ON DELETE CASCADE,
  asset_uid TEXT NOT NULL,
  created_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX idx_import_req_created ON import_requests(created_at);
```

### 2.3 保护库 DDL（`protection.db`）与全部冻结耐久 JSON Schema

```sql
-- 自愈范围诚实声明：所有影响 GC/轮换安全性的保护真相（snapshots、snapshot_objects、active_external_backups）
-- 可从 snap-*.db / snap-*.meta.json / external-running/*.json 确定性重建；
-- backup_history 为审计记录（非安全关键），protection.db 彻底丢失时不强求还原历史审计行。
CREATE TABLE snapshots (
  id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('scheduled', 'manual', 'pre_restore', 'pre_upgrade')),
  vault_id TEXT NOT NULL, incarnation_id TEXT NOT NULL,
  vault_epoch INTEGER NOT NULL, schema_version INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('CREATING', 'PUBLISHED', 'RESTORING', 'DELETING', 'FAILED')),
  mutation_seq INTEGER, relative_file TEXT NOT NULL DEFAULT '',
  db_sha256 TEXT NOT NULL DEFAULT '',
  object_count INTEGER NOT NULL DEFAULT 0 CHECK(object_count >= 0),
  objects_indexed INTEGER NOT NULL DEFAULT 0 CHECK(objects_indexed IN (0, 1)),
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
);
CREATE TABLE snapshot_objects (
  snapshot_id TEXT NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
  content_hash TEXT NOT NULL CHECK(length(content_hash) = 64 AND content_hash NOT GLOB '*[^0-9a-f]*'),
  size INTEGER NOT NULL CHECK(size >= 0),
  PRIMARY KEY(snapshot_id, content_hash)
) WITHOUT ROWID;
CREATE INDEX idx_snap_obj_hash ON snapshot_objects(content_hash, snapshot_id);

CREATE TABLE active_external_backups (
  id TEXT PRIMARY KEY NOT NULL,
  source_snapshot_id TEXT NOT NULL REFERENCES snapshots(id) ON DELETE RESTRICT,
  target_identity TEXT NOT NULL,
  mount_session_id TEXT NOT NULL,
  owner_pid INTEGER NOT NULL,
  created_at INTEGER NOT NULL, heartbeat_at INTEGER NOT NULL
);
CREATE TABLE backup_history (
  id TEXT PRIMARY KEY NOT NULL, source_snapshot_id TEXT NOT NULL, target_identity TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('COMPLETED', 'FAILED', 'CANCELLED')),
  finished_at INTEGER NOT NULL, last_error TEXT
);

-- 目标异盘 backup-catalog.db（可丢弃加速索引；缺失/不一致时以 backup-manifest.json 为真值自动降级全量校验重建）
CREATE TABLE verified_objects (
  content_hash TEXT PRIMARY KEY NOT NULL CHECK(length(content_hash) = 64),
  size INTEGER NOT NULL CHECK(size >= 0), verified_at INTEGER NOT NULL
) WITHOUT ROWID;
```

**4 份耐久控制文件冻结 Schema（全部含 `schemaVersion: 1` 与规范 JSON 字段校验和 `sha256`，字段缺失或校验失败一律判损坏走 fail-closed）**：
1. `snap-<id>.meta.json`：`{ schemaVersion: 1, snapshotId, kind, vaultId, incarnationId, vaultEpoch, schemaVersionDb, mutationSeq, relativeFile, dbSha256, objectCount, createdAt, expiresAt, sha256 }`
2. `external-running/<backupId>.json`：`{ schemaVersion: 1, backupId, vaultId, incarnationId, sourceSnapshotId, mountSessionId, ownerPid, targetIdentity, createdAt, heartbeatAt, sha256 }`
3. `staging/recovery-state.json`：`{ schemaVersion: 1, restoreId, sourceSnapshotId, preRestoreSnapshotId, oldIncarnationId, targetIncarnationId, oldDbBackupFile, phase: 'PREPARING' | 'REPLACING' | 'COMMITTED', sha256 }`
4. `target/backup-manifest.json`：`{ schemaVersion: 1, formatVersion: 1, vaultId, incarnationId, vaultEpoch, schemaVersionDb, hashAlgorithm: 'sha256', objectLayout: '4096-ab-c', snapshotId, dbSha256, objectCount, totalBytes, createdAt, sha256 }`

---

## 3. 对称租约、因果发布、5 态保护互斥协议与 GC

### 3.1 `ObjectLeaseManager`（主进程集中 · 全局字典序 · 零死锁）

- `ObjectLeaseManager` 独占运行于主进程；多对象操作须预收集全部 `content_hash` 并按 64 位小写 hex 字典序去重申请、严格逆序释放（开发/测试环境断言逆序与禁重复 release）；已持 `Read`/`Publish` 的 `operationId` 严禁升级申请 `Delete`/`DeleteBarrier`（立即抛 programmer error）。
- `acquireDeleteBarrier` **先等既有 `activeDeletes` 归零，再递增 `deleteBarrierCount`**；`tryAcquireDelete` 非阻塞（连续 3 次未命中退避重排至批尾）；等待者 FIFO。

| 当前活跃状态 | `acquireRead(op, h)` | `acquirePublish(op, h)` | `tryAcquireDelete(op, h)` | `acquireDeleteBarrier(op)` |
| :--- | :---: | :---: | :---: | :---: |
| 已有 `Read(h)` | 立即共享 (+1) | 允许共享（只读复用） | 返回 `null` | 不受阻 |
| 已有 `Publish(h)` | 立即共享（已提交只读） | 同 hash 串行排队 | 返回 `null` | 不受阻 |
| 已有 `Delete(h)` | 等待 `Delete(h)` 结束 | 等待 `Delete(h)` 结束再回阶段 1 重 `stat` | 返回 `null` | 等待 `Delete(h)` 归零后建屏障 |
| `deleteBarrierCount > 0` | 允许 | 允许 | **立即返回 `null`** | 屏障计数 +1 |

### 3.2 两阶段因果发布（`ObjectStore`）

- **空间门禁**：`freeBytes <= 2 GiB` 返回 `507`；在途暂存配额 `maxInFlightStagingBytes = Math.min(4 GiB, Math.floor((freeBytes - 2 GiB) * 0.25))`。
- **阶段 1（DB 外）**：流式算 SHA-256 + 魔数 MIME → 写 `staging/publish-<sha256>-<opId>.tmp` → `fh.sync()` + `fh.close()` → `acquirePublish(op, hash)` → `stat(objects/ab/c/<hash>)`：不存在则 `durableRename` 发布（POSIX `0o444`）；已存在则 `<= 64 MiB` 重算 SHA-256、`> 64 MiB` 校验 `verified_at <= 30d` 与 `file_stat_sig`（损坏移 `quarantine/` 并用暂存修复）。
- **阶段 2（Writer 短事务，`BEGIN IMMEDIATE`，`synchronous=FULL`）**：校验 `(vault_id, incarnation_id, mount_generation)`；单次查 `import_requests` 幂等；
  - 复用 `blobs` 行时，若原为 `pending_gc` 复活至 `live`，**同事务递增 `meta.color_revision` 并置 `blobs.color_updated_rev = newRev`**（保证 `ColorScanWorker` 立刻重索引）；新建 `blobs` 行同步用 `color-core.ts` 写物化列并置 `color_updated_rev = newRev`；
  - 同事务写 `assets`、稀疏 `asset_annotations`、`assets_fts`、`asset_folders`（`direct_count += 1`）、`tags/asset_tags`、`import_requests`、`derived_jobs` → `COMMIT` → 主进程更新 `committedColorRev` → 释放 `PublishLease`。

### 3.3 `protectionWriteMutex` 串行化 5 态快照、外部备份与确定性自愈

**核心互斥规则**：`ProtectionCatalog` 全部状态写操作（快照创建/发布/删除、轮换、恢复状态切换、异盘备份启停）必须串行获取 **`protectionWriteMutex`** 并在 `protection.db` 单事务（`BEGIN IMMEDIATE`）内做状态条件检查与更新，彻底消除“备份选定快照 `S` 与轮换删除 `S`”的并发竞态！

1. **5 态快照严格转移与写删序**：
   - `∅ → CREATING`（建行，`objects_indexed = 0`）→ 持 `DeleteBarrier` → `VACUUM INTO snap-<id>.db.tmp` → `integrity_check` + 算 `db_sha256` → `durableRename(.db.tmp, .db)` → 单事务写入 `snapshot_objects` 并置 `objects_indexed = 1` → `durableWriteFile(snap-<id>.meta.json)` → 置 `PUBLISHED` → 释放 `DeleteBarrier`（任一步失败置 `FAILED`）。
   - `PUBLISHED → RESTORING`（先写 `recovery-state.json` 后改态）→ `PUBLISHED`。
   - `PUBLISHED / FAILED → DELETING`（在 `protectionWriteMutex` 内复核无 `active_external_backups` 且无 `external-running/*.json` 引用）→ 幂等 `durableUnlink(.meta.json)`（不存在亦继续）→ 幂等 `durableUnlink(.db)` → `DELETE FROM snapshots`（级联清 `snapshot_objects`）。
2. **异盘备份严格启停与每次挂载对账**：
   - **启动（在 `protectionWriteMutex` 内）**：选最新 `PUBLISHED` 快照 `S` → `durableWriteFile(external-running/<backupId>.json)`（含当前 `mountSessionId`）→ `protection.db` 单事务校验 `S.state === 'PUBLISHED'` 并 `INSERT active_external_backups` → 释放互斥锁 → 复制 `snap-S.db` + 逐对象复制（持 `ReadLease`；命中 `backup-catalog.db` 仍校验目标 `stat+size`，`--deep-verify` 复算 SHA-256；每 30s 续期 `heartbeat_at`）。
   - **完成**：目标对象全核验 → `durableWriteFile(target/backup-manifest.json)` → `protectionWriteMutex` 下单事务 `INSERT backup_history(COMPLETED) + DELETE active_external_backups` → `durableUnlink(marker)`。
   - **每次挂载必跑 `reconcileExternalBackupMarkers()`**（基于单挂载宿主契约，旧 `mountSessionId` 不可能存在存活外部备份进程，零 PID 复用误杀！）：
     - marker JSON/sha256 损坏 → 全局 **fail-closed** 停 GC 与轮换；
     - `backup_history` 已有任一终态（`COMPLETED`/`FAILED`/`CANCELLED`）→ `durableUnlink(marker)`；
     - `sourceSnapshotId` 在 `snapshots` 中不存在或已损坏 → 记 `backup_history(FAILED, 'source_snapshot_missing')`、删 active 行、`durableUnlink(marker)` 并告警；
     - `marker.mountSessionId !== currentMountSessionId` → 确定为上次宿主崩溃残留，单事务记 `backup_history(FAILED, 'abandoned_on_crash')` + 删 active 行 + `durableUnlink(marker)`（运行期内同 `mountSessionId` 心跳逾期 > 5 min 同理转 `FAILED` 清理）。
3. **`rebuildProtectionDb()` 确定性 4 步自愈（FK 安全序）**：
   - 触发于 `protection.db` 缺失/损坏，全程只读开放、禁 GC/轮换并持 `DeleteBarrier`：
   - **Step 1**：清 `*.tmp`；
   - **Step 2（先建快照骨架 + 补抽 `snapshot_objects`）**：按文件名正则 `^snap-([a-zA-Z0-9_-]+)\.db$` 确定性提取 `snapshotId`（同 ID 冲突 fail-closed）：
     - `.db` 校验通过 + `.meta.json` 校验通过 → 抽取 `snapshot_objects`（`objects_indexed = 1`），恢复 `PUBLISHED`；
     - `.db` 校验通过但 `.meta.json` 缺失/损坏 → 抽取 `snapshot_objects`（`objects_indexed = 1`），恢复 `FAILED`（保持对象保护，运维可核准执行 `vault snapshots prune-failed <id>`）；
     - 仅有 `.meta.json` 无 `.db` → 移入 `quarantine/`（零虚假保护）；
     - `.db` 损坏不可读 → 全局 **fail-closed**，列出文件名待 `vault snapshots quarantine <id>` 后重试；
   - **Step 3（后对账 marker）**：执行 `reconcileExternalBackupMarkers()`；
   - **Step 4**：原子替换 `protection.db` 解除只读。

### 3.4 GC、防漏保护 Fail-Closed 门禁与孤儿对账

- **GC 物理删除前置门禁**：确认 `protection.db` 健康且非 fail-closed，且**`SELECT 1 FROM snapshots WHERE state IN ('CREATING','PUBLISHED','RESTORING','FAILED') AND objects_indexed = 0 LIMIT 1` 必须为空**（若存在未完成 `snapshot_objects` 抽取的保护态快照，GC **直接 fail-closed 拒绝删任何对象**！）。
- **删除流**：`tryAcquireDelete(op, hash)` → 复核 `snapshot_objects` 对应保护态无引用 → Writer 事务核验 `ref_count=0`、无 `assets`、无活跃未过期 `derived_jobs(status='running' AND lease_expires_at >= now)`，同事务置 `gc_state='deleting', gc_generation+=1` 且删除 `pending`/`failed` 派生行 → `durableUnlink(objects/ab/c/<hash>)`（源卷在线 `ENOENT` 视已删，`EBUSY` 退避 ≤8 次）→ 单事务 `DELETE FROM blobs WHERE id=:id AND gc_generation=:g`（支持批切片），**同事务 `meta.color_revision += 1` 一次，并按该 `newRev` 批量写入 `blob_color_tombstones(newRev, blob_id)`** → 异步清 `derived/` → 释放 `DeleteLease`。
- **资产软删/转 `pending_gc` 色彩同步**：资产硬删使 `blobs.ref_count` 归零转 `pending_gc` 时，同事务 `meta.color_revision += 1` 并写入 `blob_color_tombstones(newRev, blob_id)`，确保 `ColorScanWorker` 只索引 `live` 集合与 DB 100% 严格一致。

---

## 4. 全客户端排空、零丢数据恢复、安全弹出、双信号 WAL 背压与崩溃总表

### 4.1 统一 `stopAllDbClientsAndJoin()` 与零丢数据恢复协议

**统一全客户端停止原语 `stopAllDbClientsAndJoin(gracefulMs = 5000, hardTimeoutMs = 10000)`**（同时用于恢复、安全弹出与 Eagle↔Vault 切换）：
1. 排空并关闭 `VaultReadPool` 全部读子进程（5s 优雅退出 → 超期 `SIGKILL` → **等待全部子进程实际 OS `exit`**）；
2. 停止并等待 **`ColorScanWorker`**（关闭只读 SQLite 连接 + `exit`）与 **`VaultDerivedPipeline`** 全部派生 Worker（释放所有 DB 与文件句柄）；
3. 排空 `VaultWriterGateway` 队列 → 在 Writer 连接循环执行 `PRAGMA wal_checkpoint(TRUNCATE)` 直至单次返回 **`busy === 0 && checkpointed === log`**；
4. 由 Writer 执行 `fsync(library.db)` 后优雅关闭 Writer 子进程并等待其 OS **`exit`**；
5. **落盘断言**：核验 `library.db-shm` 不存在且 `library.db-wal` 不存在或为 `0` 字节（若 Windows 遗留 `0` 字节 `-wal`，在 Writer 退出后执行 `durableUnlink`；若存在非零字节 `-wal` 或任一子进程未在 `hardTimeoutMs` 内退出 → **立即中止并转 `EJECTING_FAILED`，绝不执行 rename 或宣称安全弹出**）。

**本地快照恢复协议（`RUNNING → RESTORING`）**：
1. 原子切换 `RUNNING → RESTORING`（关闭 Admission Gate）并获取 `protectionWriteMutex`；
2. 先落 `durableWriteFile(staging/recovery-state.json, phase='PREPARING')` → 再在 `protection.db` 置目标快照 `PUBLISHED → RESTORING`；
3. 校验 `snap-<id>.db`（`integrity_check` + `schema_version` + 全对象存在与 `size` 匹配，可选 `--deep-verify` SHA-256）→ 生成并正式登记 `pre_restore` 快照（`PUBLISHED`，保留最近 2 份）；
4. 独立连接准备 `staging/library.db.restoring`（正向迁移、重置 `derived_jobs`、`deleting→pending_gc`、写入 `targetIncarnationId`、推进 `vault_epoch`、暂停分享、`thumbs_audit_pending='1'`）→ `wal_checkpoint(TRUNCATE)` + 彻底关闭（断言零旁路 `.restoring-wal/-shm`）→ `fsync(library.db.restoring)`；
5. `durableWriteFile(staging/recovery-state.json, phase='REPLACING')`；
6. 执行 **`stopAllDbClientsAndJoin()`**（保证零 SQLite 句柄、零 `-wal/-shm` 残留）；
7. 执行 `durableReplaceDatabase`：**先 `durableRename(library.db, staging/old-library-<restoreId>.db)` → 再 `durableRename(staging/library.db.restoring, library.db)`**；
8. 打开新 `library.db` 校验 `quick_check === 'ok'` 且 `meta.incarnation_id === targetIncarnationId`：
   - **校验失败自动回滚**：关闭新库 → 坏新库移入 `quarantine/` → `durableRename(staging/old-library-<restoreId>.db, library.db)`（若旧库亦损坏则用 `pre_restore` 恢复；均失败转 `EJECTING_FAILED`）→ 目标复原 `PUBLISHED` → 删 journal 与残留 → 重新拉起子进程回 `RUNNING` 并返回错误；
   - **校验通过完成提交**：写 `libraries.json.maxKnownEpoch` → 目标复原 `PUBLISHED` → 更新 journal `phase='COMMITTED'` → `durableUnlink(old-library-<restoreId>.db)` 与 `durableUnlink(recovery-state.json)` → 重新拉起子进程与 `ColorScanWorker`、排入孤儿对账并回到 `RUNNING`。

**异盘全盘灾备重建（`vault restore-from-external`）**：校验 `backup-manifest.json`（含 `sha256`）与 `snap.db` 的 `db_sha256` + `integrity_check` → 创建新 Vault 与 `vault.json` → 恢复并正向迁移 `library.db`（`vault_epoch+1`、新 `incarnation_id`、暂停分享、`thumbs_audit_pending='1'`）→ 复制全量对象并 **100% 逐对象 SHA-256 核验** → 初始化新机 `protection.db` 并落盘首份 `PUBLISHED` 快照。

### 4.2 线性化安全弹出协议（`RUNNING → EJECTING → UNMOUNTED`）

1. 原子切换 `RUNNING → EJECTING`（关闭 Admission Gate，全入口返 `503`）；
2. 排空主进程租约（媒体流、上传、快照、异盘备份），等待所有对象租约与 `deleteBarrierCount === 0 && activeDeletes.size === 0`（此步失败可安全回滚 `RUNNING`）；
3. 执行 **`stopAllDbClientsAndJoin()`**（停止全部读子进程、`ColorScanWorker`、派生 Worker、Writer 子进程并验证 `-wal`/`-shm` 归零与 `fsync(library.db)` + `syncParentDir(VaultRoot)`；任一步失败转 `EJECTING_FAILED`）；
4. 最后关闭 `.vault-owner.db` 释放 OS 排他锁 → 状态切换 `UNMOUNTED`。

### 4.3 双信号 WAL 背压与写事务切片（`VaultWriterGateway`）

- **单事务硬切片**：全部写事务强制切片 **≤ 500 资产 或 ≤ 64 MiB WAL 增量 / COMMIT**。
- **优先级与防饥饿**：`P0`（单条交互编辑/控制）>`P1`（批量导入切片/派生回写）>`P2`（GC/每 24h `PRAGMA optimize`/30 天 `import_requests` 与 7 天 `quarantine/` 清理/FTS 增量重建/7 天低频审计）；每 10 个 P0 强制放行 1 个 P1/P2 切片。
- **双信号滞回状态机**（仅 `VaultWriterGateway` 每 15s 或每 500 帧采样 `PASSIVE` 后的 `uncheckpointedBytes = (log - checkpointed) * pageSize` 与 `walFileBytes = stat(-wal).size`）：
  - `NORMAL → PRESSURED`：`uncheckpointedBytes >= 512 MiB` **OR** `walFileBytes >= 768 MiB`（停 P1/P2，保 P0）；
  - `PRESSURED → REJECTING`：`uncheckpointedBytes >= 1 GiB` **OR** `walFileBytes >= 1.5 GiB`（拒新非恢复写 `503`）；
  - `PRESSURED / REJECTING → NORMAL`：连续 2 次观测满足 `uncheckpointedBytes < 256 MiB` **AND** `walFileBytes < 512 MiB`（若 `walFileBytes` 因 Windows 映射缓存滞后且 `uncheckpointedBytes === 0`，触发一次 `TRUNCATE` 后以主信号 `uncheckpointedBytes < 256 MiB` 解除，绝不假性锁死）；空闲每 60s 尝试 `TRUNCATE`，遇 `busy !== 0` 下周期重试。

### 4.4 统一启动编排顺序与崩溃恢复总表（磁盘事实 × 状态 → 确定性动作）

**严格启动顺序（修复 Journal 与 `staging` 重放的因果依赖）**：
**① 持 `.vault-owner.db` → ② 恢复 Journal 磁盘事实对账（先确保 `library.db` 完整就位，记录 `deferredPublishSnapshotId`）→ ③ `protection.db` 健康检查/自愈 + 执行 `deferredPublishSnapshotId` + 补抽 `CREATING` 完整 `.db` 的 `snapshot_objects` + `reconcileExternalBackupMarkers()` → ④ `staging/publish-<sha256>-*` 重放（此时 `library.db` 必就位且 GC 未开启）→ ⑤ GC `deleting` 恢复 + 派生 `running→pending` + 暂存清理（白名单保留 `migration-state.sqlite*`）→ ⑥ 拉起子进程与 `ColorScanWorker` 开放 `RUNNING`**。

| 阶段 / 模块 | 观测到的磁盘事实 × 状态 | 确定性恢复动作（全部幂等，开放服务前同步完成） |
| :--- | :--- | :--- |
| **② Restore Journal** | journal 校验通过 + `library.db` 为 `targetIncarnationId`（无论 `REPLACING`/`COMMITTED`） | 验新库 `quick_check`：通过则更新 `libraries.json`、记 `deferredPublishSnapshotId`、删 `old-library-*` 与 journal、排入孤儿对账；失败则自动回滚 `old-library-*`（或 `pre_restore`） |
| **② Restore Journal** | journal 校验通过 + `library.db` 缺失 + `old-library-<id>.db` 存在（崩在两步 rename 间） | 幂等回滚：`durableRename(old-library-<id>.db, library.db)`，清 `.restoring*` 与 journal，记 `deferredPublishSnapshotId`（安全退回旧库） |
| **② Restore Journal** | journal 校验通过 + `library.db` 为 `oldIncarnationId`（`PREPARING`/`REPLACING` 未动主库） | 清理 `library.db.restoring*` 与 journal，记 `deferredPublishSnapshotId`，保留已登记 `pre_restore` |
| **② Restore Journal** | journal JSON 或 `sha256` 损坏（或字段与磁盘文件冲突） | **fail-closed**：拒绝自动切换，停 GC/轮换，待 `vault recovery-inspect` 人工处理 |
| **③ 保护库与快照** | 无 journal 但快照处于 `RESTORING` | `library.db` 未被替换，自动 `RESTORING → PUBLISHED` |
| **③ 保护库与快照** | 快照为 `CREATING`（`objects_indexed = 0`） | 无完整 `.db` → 删 `.tmp`、清 `snapshot_objects`、置 `FAILED`；**有完整可读 `.db` → 必先同事务抽取 `snapshot_objects` 并置 `objects_indexed = 1` + 置 `FAILED`（保持保护）再放开 GC** |
| **③ 保护库与快照** | 快照为 `DELETING` | 幂等续行 `durableUnlink(.meta.json)`（缺失不报错）→ `durableUnlink(.db)` → `DELETE FROM snapshots`（重建扫描遇 `DELETING` 跳过不重升） |
| **③ 外部备份 Marker** | 存在 `external-running/*.json` | 走 `reconcileExternalBackupMarkers()`：坏 marker → fail-closed；有终态历史 → 删 marker；源快照缺失或旧 `mountSessionId` → 记 `FAILED` + 删 active + 删 marker |
| **④ 发布暂存重放** | `staging/publish-<sha256>-*` 存在 | 核验暂存 SHA-256（不符移 `quarantine/` 告警）→ 查 `blobs`：未提交直接删暂存；已提交则查 `objects/ab/c/<sha256>`：缺失则 `durableRename` 补发布；存在且完好删冗余暂存；存在但损坏则先 `chmod` 隔离坏目标再补发布 |
| **⑤ GC / 派生 / 暂存** | `blobs.gc_state='deleting'` / `derived_jobs(running)` / 旧暂存 | GC 持 `DeleteLease` 重验保护集完成删除或回退 `pending_gc`；派生全部 `running→pending`；清理 `staging/`（**白名单保留 `migration-state.sqlite*`**） |

---

## 5. 可抢占检索子进程池与单快照增量色彩引擎

### 5.1 `VaultReadPool`（`child_process.fork()`）与精确检索代数

1. **OS 强杀超时中止**：`VaultReadPool` 运行于 `child_process.fork()` 独立子进程（默认 **2 个**，可配 `Math.max(1, Math.min(4, Math.floor(cores / 2)))`，单子进程排队上限 **64**，满返 `429`）；子进程独立注入 `TMP`/`TEMP`/`SQLITE_TMPDIR = <vault>/tmp/`，以 `{ readonly: true }`（无 `query_only=ON`）打开 `library.db`。单查询 **10s** / 读事务 **20s** 超时后主进程立返 `504`、摘出子进程并执行 `child.kill('SIGKILL')`（待 OS `exit` 后重建替补），彻底消灭线程泄漏与 WAL 钉死（须在目标平台门禁测试复验退出延迟与 `wal_checkpoint(TRUNCATE)` 立即 `busy === 0`）。
2. **精确 FTS5 转义与统一检索代数**：
   - 全部用户输入经 `normalizeSearchText(s) = s.normalize("NFKC").toLowerCase()` 后严格通过 **SQL 参数绑定（`?`）**传入，严禁字符串拼接；
   - **≥ 3 码点**：将规范化词内 `"` 双写为 `""` 并包裹 `"..."` 绑定至 `assets_fts MATCH ?`，**强制 `JOIN assets ON assets.rowid_pk = assets_fts.rowid WHERE assets.is_deleted = 0`**（因采用 `tokenize='trigram'` 且整体引号包裹，所有 FTS 运算符 `AND/OR/NOT/NEAR/:/*/^/-`、标点与 Emoji 均按字面子串匹配，软删资产绝不泄出），UNION `tags.name_norm LIKE ? ESCAPE '\'`；
   - **1–2 码点**：`tags.name_norm LIKE ? ESCAPE '\'` UNION 覆盖索引 `idx_assets_live_name` `instr(name_norm, ?) > 0` UNION 稀疏副表 `asset_annotations` `instr(annotation_norm, ?) > 0`（零 `name_bigrams` 写放大；软删过滤 `assets.is_deleted = 0`）；
   - 完整支持 14 结构化字段（含 `updated:` → `assets.modification_time`）、统一集合代数 `U ∩ ⋂M(pos) − ⋃M(neg) ∩ Color ∩ Shape`、`VaultCursor`（base64url `(sortValue, rowid_pk)`）与稳定 `seed` 两段环形 `random` 排序。

### 5.2 共享唯一 `color-core.ts` 与单快照增量 `ColorScanWorker`

1. **零漂移色彩真值**：`src/server/vault/color-core.ts` 为唯一实现（统一 `Math.hypot` 计算 D76），冻结 11 条规则：`accuracy = clamp(round(requested ?? 20), 5, 40)`、`maxD76 = accuracy + 50`；灰度 `palette_presence & 8 !== 0`；色卡 ① 无主色或 `p0.ratio<25`→否；② `p0/p1.rgb===target`→是(`0.01`)；③ `p0.ratio>33 && D76<maxD76 && ΔE2000<accuracy`→是；④ `p0.ratio>50 && (presence&4) && p1.ratio>8 && D76<maxD76 && ΔE2000<accuracy`→是(`+5`)；⑤ `p1.ratio>33 && D76<maxD76 && ΔE2000<accuracy`→是；⑥ `(presence&16)` 且任一 `marked` `ΔE2000<30`→是；⑦ 其余→否。
2. **内存模型（含峰值预算）**：密集定型数组（`Int32Array` `slotToBlobId`、负载因子 ≤ 0.65 开放寻址 `Int32Array` `blobId→slot`、`Float32Array` Lab、`Uint32Array` RGB、`Uint8Array` presence/ratio）：50 万 live blob **稳态 ~24 MB**，**冷重建原子切换峰值 ~52 MB**（旧新缓冲短暂共存）。
3. **单快照冷引导 + 单快照 `O(Δ)` 增量同步（彻底修复并发漏项）**：
   - **冷引导**：新建/崩溃重启/`incarnation_id` 变更时，开**单次 `BEGIN` 读快照**读 `targetRev = meta.color_revision` 并流式加载全部 `blobs WHERE gc_state='live'` → 关快照 → 原子替换缓冲并发布 `appliedRev = targetRev` → 立即复检若 `meta.color_revision > appliedRev` 则触发一次增量循环；
   - **增量同步**：收到 Writer 新版本通知后，在**同一 `BEGIN` 只读事务**内：① 读 `targetRev = meta.color_revision`；② 查 `blobs WHERE gc_state='live' AND color_updated_rev > :appliedRev AND color_updated_rev <= :targetRev` 执行 upsert；③ 查 `blob_color_tombstones WHERE rev > :appliedRev AND rev <= :targetRev` 执行删除 → 关快照 → 发布 `appliedRev = targetRev`；若提交期间又有新版本则循环追平。
4. **严格一致的握手与重试闭环（零 WAL 钉死）**：
   - IPC 契约：`SCAN { reqId, requiredRevision, targetRgb, accuracy, grayscaleOnly } → { reqId, ok: true, appliedRev, matchedBlobIds: Int32Array } | { reqId, ok: false, appliedRev }`；
   - **执行流（最多重试 1 次）**：
     1. Read 子进程先向主进程等待 `ColorScanWorker.appliedRev >= committedColorRev`（上限 50ms，**尚未 `BEGIN`，零 WAL 钉死**）；
     2. 开启 `BEGIN` 读取 `C = meta.color_revision`，向 `ColorScanWorker` 发 `SCAN(requiredRevision = C)`（Worker 仅在 `appliedRev === C` 时返回 `ok: true`）；
     3. 若 `ok === false`（并发写入致 `C` 与 `appliedRev` 错位）：立即 `COMMIT`/关闭旧快照，**重新等待** `ColorScanWorker.appliedRev >= Math.max(C, committedColorRev)`（上限 50ms），再开新 `BEGIN` 读 `C2` 并重发一次 `SCAN(C2)`；
     4. 命中则按宽命中门槛 `max(100_000, liveBlobCount * 0.35)` 决定写 `_color_hits` 或直接用 SoA `Uint8Array` 位图过滤；若二次仍错位或冷引导中，返回 `503 ColorIndexWarming`（`< 50,000` 小库可走可强杀子进程 SQL UDF 兜底）。

---

## 6. 受控媒体流、离线迁移 CLI（`eagle-to-vault`）与强制门禁

1. **受控访问与脱敏**：严禁按 `content_hash` 直访，媒体流一律经 `/media/:assetUid/:kind` 先验 `shares.status='active' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now)` + 子树归属，再由主进程持 `ReadLease` 流式返回；JSONL 导出仅含白名单字段。
2. **离线迁移 CLI**：在目标 Vault 未被应用挂载时运行，获取 `VaultOwnerLock`，**复用 S1 `VaultWriterGateway`（≤ 500 资产/事务切片）与 S2 `ObjectStore`**，仅支持 `--copy` / 真 CoW `COPYFILE_FICLONE`（禁硬链接）与 `--dry-run`。`<destVault>/staging/migration-state.sqlite` 仅作 5 态断点缓存（`DISCOVERED → OBJECT_PUBLISHED → ASSET_COMMITTED → WORKSPACE_COMMITTED → VERIFIED`），续迁一律以目标 `library.db` 唯一主键与 CAS SHA-256 为权威对账真相，结束前执行 **100% 对象 SHA-256 核验 + `VaultAuditService` 全量 `ref_count`/`direct_count` 对账**并清理状态库。

### 强制验收与故障注入门禁（合并前 100% 通过）

| 类别 | 必测故障注入 / 回归用例 | 通过标准 |
| :--- | :--- | :--- |
| **租约 / GC / 保护（P0）** | ① `pending_gc` 持 `DeleteLease` 并发导入同 hash；② `CREATING` 快照落 `.db` 后、抽 `snapshot_objects` 前强杀重启再强跑 GC（验证补抽与 `objects_indexed=0` fail-closed）；③ 备份启动与快照删除并发验证 `protectionWriteMutex`；④ 多 hash 交叉锁测 ABBA、非法升级与逆序释放断言 | **0 静默丢图、0 死锁、0 悬空 Asset** |
| **恢复 / Marker / 弹出（P0）** | ① `PREPARING` / 两步 `rename` 中间 / 换库后 `REPLACING` / `COMMITTED` 4 点强杀续跑与回滚；② 坏新库自动回退 `old-library`；③ 含活跃 `ColorScanWorker` 与慢读子进程时执行恢复与 Safe Eject，验证 `stopAllDbClientsAndJoin()` 归零 `-wal/-shm` 与无句柄泄漏；④ marker 指向缺失快照、旧 `mountSessionId` 崩溃残留、终态后残余 marker 不复活；⑤ 异盘备份 50% 删本地库全盘重建 | **0 已提交元数据与原图丢失**，生命周期状态机无死锁无脏态 |
| **锁 / 强杀 / 背压 / 切换（P0）** | ① 双进程 `BEGIN EXCLUSIVE` 争抢 `.vault-owner.db` + 坏锁 fail-closed 与离线 CLI 修复；② 阻塞递归 CTE 触发 `SIGKILL` 验证退出延迟与 `wal_checkpoint(TRUNCATE)` 立即 `busy=0`；③ 双信号 WAL `PRESSURED → REJECTING(503) → NORMAL` 自愈；④ Eagle↔Vault 运行期反复切换验证零句柄残留 | 单进程独占、OS 真实抢占、零误报弹出 |
| **检索 / 色彩 / 隔离（P1）** | ① 软删资产在 FTS5 查询中 0 泄漏、引号/运算符/Emoji/1–2/≥3 码点检索回归、`assets_fts_next` 原子切换无混存；② 200 组色卡真值表、单事务批量 GC 写 `blob_color_tombstones(rev, blob_id)` 零主键冲突、`ColorScanWorker` 单快照增量同步与并发写入重试闭环；③ 子进程 `TMP/TEMP` 定向 `<vault>/tmp/`；④ Phase 1 全仓库静态依赖门禁测试 | 误报 0、漏报 0、零旁路导入、不占系统盘 |
| **迁移 & 性能基线（P1）** | 5 态每边界强杀续迁 + `staging/` 清理不误删 `migration-state.sqlite*` + 100% SHA-256 与计数对账；10 万/50 万压测记录冷热 P50/P95/P99、1–2 码点 P95、主线程事件循环 P99、色彩索引稳态/峰值 RSS | 100% 幂等一致；事件循环 P99 < 20ms；50 万 1–2 码点 P95 < 250ms |
