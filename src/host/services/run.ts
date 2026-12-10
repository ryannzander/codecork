/**
 * The open project's Run setting, as the preview pane edits it: what starts the preview, where, and with what.
 *
 * Everything the window sends is checked here before it is kept, because what is kept is later started as a
 * program. Saving a setting is also the user's approval to run it; nothing else approves a command.
 */
import type { App, Service } from "../app";
import { cleanRun, folderProblem, isDetected, type RunConfig, type RunInfo, type StoredRun } from "../run";

export interface RunApi {
  /** Looks at the project again and says what its preview is. Null on the home screen. */
  look(): RunInfo | null;
  /** Saves the setting and starts it. This is the user saying "run this". */
  set(config: RunConfig): Promise<{ ok: true } | { error: string }>;
  /** Forgets the setting: the project is looked at afresh and asks again. */
  reset(): Promise<void>;
  /** Runs the install command again, then restarts the preview. */
  reinstall(): Promise<{ ok: true } | { error: string }>;
}

export function runService(app: App): Service {
  // The agent may have just written the project's first page or dev script: the preview pane offers it without a reopen.
  app.hooks.on("turn-end", (dir: string) => app.refreshRun(dir));

  const api: RunApi = {
    look: () => {
      const s = app.session();
      if (!s) return null;
      app.refreshRun(s.root);
      return s.run?.info ?? null;
    },
    set: async (input) => {
      const s = app.session();
      if (!s) return { error: "No project is open" };
      const config = cleanRun(input);
      if (!config) return { error: explain(input) };
      const problem = folderProblem(s.root, config);
      if (problem) return { error: problem };
      if (config.kind === "own") {
        app.store.patch(s.root, { devServerUrl: config.url });
      } else {
        const stored: StoredRun = { ...config };
        // Taken as detection proposed it: when the project later calls for something else, the user is asked again.
        if (config.kind !== "none" && isDetected(s.root, config)) stored.auto = true;
        const before = app.store.project(s.root)?.run;
        if (before?.installed && before.installed === config.install && before.cwd === config.cwd) stored.installed = before.installed;
        app.store.patch(s.root, { devServerUrl: undefined, run: stored });
      }
      await app.rewirePreview(s.root);
      return { ok: true };
    },
    reset: async () => {
      const s = app.session();
      if (!s) return;
      app.store.patch(s.root, { devServerUrl: undefined, run: undefined });
      await app.rewirePreview(s.root);
    },
    reinstall: async () => {
      const s = app.session();
      if (!s) return { error: "No project is open" };
      if (!s.dev || !s.run?.spec?.install) return { error: "This project has no install command" };
      void s.dev.reinstall();
      return { ok: true };
    },
  };
  return api as unknown as Service;
}

/** Says which part of a setting was refused, in words for the person who typed it. */
function explain(input: unknown): string {
  const v = (input && typeof input === "object" ? input : {}) as Partial<Record<keyof RunConfig, unknown>>;
  const one = (c: Partial<RunConfig>): boolean => cleanRun({ kind: "command", command: "x", ...c }) !== null;
  if (v.kind !== "command" && v.kind !== "static" && v.kind !== "own" && v.kind !== "none") return "Unknown kind of preview";
  if (v.kind === "command" && (typeof v.command !== "string" || !v.command.trim())) return "Type the command that starts the project";
  if (v.kind === "own" && (typeof v.url !== "string" || !v.url.trim())) return "Type the address your server answers at";
  if (!one({ url: v.url as string })) return "Use an address on this computer, like http://localhost:3000";
  if (!one({ cwd: v.cwd as string })) return "The folder must be inside the project";
  if (!one({ env: v.env as Record<string, string> })) return "A variable needs a name made of letters, digits and _, and a value on one line";
  if (!one({ command: v.command as string }) || !one({ install: v.install as string })) return "A command must be a single line";
  return "That setting cannot be used";
}
