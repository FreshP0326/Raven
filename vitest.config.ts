import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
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
