import { defineConfig } from "vitest/config"

/** Settings for tests that need the compose stack; run with `pnpm e2e`. */
export default defineConfig({
  test: {
    include: ["test-e2e/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
})
