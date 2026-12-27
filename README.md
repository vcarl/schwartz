# schwartz

A mesh of operator-run machines that run inference workloads, starting with LLM evaluation, under a deter-and-detect trust model. [`docs/SPEC.md`](docs/SPEC.md) is the authoritative description of the system.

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
| `pnpm e2e` | Tests in `test-e2e/`; start the stack first: `docker compose up -d --wait` |

## Layout

See SPEC §9.3. In short: `apps/` ships to other people's machines or browsers, `services/` is what the owner deploys, `packages/` is shared code, `content/` is eval authoring. Only `packages/*` may be depended on.
