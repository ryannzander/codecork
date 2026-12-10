/** The desktop app's decisions about staying alive without a window and starting at login. */
import { describe, expect, it } from "vitest";
import { autostartEntry, autostartFile, closeHides, HIDDEN_FLAG, shelterOf, startsHidden } from "../../src/app/policy";
import { sanitize } from "../../src/host/settings";

describe("staying alive for scheduled tasks", () => {
  it("has somewhere to stay on macOS and Windows, and nowhere on Linux", () => {
    expect(shelterOf("darwin")).toBe("dock");
    expect(shelterOf("win32")).toBe("tray");
    expect(shelterOf("linux")).toBe("none");
    expect(shelterOf("freebsd")).toBe("none");
  });

  it("hides the window instead of closing it only when there is a task to stay for and a way back", () => {
    const yes = { shelter: "dock" as const, keepRunning: true, enabledTasks: 1, quitting: false };
    expect(closeHides(yes)).toBe(true);
    expect(closeHides({ ...yes, shelter: "tray" })).toBe(true);
    // Each of these alone is enough to let the window close, which ends the app.
    expect(closeHides({ ...yes, enabledTasks: 0 })).toBe(false);
    expect(closeHides({ ...yes, keepRunning: false })).toBe(false);
    expect(closeHides({ ...yes, shelter: "none" })).toBe(false);
    expect(closeHides({ ...yes, quitting: true })).toBe(false);
  });

  it("knows a start at login by its flag, and not by a folder that happens to be called that", () => {
    expect(startsHidden(["/opt/CodeCork/codecork", HIDDEN_FLAG])).toBe(true);
    expect(startsHidden(["electron", ".", "--no-sandbox", "--hidden"])).toBe(true);
    expect(startsHidden(["/opt/CodeCork/codecork"])).toBe(false);
    expect(startsHidden(["--hidden"])).toBe(false);
    expect(startsHidden(["codecork", "/home/me/--hidden-project"])).toBe(false);
  });
});

describe("opening at login on Linux", () => {
  it("puts the entry where desktop sessions look for it", () => {
    expect(autostartFile({}, "/home/me")).toBe("/home/me/.config/autostart/codecork.desktop");
    expect(autostartFile({ XDG_CONFIG_HOME: "/data/config/" }, "/home/me")).toBe("/data/config/autostart/codecork.desktop");
    // A relative value is not a valid one: the default is used.
    expect(autostartFile({ XDG_CONFIG_HOME: "config" }, "/home/me/")).toBe("/home/me/.config/autostart/codecork.desktop");
  });

  it("writes an entry that starts the program hidden", () => {
    const text = autostartEntry("/opt/CodeCork/codecork", [HIDDEN_FLAG]);
    expect(text.split("\n")).toEqual(["[Desktop Entry]", "Type=Application", "Name=CodeCork", "Comment=Starts CodeCork so its scheduled tasks can run", 'Exec="/opt/CodeCork/codecork" "--hidden"', "Terminal=false", "X-GNOME-Autostart-enabled=true", ""]);
  });

  it("quotes a path so that nothing in it is read as a command, a variable or a field code", () => {
    const line = (program: string): string => autostartEntry(program).split("\n").find((l) => l.startsWith("Exec="))!;
    expect(line("/home/me/My Apps/CodeCork.AppImage")).toBe('Exec="/home/me/My Apps/CodeCork.AppImage"');
    expect(line('/tmp/a"b')).toBe('Exec="/tmp/a\\\\"b"');
    expect(line("/tmp/$HOME`id`")).toBe('Exec="/tmp/\\\\$HOME\\\\`id\\\\`"');
    expect(line("/tmp/100%/x")).toBe('Exec="/tmp/100%%/x"');
    expect(line("/tmp/back\\slash")).toBe('Exec="/tmp/back\\\\\\\\slash"');
    // One line, whatever the name: a line break would start a new key.
    expect(line("/tmp/a\nType=Link")).toBe('Exec="/tmp/a\\nType=Link"');
    expect(autostartEntry("/tmp/a\nb\r", ["--x"]).split(/[\r\n]/).length).toBe(autostartEntry("/tmp/ab", ["--x"]).split(/[\r\n]/).length);
  });
});

describe("the two settings", () => {
  it("default to not opening at login and to staying for tasks, and only take true or false", () => {
    expect(sanitize({})).toMatchObject({ launchAtLogin: false, keepRunning: true });
    expect(sanitize({ launchAtLogin: true, keepRunning: false })).toMatchObject({ launchAtLogin: true, keepRunning: false });
    expect(sanitize({ launchAtLogin: "yes", keepRunning: 0 })).toMatchObject({ launchAtLogin: false, keepRunning: true });
  });
});
