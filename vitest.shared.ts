import { defineConfig } from "vitest/config"

/** Shared test settings; each project's vitest.config.ts re-exports this. */
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "test/**/*.test.ts"],
    passWithNoTests: true,
    // Shared CI runners are slow; a test that needs more than this is the real problem.
    testTimeout: 30_000,
    sequence: { shuffle: true },
  },
})
