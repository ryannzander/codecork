/**
 * The decisions behind "keep running for scheduled tasks" and "open at login", kept apart from
 * Electron so they can be tested as plain functions.
 *
 * Scheduled tasks only run while CodeCork does, so the desktop app can stay alive with no window:
 *
 * - macOS: the app stays in the Dock. Clicking the Dock icon brings the window back; Quit ends it.
 * - Windows: the app stays as an icon in the notification area (the tray). Clicking it brings the
 *   window back; its menu has Quit.
 * - Linux: closing the window quits, as it always has. A tray icon is not something every Linux
 *   desktop shows (GNOME hides them without an extension), and an app that is running with no
 *   window and no icon cannot be found or quit. The interface says so and suggests minimising.
 */

/** Where the app can live with no window: the Dock, a tray icon, or nowhere. */
export type Shelter = "dock" | "tray" | "none";

export function shelterOf(platform: string): Shelter {
  return platform === "darwin" ? "dock" : platform === "win32" ? "tray" : "none";
}

/**
 * True when closing the window should hide it and leave the app running. Only while there is
 * something to stay for (a task that is switched on), only where the app can be found again, and
 * never when the user has asked to quit.
 */
export function closeHides(o: { shelter: Shelter; keepRunning: boolean; enabledTasks: number; quitting: boolean }): boolean {
  return !o.quitting && o.keepRunning && o.shelter !== "none" && o.enabledTasks > 0;
}

/** Set by the entry that starts CodeCork at login, so it comes up without a window in the way. */
export const HIDDEN_FLAG = "--hidden";

export function startsHidden(argv: readonly string[]): boolean {
  return argv.slice(1).includes(HIDDEN_FLAG);
}

/** Linux: the file that makes a desktop session start a program at login. */
export function autostartFile(env: { XDG_CONFIG_HOME?: string }, home: string): string {
  const base = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.startsWith("/") ? env.XDG_CONFIG_HOME : `${home.replace(/\/+$/, "")}/.config`;
  return `${base.replace(/\/+$/, "")}/autostart/codecork.desktop`;
}

/** One argument of an `Exec=` line, quoted as the desktop entry rules ask. */
function quote(arg: string): string {
  // Two layers, as the desktop entry rules have them: inside double quotes these four take a backslash,
  // and then every backslash is doubled because the whole value is read as a string first. A literal
  // percent sign is doubled too, or it would be taken for a field code.
  const quoted = arg.replace(/(["`$\\])/g, "\\$1").replace(/\\/g, "\\\\");
  // A line break would end the key: it is written the way the format spells one.
  return `"${quoted.replace(/%/g, "%%").replace(/\n/g, "\\n").replace(/\r/g, "\\r")}"`;
}

/** Linux: the contents of that file for a program and its arguments. */
export function autostartEntry(program: string, args: readonly string[] = []): string {
  return ["[Desktop Entry]", "Type=Application", "Name=CodeCork", "Comment=Starts CodeCork so its scheduled tasks can run", `Exec=${[program, ...args].map(quote).join(" ")}`, "Terminal=false", "X-GNOME-Autostart-enabled=true", ""].join("\n");
}
