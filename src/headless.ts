/**
 * Runs the whole loop without VS Code: proxy, overlay, Claude, edits written
 * straight to disk. Used by the end-to-end tests and handy for trying the
 * preview in a normal browser.
 *
 *   node dist/headless.js --root examples/next-app --target http://localhost:3000
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { FsEditor } from "./core/fsEditor";
import { projectContext } from "./core/project";
import { PreviewProxy } from "./core/proxy";
import { TaskManager, type Settings } from "./core/tasks";

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

async function main(): Promise<void> {
  const root = path.resolve(arg("root", process.cwd()));
  const target = arg("target", "http://localhost:3000");
  const log = (line: string): void => console.log(`[codecork +${String(Date.now() % 100000).padStart(5, "0")}] ${line}`);

  const settings: Settings = {
    claudeCommand: arg("claude", "claude"),
    quickModel: arg("quick-model", "haiku"),
    fullModel: arg("full-model", "sonnet"),
    chatModel: arg("chat-model", "sonnet"),
    quickCrop: false,
    modifier: "alt",
    subscriptionOnly: true,
    projectContext: projectContext(root),
  };

  const overlayFile = path.join(__dirname, "overlay.js");
  const proxy = new PreviewProxy({
    target,
    port: Number(arg("port", "0")),
    overlay: () => fs.readFileSync(overlayFile),
    greeting: () => tasks.greeting(),
  });
  const tasks = new TaskManager({
    editor: new FsEditor(root, log),
    send: (msg) => proxy.broadcast(msg),
    log,
    settings: () => settings,
    scratch: path.join(os.tmpdir(), "codecork"),
  });
  proxy.on("message", (msg) => tasks.onMessage(msg));

  await tasks.start();
  const port = await proxy.start();
  console.log(`CODECORK_READY http://127.0.0.1:${port}`);

  const stop = (): void => {
    tasks.dispose();
    void proxy.stop().then(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
