import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { initLibrarySchema, VAULT_PHASH_ALGO_VERSION } from "../../src/server/vault/internal/schema.js";

describe("Vault derived-data metadata", () => {
  it("updates the pHash algorithm version for an existing Vault", () => {
    const db = new Database(":memory:");
    try {
      initLibrarySchema(db);
      db.prepare("UPDATE meta SET value = '1' WHERE key = 'phash_algo_version'").run();

      initLibrarySchema(db);

      expect(db.prepare("SELECT value FROM meta WHERE key = 'phash_algo_version'").get()).toEqual({
        value: String(VAULT_PHASH_ALGO_VERSION),
      });
    } finally {
      db.close();
    }
  });
});
