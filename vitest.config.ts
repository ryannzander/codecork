import { defineConfig } from "vitest/config";

// The Playwright suite (test/ui) and the real-CLI run (test/e2e) have their own runners.
export default defineConfig({
  test: {
    include: ["test/unit/**/*.test.ts", "test/host/**/*.test.ts", "test/app/**/*.test.ts"],
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
});
