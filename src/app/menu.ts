/**
 * The application menu. macOS needs a real one (it is where Copy, Paste, Hide
 * and Quit live); Windows and Linux get none, and the window handles its few
 * shortcuts itself.
 *
 * The page owns most shortcuts: Cmd+W, K, P, B, J, E, N, T, R, 1-9, \, comma
 * and Shift+P must reach it, so nothing here may claim them. That is why
 * there is no "close" role (Cmd+W) and Reload has no accelerator.
 */
import { app, Menu, shell, type MenuItemConstructorOptions } from "electron";

export interface MenuActions {
  checkForUpdates(): void;
  zoom(delta: number): void;
  toggleFullScreen(): void;
  toggleDevTools(): void;
  reload(): void;
  closeWindow(): void;
  logFile: string;
}

const REPO = "https://github.com/ryannzander/codecork";

export function installMenu(actions: MenuActions): void {
  if (process.platform !== "darwin") {
    // Copy, paste and undo still work in the page without a menu; only macOS routes them through one.
    Menu.setApplicationMenu(null);
    return;
  }
  const template: MenuItemConstructorOptions[] = [
    {
      label: app.name,
      submenu: [
        { role: "about" },
        { label: "Check for Updates…", click: actions.checkForUpdates },
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    {
      label: "Edit",
      submenu: [{ role: "undo" }, { role: "redo" }, { type: "separator" }, { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "delete" }, { role: "selectAll" }],
    },
    {
      label: "View",
      submenu: [
        { label: "Actual Size", accelerator: "Cmd+0", click: () => actions.zoom(0) },
        { label: "Zoom In", accelerator: "Cmd+Plus", click: () => actions.zoom(0.5) },
        // Cmd+= is the same key without Shift, which is how most people press it.
        { label: "Zoom In", accelerator: "Cmd+=", click: () => actions.zoom(0.5), visible: false, acceleratorWorksWhenHidden: true },
        { label: "Zoom Out", accelerator: "Cmd+-", click: () => actions.zoom(-0.5) },
        { type: "separator" },
        { label: "Toggle Full Screen", accelerator: "Ctrl+Cmd+F", click: actions.toggleFullScreen },
        { type: "separator" },
        // No accelerator on Reload: Cmd+R belongs to the page.
        ...(app.isPackaged ? [] : [{ label: "Reload", click: actions.reload } satisfies MenuItemConstructorOptions]),
        { label: "Toggle Developer Tools", accelerator: "Alt+Cmd+I", click: actions.toggleDevTools },
      ],
    },
    {
      label: "Window",
      role: "window",
      submenu: [
        { role: "minimize" },
        { role: "zoom" },
        // Cmd+W closes a tab inside the app, so closing the window takes Shift as well.
        { label: "Close Window", accelerator: "Shift+Cmd+W", click: actions.closeWindow },
        { type: "separator" },
        { role: "front" },
      ],
    },
    {
      label: "Help",
      role: "help",
      submenu: [
        { label: "CodeCork on GitHub", click: () => void shell.openExternal(REPO) },
        { label: "Report a Problem", click: () => void shell.openExternal(`${REPO}/issues`) },
        { type: "separator" },
        { label: "Show Log File", click: () => shell.showItemInFolder(actions.logFile) },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
