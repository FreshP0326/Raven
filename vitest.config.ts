import { defineConfig } from "vitest/config";

const recovery = [
  "tests/vault/process-crash-matrix.test.ts",
  "tests/vault/recovery-and-protection.test.ts",
  "tests/vault/rebuild-http.test.ts",
];
const performance = [
  "tests/vault/creator-sync-perf.test.ts",
  "tests/vault/media-priority-pool.test.ts",
  "tests/gallery-perf.test.ts",
];

export default defineConfig({
  test: {
    // Keep local Windows workers from competing for disk and memory on large hosts.
    ...(process.platform === "win32" && !process.env.CI ? { minWorkers: 1, maxWorkers: 6 } : {}),
    projects: [
      { extends: true, test: { name: "core", include: ["tests/**/*.test.ts"], exclude: [...performance, ...recovery] } },
      { extends: true, test: { name: "performance", include: performance } },
      { extends: true, test: { name: "recovery", include: recovery } },
    ],
    environment: "node",
    env: {
      PIXIV_CLIENT_ID: "mock-client",
      PIXIV_CLIENT_SECRET: "mock-secret",
      PIXIV_HASH_SECRET: "mock-hash",
      VAULT_TEST_INLINE_READS: process.env.VAULT_TEST_INLINE_READS ?? "1",
    },
    coverage: { reporter: ["text", "html"] },
  },
});
