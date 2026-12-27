import { startStack } from "../src/harness.ts"

/** vitest globalSetup: one stack for the run, removed afterwards even when tests fail. */
export default async () => startStack()
