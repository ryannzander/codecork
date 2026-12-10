/**
 * Keeps the app up to date from GitHub releases.
 *
 * Where the app can replace itself (Windows installer, Linux AppImage, a
 * Developer ID-signed macOS build) electron-updater downloads and installs.
 * Everywhere else (unsigned macOS, a .deb, a development run) it only asks
 * GitHub whether a newer release exists and hands the window a link to it.
 * Nothing here throws into the caller: every failure ends as a state.
 */
import { execFile } from "node:child_process";
import * as path from "node:path";
import { app, net, shell } from "electron";
import type { AppUpdater } from "electron-updater";
import type { UpdateState } from "../shell/protocol";
import { isNewer, parseVersion } from "./version";

const REPO = "ryannzander/codecork";
const LATEST_RELEASE = `https://api.github.com/repos/${REPO}/releases/latest`;
const RELEASES_PAGE = `https://github.com/${REPO}/releases`;
const FIRST_CHECK_MS = 8_000;
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;

export interface UpdaterOptions {
  version: string;
  /** Shows the state in the window. */
  publish(state: UpdateState): void;
  /** The user's "keep CodeCork up to date" setting, read each time it matters. */
  auto(): boolean;
  log(line: string): void;
  /** Runs just before the app is replaced: everything it started has to be stopped by then. */
  beforeInstall(): Promise<void>;
}

export class Updater {
  private state: UpdateState = { state: "idle" };
  /** electron-updater, or null where the app cannot replace itself. Undefined until first needed. */
  private installer: AppUpdater | null | undefined;
  private checking: Promise<UpdateState> | undefined;
  private timers: NodeJS.Timeout[] = [];

  constructor(private readonly opts: UpdaterOptions) {}

  /** Checks shortly after launch and then every six hours, for as long as the setting is on. */
  start(): void {
    const tick = (): void => {
      if (this.opts.auto()) void this.check(false);
    };
    this.timers = [setTimeout(tick, FIRST_CHECK_MS), setInterval(tick, CHECK_EVERY_MS)];
    for (const t of this.timers) t.unref();
  }

  stop(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
  }

  /** Looks for a newer release. `manual` means the user asked, so a failure is shown instead of swallowed. */
  check(manual: boolean): Promise<UpdateState> {
    // A download in flight or an update waiting to be installed is further along than a check.
    if (this.state.state === "downloading" || this.state.state === "ready") return Promise.resolve(this.state);
    this.checking ??= this.find(manual).finally(() => (this.checking = undefined));
    return this.checking;
  }

  private async find(manual: boolean): Promise<UpdateState> {
    this.set({ state: "checking" });
    try {
      const installer = await this.selfInstaller();
      if (installer) {
        try {
          const found = await installer.checkForUpdates();
          if (!found?.isUpdateAvailable) return this.set({ state: "idle" });
          this.set({ state: "available", version: found.updateInfo.version });
          // Not awaited: whoever asked for the check gets an answer now, the download reports as it goes.
          if (this.opts.auto()) void this.download();
          return this.state;
        } catch (err) {
          // E.g. a release without the files electron-updater needs: a link is still better than nothing.
          this.opts.log(`update: self-update check failed, asking GitHub directly: ${message(err)}`);
        }
      }
      const latest = await this.latestRelease();
      return this.set(latest && isNewer(latest.version, this.opts.version) ? { state: "available", ...latest } : { state: "idle" });
    } catch (err) {
      this.opts.log(`update: check failed: ${message(err)}`);
      return this.set(manual ? { state: "error", detail: message(err) } : { state: "idle" });
    }
  }

  /** Downloads the update found by the last check, or opens its page where the app cannot install it. */
  async download(): Promise<UpdateState> {
    const { state, version, url } = this.state;
    if (state !== "available") return this.state;
    if (url || !this.installer) {
      void shell.openExternal(url ?? RELEASES_PAGE).catch(() => undefined);
      return this.state;
    }
    this.set({ state: "downloading", version, percent: 0 });
    try {
      await this.installer.downloadUpdate();
      return this.set({ state: "ready", version });
    } catch (err) {
      this.opts.log(`update: download failed: ${message(err)}`);
      return this.set({ state: "error", version, detail: message(err) });
    }
  }

  /** Quits and installs a downloaded update. Without one, this is the same as `download`. */
  async install(): Promise<UpdateState> {
    if (this.state.state !== "ready" || !this.installer) return this.download();
    try {
      await this.opts.beforeInstall();
      this.installer.quitAndInstall(false, true);
    } catch (err) {
      // The host is already down, so the app cannot carry on. The update still installs on the way out.
      this.opts.log(`update: install failed: ${message(err)}`);
      app.quit();
    }
    return this.state;
  }

  private set(state: UpdateState): UpdateState {
    this.state = state;
    try {
      this.opts.publish(state);
    } catch {
      // The window being gone is no reason to fail an update.
    }
    return state;
  }

  private async selfInstaller(): Promise<AppUpdater | null> {
    if (this.installer !== undefined) return this.installer;
    this.installer = null;
    if (!(await canSelfInstall())) return null;
    // Loaded only here: it reads the packaged app's update configuration as soon as it is touched.
    // It is a CommonJS module whose `autoUpdater` is a computed property, which a native `import()` only shows under `default`.
    const mod = await import("electron-updater");
    const autoUpdater = mod.autoUpdater ?? (mod as unknown as { default: typeof mod }).default.autoUpdater;
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = true;
    const log = (level: string) => (text?: unknown) => this.opts.log(`update: ${level}${String(text)}`);
    autoUpdater.logger = { info: log(""), warn: log("warning: "), error: log("error: ") };
    autoUpdater.on("download-progress", (p) => {
      const percent = Math.floor(p.percent);
      // One state per percent: each one is sent to the window.
      if (this.state.state === "downloading" && percent !== this.state.percent) this.set({ ...this.state, percent });
    });
    return (this.installer = autoUpdater);
  }

  /** The newest published release, straight from GitHub's public API. Sends nothing but the request itself. */
  private async latestRelease(): Promise<{ version: string; url: string } | null> {
    const res = await net.fetch(feed(), {
      headers: { accept: "application/vnd.github+json", "user-agent": "CodeCork-Updater" },
      credentials: "omit",
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
    // 404: nothing has been published yet.
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
    const release = (await res.json()) as { tag_name?: unknown; html_url?: unknown; draft?: unknown; prerelease?: unknown };
    const version = typeof release.tag_name === "string" ? release.tag_name.replace(/^v/, "") : "";
    if (release.draft || release.prerelease || !parseVersion(version)) return null;
    // The link is opened in the browser, so it has to be the project's own page whatever the answer says.
    const url = typeof release.html_url === "string" && release.html_url.startsWith(`https://github.com/${REPO}/`) ? release.html_url : RELEASES_PAGE;
    return { version, url };
  }
}

/** The tests point this at a local server; anything else is ignored. */
function feed(): string {
  const override = process.env.CODECORK_UPDATE_FEED;
  return override && /^http:\/\/127\.0\.0\.1:\d+\//.test(override) ? override : LATEST_RELEASE;
}

function message(err: unknown): string {
  return String((err as Error)?.message ?? err)
    .split("\n")[0]!
    .slice(0, 300);
}

async function canSelfInstall(): Promise<boolean> {
  if (!app.isPackaged) return false;
  if (process.platform === "win32") return true;
  // A .deb or an unpacked folder belongs to the package manager or the user, not to us.
  if (process.platform === "linux") return !!process.env.APPIMAGE;
  if (process.platform === "darwin") return signedMac();
  return false;
}

/** macOS only installs an update over an app signed with a Developer ID; ad-hoc and unsigned builds cannot. */
function signedMac(): Promise<boolean> {
  const bundle = path.resolve(process.execPath, "../../..");
  return new Promise((resolve) => {
    execFile("/usr/bin/codesign", ["-dv", "--verbose=2", bundle], { timeout: 5000 }, (err, _stdout, stderr) => {
      const team = /^TeamIdentifier=(.+)$/m.exec(String(stderr))?.[1]?.trim();
      resolve(!err && !!team && team !== "not set");
    });
  });
}
