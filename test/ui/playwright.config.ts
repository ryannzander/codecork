/**
 * The interface tests: a real browser against a real CodeCork server, with the
 * fake Claude CLI behind it.
 *
 *   node esbuild.mjs --only=shell && node esbuild.mjs --only=server
 *   npm run test:ui                      everything
 *   npm run test:ui -- window            one file
 *   MONKEY_SEEDS=1,2,3 npm run test:ui -- monkey
 */
import * as os from "node:os";
import * as path from "node:path";
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: __dirname,
  testMatch: "**/*.spec.ts",
  // Failure screenshots and other leftovers stay out of the repository.
  outputDir: process.env.CI ? path.join(__dirname, "../../.ui-results") : path.join(os.tmpdir(), "codecork-ui-results"),
  // Two at most: each worker runs a server, a dev server, a few CLI processes and a browser.
  workers: 2,
  fullyParallel: true,
  // A test that only passes the second time is a bug, in the test or in the app. A shared CI machine that
  // stalls for seconds at a time gets one more try; the report still names what needed it.
  retries: process.env.CI ? 1 : 0,
  forbidOnly: !!process.env.CI,
  timeout: 45_000,
  expect: { timeout: 6_000 },
  reporter: [[process.env.CI ? "dot" : "list"]],
  use: {
    viewport: { width: 1440, height: 900 },
    trace: "off",
    video: "off",
    screenshot: "only-on-failure",
    actionTimeout: 8_000,
    navigationTimeout: 15_000,
    permissions: ["clipboard-read", "clipboard-write"],
  },
});
