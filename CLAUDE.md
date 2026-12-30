# schwartz

- `docs/SPEC.md` is authoritative. Code follows it; a change in behavior changes the spec first, in the same PR. Cite sections as `SPEC §x.y` in comments and rule messages.
- Run `pnpm check` before committing; it is exactly what CI runs (plus `biome ci` in place of `biome check`). `pnpm e2e` (needs Docker) is the M0 acceptance test and runs in two CI jobs of its own (`e2e-packages`, and `e2e` for `tools/e2e`).
- Stack (SPEC §9.1): TypeScript 7, Effect 4 everywhere, pnpm workspace + Nx. Never add an Effect 3 package (`@effect/schema`, `@effect/platform`, `@effect/sql`, ...); `effect` and `@effect/*` come from the pnpm catalog only.
- Shared dependency versions live in the `catalog:` in `pnpm-workspace.yaml` (`catalogMode: strict`).
- Only `packages/*` may be depended on. Dependency rules that come from the spec (e.g. worker code never reaches `@schwartz/db-schema`) live in `tools/boundaries.mjs`; add a rule there with a spec citation, and a violation of it to `PLANTED`, when the spec implies one.
- Workspace packages export TypeScript source directly (`"exports": "./src/index.ts"`); there is no build step for libraries.
- License: AGPL-3.0-only (`LICENSE`, `NOTICE`). The predecessor is AGPL-3.0-only too, so its code ports as is; third-party material it vendors (see its NOTICE) needs its own NOTICE entry here before it is copied.
- Commit messages: conventional style (`feat(coordinator): ...`, `docs(spec): ...`).
