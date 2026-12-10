/**
 * The desktop app with no window: staying alive for scheduled tasks, and starting at login.
 * What is decided, and why it differs per system, is in policy.ts; this file is the Electron side of it.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { app, Menu, nativeImage, Tray, type BrowserWindow } from "electron";
import { autostartEntry, autostartFile, closeHides, HIDDEN_FLAG, shelterOf, type Shelter } from "./policy";

/** The app's icon at 32 pixels, for the notification area. Kept here so it is there whatever the packaging does with files. */
const TRAY_ICON =
  "data:image/png;base64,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";

export interface BackgroundOptions {
  win(): BrowserWindow | undefined;
  /** How many scheduled tasks are switched on. */
  enabledTasks(): number;
  /** The "keep running when I close the window" setting. */
  keepRunning(): boolean;
  /** True once the user has asked to quit (or an update is installing): then nothing is held back. */
  quitting(): boolean;
  /** Brings the window back to the front. */
  show(): void;
  quit(): void;
  log(line: string): void;
}

export interface Background {
  readonly shelter: Shelter;
  /** For the window's "close" event: hides the window instead, when the app should stay for its tasks. */
  onClose(e: { preventDefault(): void }): void;
  /** The window is on screen again. */
  shown(): void;
  /** For a start at login: comes up without a window in the way, as far as this system allows. */
  startHidden(): void;
  /** Makes the system start CodeCork at login, or stops it doing so. `startup` is the check made at launch. */
  setLaunchAtLogin(on: boolean, startup?: boolean): void;
  dispose(): void;
}

export function installBackground(opts: BackgroundOptions): Background {
  // The override is for the tests, which run on one system and have to try the others' paths.
  const forced = process.env.CODECORK_SHELTER;
  const shelter: Shelter = forced === "dock" || forced === "tray" || forced === "none" ? forced : shelterOf(process.platform);
  let tray: Tray | undefined;

  /** Puts the icon in the notification area. False when that cannot be done: then the app must not hide, or it could not be found. */
  const showTray = (): boolean => {
    if (tray && !tray.isDestroyed()) return true;
    try {
      const icon = nativeImage.createFromDataURL(TRAY_ICON);
      if (icon.isEmpty()) throw new Error("the icon did not load");
      tray = new Tray(icon);
      const n = opts.enabledTasks();
      tray.setToolTip(n > 0 ? `CodeCork is running for ${n} scheduled task${n === 1 ? "" : "s"}` : "CodeCork");
      tray.setContextMenu(
        Menu.buildFromTemplate([
          { label: "Open CodeCork", click: () => opts.show() },
          { type: "separator" },
          { label: "Quit CodeCork", click: () => opts.quit() },
        ]),
      );
      tray.on("click", () => opts.show());
      return true;
    } catch (err) {
      opts.log(`tray: ${(err as Error).message}`);
      tray = undefined;
      return false;
    }
  };

  const dropTray = (): void => {
    if (tray && !tray.isDestroyed()) tray.destroy();
    tray = undefined;
  };

  return {
    shelter,
    onClose(e) {
      const win = opts.win();
      const enabledTasks = opts.enabledTasks();
      if (!win || win.isDestroyed() || !closeHides({ shelter, keepRunning: opts.keepRunning(), enabledTasks, quitting: opts.quitting() })) return;
      if (shelter === "tray" && !showTray()) return;
      e.preventDefault();
      // A full-screen window on macOS cannot be hidden until it has left full screen.
      if (win.isFullScreen()) {
        win.once("leave-full-screen", () => win.hide());
        win.setFullScreen(false);
      } else win.hide();
      opts.log(`window closed; still running for ${enabledTasks} scheduled task(s)`);
    },
    shown: dropTray,
    startHidden() {
      const win = opts.win();
      if (!win || win.isDestroyed()) return;
      if (shelter === "tray" && showTray()) return;
      // Nowhere to hide: start out of the way instead, where the taskbar or the Dock still shows it.
      if (shelter === "none") win.minimize();
      else win.show();
    },
    setLaunchAtLogin(on, startup = false) {
      // A development run would register the bare Electron program. Only the installed app does this.
      if (!app.isPackaged && !process.env.CODECORK_LOGIN_ITEM) {
        if (!startup && on) opts.log("open at login: only the installed app can register itself");
        return;
      }
      // At launch the setting is only ever put in force, never taken out: an entry the user made by hand stays.
      if (startup && !on) return;
      try {
        if (process.platform === "linux") {
          const file = autostartFile(process.env, os.homedir());
          if (on) {
            // An AppImage runs from a temporary mount: the file to start is the image itself.
            const program = process.env.APPIMAGE ?? process.execPath;
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, autostartEntry(program, [...(app.isPackaged ? [] : [app.getAppPath()]), HIDDEN_FLAG]));
          } else fs.rmSync(file, { force: true });
        } else app.setLoginItemSettings({ openAtLogin: on, ...(process.platform === "win32" ? { args: [HIDDEN_FLAG] } : {}) });
        if (!startup) opts.log(`open at login: ${on ? "on" : "off"}`);
      } catch (err) {
        opts.log(`open at login: ${(err as Error).message}`);
      }
    },
    dispose: dropTray,
  };
}
