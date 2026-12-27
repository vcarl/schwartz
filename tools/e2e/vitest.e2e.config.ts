import { defineConfig } from "vitest/config"

/** Each test builds its own database and bucket on one shared stack, started by `stack.ts`. */
export default defineConfig({
  test: {
    include: ["test-e2e/**/*.test.ts"],
    globalSetup: ["test-e2e/stack.ts"],
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
})
