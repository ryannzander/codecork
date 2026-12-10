/**
 * Renders build/icon.svg to build/icon.png (1024x1024, transparent corners).
 * electron-builder makes the .icns, .ico and Linux icons from that PNG.
 *
 *   node build/render-icon.mjs
 */
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const { chromium } = createRequire(import.meta.url)("playwright");
const here = (name) => fileURLToPath(new URL(name, import.meta.url));

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1024, height: 1024 }, deviceScaleFactor: 1 });
  await page.setContent(`<style>html,body{margin:0;background:transparent}svg{display:block}</style>${fs.readFileSync(here("icon.svg"), "utf8")}`);
  await page.screenshot({ path: here("icon.png"), omitBackground: true });
} finally {
  await browser.close();
}
