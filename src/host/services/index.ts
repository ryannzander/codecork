/** Everything the shell can call besides the `app` service itself. Each service lives in its own file. */
import type { App } from "../app";
import { claudeService } from "./claude";
import { cloudService } from "./cloud";
import { filesService } from "./files";
import { gitService } from "./git";
import { memoryService } from "./memory";
import { termService } from "./term";

export function registerServices(app: App): void {
  app.register("files", filesService(app));
  app.register("term", termService(app));
  app.register("git", gitService(app));
  app.register("cloud", cloudService(app));
  app.register("claude", claudeService(app));
  app.register("memory", memoryService(app));
}
