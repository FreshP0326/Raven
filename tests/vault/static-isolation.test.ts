import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";

function walkTsFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkTsFiles(full, acc);
    } else if (/\.(ts|tsx|js|mjs|cjs)$/.test(entry)) {
      acc.push(full);
    }
  }
  return acc;
}

describe("Phase 1 Full-Repo Static Isolation Gate", () => {
  const srcRoot = resolve("src");
  const vaultRoot = resolve("src/server/vault");
  const files = walkTsFiles(srcRoot).filter((f) => !f.startsWith(vaultRoot + sep));

  const forbiddenPatterns: Array<{ name: string; re: RegExp }> = [
    { name: "direct import of vault/internal", re: /vault\/internal\// },
    { name: "dynamic import of vault/internal", re: /import\s*\([^)]*vault\/internal/ },
    { name: "createRequire / require of vault/internal", re: /require\s*\([^)]*vault\/internal/ },
    { name: "Worker pointing to vault/internal", re: /new\s+Worker\s*\([^)]*vault\/internal/ },
    { name: "node:sqlite bypass outside vault", re: /["']node:sqlite["']/ },
    { name: "direct opening of Vault library.db outside vault", re: /new\s+Database\s*\([^)]*library\.db/ },
    { name: "direct opening of Vault protection.db outside vault", re: /new\s+Database\s*\([^)]*protection\.db/ },
    { name: "direct opening of .vault-owner.db outside vault", re: /["'`][^"'`]*\.vault-owner\.db["'`]/ },
  ];

  it("enforces zero bypass imports or direct Vault DB access across all non-vault source modules", () => {
    const violations: string[] = [];
    for (const file of files) {
      const content = readFileSync(file, "utf8");
      const rel = relative(srcRoot, file);
      for (const rule of forbiddenPatterns) {
        if (rule.re.test(content)) {
          violations.push(`${rel}: violated [${rule.name}]`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
