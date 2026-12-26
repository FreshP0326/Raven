import { readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Vite empties dist-client before building. Only a successful server build seals the pair.
const completionFile = "dist-client/.raven-build-complete";

export const clientDocuments = ["CHANGELOG.md", "LICENSE", "docs/guide.html", "docs/redistribution.html", "docs/native-build.html", "docs/windows-dependencies.json"];

export function needsBuild(checkSources = true) {
  const inputs = [...clientDocuments, "package.json", "pnpm-lock.yaml", "vite.config.ts", "tsconfig.json", "tsconfig.server.json"];
  const outputs = ["dist-client/index.html", "dist-server/index.js"];
  const oldestOutput = Math.min(...outputs.map(path => statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0));
  if (!oldestOutput || !statSync(completionFile, { throwIfNoEntry: false })) return true;
  if (!checkSources) return false;

  for (const file of readdirSync("src", { recursive: true, withFileTypes: true })) {
    if (file.isFile()) inputs.push(join(file.parentPath, file.name));
  }
  for (const path of inputs) {
    const input = statSync(path, { throwIfNoEntry: false });
    if (!input || input.mtimeMs > oldestOutput) return true;
  }
  return false;
}

if (import.meta.main) {
  if (process.argv.includes("--complete")) writeFileSync(completionFile, "");
  else if (needsBuild(!process.argv.includes("--daily"))) process.exitCode = 1;
}
