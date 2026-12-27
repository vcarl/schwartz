# schwartz

A mesh of operator-run machines that run inference workloads, starting with LLM evaluation, under a deter-and-detect trust model. [`docs/SPEC.md`](docs/SPEC.md) is the authoritative description of the system.

To run a machine for a node, follow [`docs/JOIN.md`](docs/JOIN.md).

## Development

Requires the Node version in `.node-version` and pnpm (version pinned in `package.json`).

```sh
pnpm install
pnpm check        # everything CI runs
pnpm fix          # apply formatting, lint fixes and import sorting
```

| Command | Checks |
|---|---|
| `pnpm lint` | Biome: formatting, lint rules, import order, no Effect 3 imports |
| `pnpm boundaries` | Workspace dependency rules derived from the spec (`tools/boundaries`) |
| `pnpm typecheck` | TypeScript 7, strict, per project (Nx-cached) |
| `pnpm test` | Vitest per project (Nx-cached) |
| `pnpm e2e` | Tests in `test-e2e/`. `tools/e2e` starts and removes its own compose stack (project `e2e`, ports 55433 and 58083; override with `SCHWARTZ_STACK`, `SCHWARTZ_PG_PORT`, `SCHWARTZ_S3_PORT`) and runs the real coordinator, verifier and worker (browser tests need Chromium: set `CHROMIUM`, or `playwright-core install chromium`; `join-linux` needs Docker and network, and `join-macos` runs only on a Mac); other projects' e2e tests need `docker compose up -d --wait` first |
| `pnpm smoke <model.gguf>` | The first real run (needs `RUNTIME_DIR` and `SCHWARTZ_ALLOW_MODEL_RUN=1`; refuses while any llama-server, oMLX server or `main.ts run` process is running). Crashes the worker after 2 of 6 executions and requires the restart to keep its ticket |
| `pnpm demo` | One job through the same harness; prints the receipt, grades and usage record |

## Layout

See SPEC §9.3. In short: `apps/` ships to other people's machines or browsers, `services/` is what the owner deploys, `packages/` is shared code, `content/` is eval authoring. Only `packages/*` may be depended on.
