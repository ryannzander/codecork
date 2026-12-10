/**
 * The desktop app's main process. It starts the host (the app itself, served
 * on a loopback address), opens one window on it, and supplies what only a
 * desktop program can: folder dialogs, the menu, updates, a clean exit.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { app, dialog, nativeTheme, shell } from "electron";
import { startHost, type Host, type Service } from "../host";
import { schedulerOf } from "../host/services/schedule";
import { installBackground } from "./background";
import { adoptShellEnv } from "./env";
import { describe, openLog } from "./log";
import { installMenu } from "./menu";
import { startsHidden } from "./policy";
import { Updater } from "./updater";
import { createWindow, type AppWindow } from "./window";

declare const __VERSION__: string;

/** How long the host gets to stop dev servers and agents before the app leaves anyway. */
const STOP_TIMEOUT_MS = 8000;

// Lets the speech recogniser use more than one thread when it runs without a graphics card.
app.commandLine.appendSwitch("enable-features", "SharedArrayBuffer");

// A development run keeps its own data and its own instance lock, so it can sit next to the installed app.
if (!app.isPackaged && !app.commandLine.hasSwitch("user-data-dir")) app.setPath("userData", `${app.getPath("userData")}-dev`);

const log = openLog(path.join(app.getPath("userData"), "logs", "main.log"), !app.isPackaged);
let host: Host | undefined;
/** Set while the host is coming up, so a quit in that moment still stops it. */
let hostStarting: Promise<Host> | undefined;
let view: AppWindow | undefined;
let updater: Updater | undefined;
/** A folder asked for before the host was up. */
let pendingOpen: string | undefined;
let stopped: Promise<void> | undefined;
/** Quit has been asked for; `exiting` is set once the host is down and the app may really go. */
let quitting = false;
let exiting = false;

/** The first folder named on a command line. Flags, and the app's own path in a development run, are not folders to open. */
function folderFrom(argv: string[], cwd: string): string | undefined {
  for (const arg of argv.slice(1)) {
    if (arg.startsWith("-")) continue;
    const full = path.resolve(cwd, arg);
    if (!app.isPackaged && full === path.resolve(app.getAppPath())) continue;
    try {
      if (fs.statSync(full).isDirectory()) return full;
    } catch {
      // Not a path at all.
    }
  }
  return undefined;
}

function focus(): void {
  const win = view?.win;
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function open(folder: string | undefined): void {
  if (!folder) return;
  if (!host) {
    pendingOpen = folder;
    return;
  }
  const running = host;
  running.app.openProject(folder).then(
    (result) => {
      if ("error" in result) log(`open ${folder}: ${result.error}`);
      // Never opened before: the window asks, and opens it on a yes.
      else if ("confirm" in result) running.app.push("app", "confirm-open", { path: result.confirm });
    },
    (err) => log(`open ${folder}: ${describe(err)}`),
  );
}

/** Stops the host, once. Resolves even if the host does not: quitting must not hang on a stuck child. */
function stopHost(): Promise<void> {
  stopped ??= (async () => {
    updater?.stop();
    const timeout = new Promise<void>((resolve) => setTimeout(resolve, STOP_TIMEOUT_MS).unref());
    const stop = async (): Promise<void> => {
      const running = host ?? (await hostStarting?.catch(() => undefined));
      await running?.stop();
    };
    await Promise.race([stop().catch((err) => log(`stop: ${describe(err)}`)), timeout]);
    log("stopped");
  })();
  return stopped;
}

/** Leaves, after everything the host started has been stopped. */
function quit(): void {
  if (quitting) return;
  quitting = true;
  if (view && !view.win.isDestroyed()) view.win.hide();
  void stopHost().then(() => {
    exiting = true;
    // On a later turn of the loop: this can run inside the very `before-quit` that was just cancelled,
    // and Electron would count a quit made there as cancelled too.
    setImmediate(() => app.quit());
  });
}

function nativeService(): Service {
  const win = () => view!.win;
  return {
    checkForUpdates: () => updater!.check(true),
    downloadUpdate: () => updater!.download(),
    installUpdate: () => updater!.install(),
    // Deferred, so the call is answered before the window goes.
    quit: () => void setImmediate(quit),
    relaunch: () => {
      // An AppImage runs from a temporary mount: the file to start again is the image itself.
      app.relaunch(process.env.APPIMAGE ? { execPath: process.env.APPIMAGE, args: process.argv.slice(1) } : undefined);
      setImmediate(quit);
    },
    toggleFullScreen: () => {
      win().setFullScreen(!win().isFullScreen());
      return win().isFullScreen();
    },
    zoom: (delta: number) => view!.zoom(typeof delta === "number" && Number.isFinite(delta) ? delta : 0),
    devtools: () => win().webContents.toggleDevTools(),
    // The window may be hidden while the app stays for its scheduled tasks; a notification brings it back.
    show: () => focus(),
  };
}

async function start(): Promise<void> {
  log(`CodeCork ${app.getVersion()} starting (electron ${process.versions.electron}, ${process.platform} ${process.arch}${app.isPackaged ? "" : ", development"})`);
  // Dialog-free: an error in a background task is logged, and the app carries on.
  process.on("uncaughtException", (err) => log(`uncaught: ${describe(err)}`));
  process.on("unhandledRejection", (err) => log(`unhandled rejection: ${describe(err)}`));
  app.on("child-process-gone", (_e, details) => log(`${details.type} process gone: ${details.reason}`));

  pendingOpen = folderFrom(process.argv, process.cwd());
  // macOS: a folder dropped on the Dock icon, or "Open With". It can arrive before the app is ready.
  app.on("open-file", (e, file) => {
    e.preventDefault();
    open(file);
    focus();
  });
  app.on("second-instance", (_e, argv, cwd) => {
    open(folderFrom(argv, cwd));
    focus();
  });
  // One window: closing it ends the app, on macOS too. (While scheduled tasks are switched on the
  // window is hidden instead of closed, so this does not fire: see background.ts.)
  app.on("window-all-closed", quit);
  // macOS: a click on the Dock icon while the window is hidden.
  app.on("activate", focus);
  // Cmd+Q, the Dock, a logout, SIGTERM: all arrive here. The quit is held until the host has stopped.
  app.on("before-quit", (e) => {
    if (exiting) return;
    e.preventDefault();
    quit();
  });

  // The login shell is asked while Electron gets ready; the host must not start before PATH is right.
  await Promise.all([app.whenReady(), adoptShellEnv(log)]);
  if (stopped) return;
  if (process.platform === "win32") app.setAppUserModelId("dev.codecork.app");

  const dist = path.join(__dirname, "..");
  // `next dev` loads the stamping hook with plain Node, which cannot read inside the app archive.
  const stampDir = app.isPackaged ? path.join(dist.replace(/app\.asar(?=[\\/]|$)/, "app.asar.unpacked"), "stamp") : path.join(dist, "stamp");
  if (!fs.existsSync(path.join(stampDir, "preload.cjs"))) log(`warning: no stamping hook in ${stampDir}; selections will not map to source`);
  hostStarting = startHost({
    dataDir: app.getPath("userData"),
    dist,
    stampDir,
    version: typeof __VERSION__ === "string" ? __VERSION__ : app.getVersion(),
    desktop: true,
    // The same address every launch, so what the window keeps in browser storage (the speech model) is still there next time.
    preferPort: app.isPackaged ? 48137 : 48138,
    open: pendingOpen,
    // A folder can reach the app from a double-click in a file manager: it is asked about like any other new one.
    trustOpen: false,
    confirmNewFolders: true,
    log,
    platform: {
      pickFolder: async () => {
        const result = await dialog.showOpenDialog(view!.win, { title: "Open a project", properties: ["openDirectory", "createDirectory"] });
        return result.canceled ? null : (result.filePaths[0] ?? null);
      },
      openExternal: (url) => {
        if (/^https?:\/\//i.test(url)) void shell.openExternal(url).catch((err) => log(`open ${url}: ${(err as Error).message}`));
      },
      reveal: (file) => shell.showItemInFolder(file),
      trash: (file) => shell.trashItem(file),
    },
  });
  host = await hostStarting;
  pendingOpen = undefined;
  // Quit was asked for while the host was starting: it is being stopped, and there is nothing to show.
  if (stopped) return;
  log(`host on port ${host.port}, stamping hook in ${stampDir}`);

  const core = host.app;
  updater = new Updater({
    version: app.getVersion(),
    publish: (state) => core.setUpdate(state),
    auto: () => core.settings.get().autoUpdate,
    log,
    // The new version starts while this one is still leaving: it must not find the lock held.
    beforeInstall: async () => {
      await stopHost();
      exiting = true;
      app.releaseSingleInstanceLock();
    },
  });
  core.register("native", nativeService());

  let theme = core.settings.get().theme;
  view = createWindow({
    url: host.url,
    origin: host.origin,
    stateFile: path.join(app.getPath("userData"), "window.json"),
    dark: theme === "dark" || (theme === "system" && nativeTheme.shouldUseDarkColors),
    hidden: startsHidden(process.argv),
    log,
  });
  // Scheduled tasks only run while the app does: with one switched on, closing the window hides it.
  const background = installBackground({
    win: () => view?.win,
    enabledTasks: () => schedulerOf(core)?.enabledCount() ?? 0,
    keepRunning: () => core.settings.get().keepRunning,
    quitting: () => quitting || exiting,
    show: focus,
    quit,
    log,
  });
  view.win.on("close", (e) => background.onClose(e));
  view.win.on("show", () => background.shown());
  if (startsHidden(process.argv)) background.startHidden();
  let atLogin = core.settings.get().launchAtLogin;
  background.setLaunchAtLogin(atLogin, true);
  core.listen((msg) => {
    if (msg.type !== "state" || msg.state.settings.launchAtLogin === atLogin) return;
    atLogin = msg.state.settings.launchAtLogin;
    background.setLaunchAtLogin(atLogin);
  });
  // The host tells its windows about every change; the only one that matters here is the theme.
  core.listen((msg) => {
    if (msg.type !== "state" || msg.state.settings.theme === theme) return;
    theme = msg.state.settings.theme;
    view?.retheme();
  });
  nativeTheme.on("updated", () => view?.retheme());
  installMenu({
    // From the menu there is no button to show the answer on, so "nothing new" and failures get a dialog.
    checkForUpdates: () =>
      void updater?.check(true).then((found) => {
        if ((found.state !== "idle" && found.state !== "error") || !view || view.win.isDestroyed()) return;
        const idle = found.state === "idle";
        void dialog.showMessageBox(view.win, {
          type: idle ? "info" : "warning",
          message: idle ? "CodeCork is up to date" : "Could not check for updates",
          detail: idle ? `Version ${app.getVersion()} is the newest there is.` : found.detail,
        });
      }),
    zoom: (delta) => void view?.zoom(delta),
    toggleFullScreen: () => view?.win.setFullScreen(!view.win.isFullScreen()),
    toggleDevTools: () => view?.win.webContents.toggleDevTools(),
    reload: () => view?.win.webContents.reload(),
    closeWindow: () => view?.win.close(),
    logFile: log.file,
  });
  updater.start();
}

if (app.requestSingleInstanceLock()) {
  start().catch((err) => {
    log(`startup failed: ${describe(err)}`);
    dialog.showErrorBox("CodeCork could not start", `${(err as Error)?.message ?? err}\n\nDetails are in ${log.file}`);
    void stopHost().then(() => app.exit(1));
  });
} else {
  // Another CodeCork is running: it has been handed this command line and comes to the front.
  app.quit();
}
