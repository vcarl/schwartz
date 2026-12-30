# Work on the code

Start with the [specification](SPEC.md): each section says how much of it exists, and a change in behavior changes it first.

Requires the Node version in [`.node-version`](../.node-version) and pnpm. These two lines get pnpm in the pinned version; repeat the second in a new terminal.

```sh
npm ci --prefix apps/worker/image/pnpm
export PATH="$PWD/apps/worker/image/pnpm/node_modules/.bin:$PATH"
```

```sh
pnpm install
pnpm check        # what CI runs, but for `pnpm e2e` and ShellCheck on the worker's scripts
pnpm fix          # apply formatting, lint fixes and import sorting
```

| Command | Checks |
|---|---|
| `pnpm lint` | Biome: formatting, lint rules, import order, no Effect 3 imports |
| `pnpm boundaries` | Workspace dependency rules derived from the spec (`tools/boundaries.mjs`) |
| `pnpm typecheck` | TypeScript 7, strict, per project (Nx-cached) |
| `pnpm test` | Vitest per project (Nx-cached) |
| `pnpm e2e` | Tests in `test-e2e/`. `tools/e2e` starts and removes its own compose stack (project `e2e`, ports 55433 and 58083; override with `SCHWARTZ_STACK`, `SCHWARTZ_PG_PORT`, `SCHWARTZ_S3_PORT`) and runs the real coordinator and worker (browser tests need Chromium: set `CHROMIUM`, or `playwright-core install chromium`; `join-linux` needs Docker and network, `node-guide` follows [NODE.md](NODE.md) and needs both too, `update-docker` needs Docker, and `join-macos` runs only on a Mac); other projects' e2e tests need `docker compose up -d --wait` first. CI runs `tools/e2e` and the others in two jobs |
| `pnpm smoke <model.gguf>` | The first real run (needs `RUNTIME_DIR` and `SCHWARTZ_ALLOW_MODEL_RUN=1`; refuses while any llama-server, oMLX server or `main.ts run` process is running). Crashes the worker after 2 of 6 executions and requires the restart to keep its ticket |
| `REVIEW_DIR=/tmp/review pnpm e2e` | Also records, for judging a change by looking: `videos.html`, `traces/`, `screenshots.html`, `transcript/join-transcript.md` (and `logs/` for failed tests). Needs Playwright's ffmpeg (`playwright-core install ffmpeg`); without it the video is skipped with a message. `REVIEW_DIR=/tmp/review pnpm demo` adds `demo.md`. CI uploads these |
| `pnpm demo` | One job through the same harness; prints the receipt and usage record |

## Layout

See SPEC §9.3. In short: `apps/` ships to other people's machines or browsers, `services/` is what the owner deploys and `packages/` is shared code. Only `packages/*` may be depended on.
