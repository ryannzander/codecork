import { defineConfig } from "vitest/config";

// The Playwright suite (test/ui) and the real-CLI run (test/e2e) have their own runners.
export default defineConfig({
  test: {
    include: ["test/unit/**/*.test.ts", "test/host/**/*.test.ts", "test/app/**/*.test.ts"],
    // The suites start real processes (dev servers, the scripted CLI); more workers only make them fight.
    maxWorkers: 2,
    minWorkers: 1,
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
});
