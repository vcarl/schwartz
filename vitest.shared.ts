import { defineConfig } from "vitest/config"

/** Shared test settings; each project's vitest.config.ts re-exports this. */
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "test/**/*.test.ts"],
    passWithNoTests: true,
    sequence: { shuffle: true },
  },
})
