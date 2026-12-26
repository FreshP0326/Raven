#!/usr/bin/env node
import { join, resolve } from "node:path";
import { migrateEagleToVault } from "./eagle-to-vault.js";

function parseArgs(argv: string[]) {
  const args: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--dry-run") {
      args.dryRun = true;
    } else if (token === "--deep-verify") {
      args.deepVerify = true;
    } else if (token === "--strict-fsync") {
      args.strictFsync = true;
    } else if (token === "--hardlink") {
      args.hardlink = true;
    } else if (token === "--index-db" && argv[i + 1]) {
      args.indexDb = argv[++i];
    } else if (token === "--from" && argv[i + 1]) {
      args.from = argv[++i];
    } else if (token === "--to" && argv[i + 1]) {
      args.to = argv[++i];
    } else if (token === "--backups-dir" && argv[i + 1]) {
      args.backupsDir = argv[++i];
    } else if (token === "--concurrency" && argv[i + 1]) {
      args.concurrency = argv[++i];
    } else if (token === "--batch-size" && argv[i + 1]) {
      args.batchSize = argv[++i];
    } else if (token === "--help" || token === "-h") {
      args.help = true;
    }
  }
  return args;
}

function formatMB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.from || !args.to) {
    console.log(
      [
        "Eagle -> Vault-V1 高性能无损迁移工具",
        "",
        "用法:",
        "  pnpm run migrate:eagle -- --from <Eagle.library路径> --to <目标.vault路径> [选项]",
        "",
        "选项:",
        "  --concurrency <N>   并行 I/O + SHA-256 工作线程数 (默认 4..12 按 CPU 核数)",
        "  --batch-size <N>    单事务批量提交条目数 (默认 200)",
        "  --hardlink          同盘零拷贝硬链接模式（极大加速机械硬盘同盘迁移，不额外占空间）",
        "  --index-db <path>   指定已有 raven.sqlite 索引路径以跳过海量 metadata.json 读取",
        "  --dry-run           仅扫描评估，不写入目标目录",
        "  --deep-verify       迁移完成后二次全量重算 SHA-256 校验",
        "  --strict-fsync      每个 CAS 文件单独 fsync (更保守但较慢)",
        "  --backups-dir <dir> 保护编目与快照备份父目录 (默认 <dest>/.vault-backups)",
      ].join("\n"),
    );
    process.exit(args.help ? 0 : 1);
  }

  const fromDir = resolve(String(args.from));
  const toDir = resolve(String(args.to));
  const backupsDir = args.backupsDir ? resolve(String(args.backupsDir)) : join(toDir, "..", ".vault-backups");

  const controller = new AbortController();
  process.once("SIGINT", () => {
    console.error("\n收到中断信号，正在刷新当前批次并安全弹出 Vault（下次运行将自动断点续传）...");
    controller.abort();
  });

  const report = await migrateEagleToVault({
    sourceEagleDir: fromDir,
    destVaultDir: toDir,
    backupsParentDir: backupsDir,
    sourceIndexDbPath: args.indexDb ? resolve(String(args.indexDb)) : undefined,
    transferMode: args.hardlink === true ? "hardlink" : "copy",
    dryRun: args.dryRun === true,
    concurrency: args.concurrency ? Number(args.concurrency) : undefined,
    batchSize: args.batchSize ? Number(args.batchSize) : undefined,
    deepVerifyHashes: args.deepVerify === true,
    strictPerFileFsync: args.strictFsync === true,
    signal: controller.signal,
    onProgress: (p) => {
      const pct = p.discoveredItems > 0 ? ((p.processedItems / p.discoveredItems) * 100).toFixed(1) : "0.0";
      const eta = p.etaSeconds !== null ? `ETA ${p.etaSeconds}s` : "";
      process.stdout.write(
        `\r[${p.phase}] ${p.processedItems}/${p.discoveredItems} (${pct}%) | ${p.itemsPerSecond} 项/秒 | ${formatMB(p.bytesPerSecond)}/s | 去重 ${p.deduplicatedItems} | 跳过 ${p.skippedAlreadyMigrated} ${eta}   `,
      );
    },
  });

  process.stdout.write("\n");
  console.log(JSON.stringify(report, null, 2));
  if (!report.dryRun && !report.cancelled && !report.auditOk) {
    process.exit(2);
  }
}

main().catch((err) => {
  console.error("迁移失败:", err instanceof Error ? err.message : err);
  process.exit(1);
});
