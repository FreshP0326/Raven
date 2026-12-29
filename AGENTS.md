# AGENTS.md

## Fast Verification Commands
- `pnpm typecheck` — type-check client, server, and JS scripts (`pnpm typecheck:force` bypasses cache when present).
- `pnpm lint` — ESLint across the repo (cached locally in `node_modules/.cache/raven-eslint/`; `pnpm lint:force` runs clean).
- `pnpm test:changed` — run Vitest only for changed files during iteration; `pnpm test` runs the full suite.
- `pnpm build` — build client (`dist-client/`) and server (`dist-server/`).
- `pnpm verify:entries` — verify CLI and Desktop launch, reuse, ownership boundaries, and shutdown.

## Windows Search & Shell Guidelines
- **Always pass an explicit path to `rg`** (for example, `rg -n "pattern" src tests scripts` or `rg -n "pattern" .`). Omitting the path argument in non-TTY shells on Windows can hang waiting on stdin for minutes.
- **Avoid recursive root listings** (`Get-ChildItem -Recurse` or `find .`). `.audit/` and `data/` contain 120,000+ generated and runtime files; scope queries to `src`, `tests`, `scripts`, or `docs`.
- Binary font subsets and documentation screenshots are excluded from `rg`/`fd` via `.ignore` without affecting `git`.

## Optional Git Speedups on Windows
```powershell
git config core.fsmonitor true
git config core.untrackedCache true
```
