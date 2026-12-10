/** Everything the shell can call besides the `app` service itself. Each service lives in its own file. */
import type { App } from "../app";
import { claudeService } from "./claude";
import { cloudService } from "./cloud";
import { filesService } from "./files";
import { gitService } from "./git";
import { prService } from "./pr";
import { scheduleService } from "./schedule";
import { runService } from "./run";
import { memoryService } from "./memory";
import { termService } from "./term";
import { worktreesService } from "./worktrees";

export function registerServices(app: App): void {
  app.register("files", filesService(app));
  app.register("term", termService(app));
  app.register("git", gitService(app));
  app.register("cloud", cloudService(app));
  app.register("pr", prService(app));
  app.register("schedule", scheduleService(app));
  app.register("run", runService(app));
  app.register("worktrees", worktreesService(app));
  app.register("claude", claudeService(app));
  app.register("memory", memoryService(app));
}
