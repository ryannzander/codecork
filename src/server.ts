/**
 * CodeCork without the desktop window: the same app, served to a browser.
 * The UI tests drive it this way, and it is handy on a machine you reach over SSH.
 *
 *   node dist/server.js [--port 4780] [--data <dir>] [--open <project>] [--token <t>] [--claude <path>]
 */
import * as os from "node:os";
import * as path from "node:path";
import { startHost } from "./host";

declare const __VERSION__: string;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const quiet = process.argv.includes("--quiet");
  const log = (line: string): void => {
    if (!quiet) console.log(`[codecork +${String(Date.now() % 100000).padStart(5, "0")}] ${line}`);
  };
  const host = await startHost({
    dataDir: arg("data") ?? process.env.CODECORK_DATA ?? path.join(os.homedir(), ".codecork"),
    dist: __dirname,
    version: typeof __VERSION__ === "string" ? __VERSION__ : "dev",
    port: Number(arg("port") ?? 4780),
    token: arg("token"),
    open: arg("open"),
    confirmNewFolders: true,
    // For scripted runs: start a project's detected command without the first look.
    runUnasked: process.argv.includes("--trust-run"),
    fresh: process.argv.includes("--fresh"),
    log,
  });
  const claude = arg("claude");
  if (claude) host.app.settings.update({ claudePath: claude });
  console.log(`CODECORK_READY ${host.url}`);

  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    void host.stop().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
