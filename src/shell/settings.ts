/** Settings, in one sheet. Every control saves as it changes; there is no Save button to forget. */
import { EFFORT_LABEL, EFFORTS, modelInfo, PERMISSION_LABEL, PERMISSIONS } from "../core/models";
import { all as allCommands, pretty, run as runCommand } from "./commands";
import { debounce, h } from "./dom";
import { icons } from "./icons";
import { keepTabInside, toast } from "./menu";
import { leave as fadeOut } from "./motion";
import type { AppSettings } from "./protocol";
import { app, call } from "./rpc";
import { changed, state } from "./store";

let close: (() => void) | null = null;

type Key = keyof AppSettings;

function row(label: string, detail: string, control: HTMLElement): HTMLElement {
  return h("label", { class: "set-row" }, h("span", { class: "set-text" }, h("span", { class: "set-label" }, label), detail ? h("span", { class: "set-detail" }, detail) : null), control);
}

function toggle(key: Key): HTMLElement {
  const input = h("input", { type: "checkbox", class: "switch", "data-key": key });
  input.checked = !!state.settings[key];
  input.addEventListener("change", () => void app.settings({ [key]: input.checked }));
  return input;
}

function select(key: Key, options: [string, string][]): HTMLElement {
  const el = h("select", { "data-key": key }, ...options.map(([value, label]) => h("option", { value }, label)));
  el.value = String(state.settings[key]);
  el.addEventListener("change", () => void app.settings({ [key]: el.value }));
  return el;
}

function text(key: Key, placeholder = ""): HTMLElement {
  const el = h("input", { type: "text", spellcheck: "false", placeholder, "data-key": key });
  el.value = String(state.settings[key] ?? "");
  const push = debounce(() => void app.settings({ [key]: el.value.trim() }), 400);
  el.addEventListener("input", push);
  el.addEventListener("blur", () => push.flush());
  return el;
}

function number(key: Key, min: number, max: number): HTMLElement {
  const el = h("input", { type: "number", min, max, "data-key": key });
  el.value = String(state.settings[key]);
  el.addEventListener("change", () => void app.settings({ [key]: Number(el.value) }));
  return el;
}

function section(title: string, ...rows: (HTMLElement | null)[]): HTMLElement {
  return h("section", { class: "set-section" }, h("h3", {}, title), ...rows);
}

function modelOptions(current: string): [string, string][] {
  const known = state.models.map((m): [string, string] => [m.id, m.older ? `${m.name} (older)` : m.name]);
  const aliases: [string, string][] = [
    ["haiku", "Haiku (latest)"],
    ["sonnet", "Sonnet (latest)"],
    ["opus", "Opus (latest)"],
  ];
  const all = [...aliases, ...known];
  return all.some(([id]) => id === current) ? all : [[current, modelInfo(current).name], ...all];
}

export function openSettings(): void {
  if (close) return;
  const s = state.settings;
  const rules = h("div", { class: "rules" });
  const drawRules = (): void => {
    rules.replaceChildren(
      ...(state.rules.length
        ? state.rules.map((r) => h("div", { class: "rule" }, h("code", {}, r), h("button", { type: "button", class: "icon-btn", title: "Stop allowing this", "aria-label": `Stop allowing ${r}`, html: icons.x, onclick: () => void app.removeRule(r) })))
        : [h("div", { class: "set-detail" }, state.project ? "Nothing yet. Choose “Always allow” when the agent asks to run a command." : "Open a project to see its allowed commands.")]),
    );
    // Removing a rule removes the button that had the keyboard. The dialog takes it, or it would fall
    // behind the dialog, where Escape no longer closes it.
    if (backdrop.isConnected && document.activeElement === document.body) sheet.focus({ preventScroll: true });
  };
  const version = h("span", { class: "set-detail" });
  const drawVersion = (): void => {
    const u = state.update;
    version.textContent = `Version ${state.version}${u?.state === "checking" ? " · checking…" : u?.state === "available" ? ` · ${u.version} is available` : u?.state === "ready" ? ` · ${u.version} is ready to install` : u?.state === "error" ? ` · could not check (${u.detail ?? "offline"})` : ""}`;
  };
  /** Closes the sheet and runs a command that opens something behind it. */
  const leave = (command: string): void => {
    done();
    runCommand(command);
  };
  const keys = allCommands()
    .filter((c) => c.keys?.length)
    .map((c) => h("div", { class: "key-row" }, h("span", {}, c.title), h("span", { class: "key-list" }, ...c.keys!.slice(0, 2).map((k) => h("kbd", {}, pretty(k))))));

  const body = h(
    "div",
    { class: "settings-body" },
    section(
      "Claude",
      row("Model for new chats", "Each chat can also choose its own.", select("model", modelOptions(s.model))),
      row("Effort", "How long the model thinks before it answers.", select("effort", EFFORTS.map((e) => [e, EFFORT_LABEL[e]]))),
      row("Permissions", "What the agent may do without asking.", select("permission", PERMISSIONS.map((p) => [p, PERMISSION_LABEL[p]]))),
      row("Claude Code command", "The CLI CodeCork runs. It must already be logged in.", text("claudePath", "claude")),
      state.project
        ? h(
            "div",
            { class: "set-row" },
            h("span", { class: "set-text" }, h("span", { class: "set-label" }, "Memory, skills and tools"), h("span", { class: "set-detail" }, "What Claude remembers between chats, and what it can use in this project.")),
            h("button", { type: "button", class: "btn", "data-open": "memory", onclick: () => leave("memory.open") }, "Memory"),
            h("button", { type: "button", class: "btn", "data-open": "session", onclick: () => leave("claude.capabilities") }, "Skills and tools"),
          )
        : null,
    ),
    section(
      "Select to edit",
      row("Selection key", "Hold it and drag a box in the preview.", select("modifier", [["alt", state.platform === "mac" ? "Option ⌥" : "Alt"], ["ctrl", "Control"], ["meta", state.platform === "mac" ? "Command ⌘" : "Windows"], ["shift", "Shift"]])),
      row("Quick tweaks (Enter)", "Small visual changes, answered in about a second.", select("quickModel", modelOptions(s.quickModel))),
      row("Full tasks", "Changes that need the agent to read around first.", select("fullModel", modelOptions(s.fullModel))),
      row("Send a picture of the selection", "More context for quick tweaks, a little slower.", toggle("quickCrop")),
      row("Map selections to code", "Stamps JSX with its source location while the dev server runs.", toggle("stamping")),
    ),
    section(
      "Allowed commands in this project",
      rules,
    ),
    section(
      "Appearance",
      row("Theme", "", select("theme", [["dark", "Dark"], ["light", "Light"], ["system", "Match the system"]])),
      row("Code and terminal text size", "", number("fontSize", 10, 24)),
      row("Reduce motion", "Things appear in place instead of sliding and growing.", select("reduceMotion", [["system", "Match the system"], ["on", "On"], ["off", "Off"]])),
    ),
    section(
      "Editor and terminal",
      row("Save files as you type", "", toggle("autosave")),
      row("Shell", "Leave empty for your login shell.", text("shell", "/bin/zsh")),
    ),
    section(
      "Dictation",
      row("Speech model", "Downloaded once, the first time you dictate, then runs on this computer: your voice is never sent anywhere. Larger is more accurate and slower.", select("voiceModel", [["tiny", "Tiny (fastest, smallest download)"], ["base", "Base"], ["small", "Small (most accurate, largest download)"]])),
    ),
    section(
      "Notifications",
      row("Tell me when a turn finishes", "Only while CodeCork is in the background.", toggle("notify")),
      row("Play a sound", "", toggle("sound")),
    ),
    state.desktop
      ? section(
          "Scheduled tasks",
          row("Open CodeCork when I log in", "Tasks run only while CodeCork is running.", toggle("launchAtLogin")),
          state.platform === "linux" ? null : row("Keep running when I close the window", "While a scheduled task is switched on.", toggle("keepRunning")),
        )
      : null,
    section(
      "Projects",
      row("New projects folder", "Where “Start from scratch” puts them.", text("projectsFolder")),
      row("Worktrees folder", "Where “New chat in a worktree” puts them. Empty keeps them with CodeCork's own data, outside your projects.", text("worktreesFolder")),
    ),
    section(
      "Updates",
      row("Check for updates automatically", "", toggle("autoUpdate")),
      h(
        "div",
        { class: "set-row" },
        version,
        h("button", { type: "button", class: "btn", onclick: () => void call("native", "checkForUpdates").then(() => undefined, () => toast("Updates are checked in the desktop app")) }, "Check now"),
      ),
    ),
    section("Keyboard shortcuts", h("div", { class: "keys" }, ...keys)),
  );
  const sheet = h(
    "div",
    { class: "dialog settings", role: "dialog", "aria-modal": "true", "aria-label": "Settings" },
    h("div", { class: "dialog-head" }, h("div", { class: "dialog-title" }, "Settings"), h("button", { type: "button", class: "icon-btn", title: "Close", "aria-label": "Close", html: icons.x, onclick: () => done() })),
    body,
  );
  const backdrop = h("div", { class: "backdrop", onpointerdown: (e: PointerEvent) => e.target === backdrop && done() }, sheet);
  const off = changed.on(() => {
    drawRules();
    drawVersion();
    // Reflect changes made elsewhere (the model picker) without disturbing the field being typed in.
    for (const el of body.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-key]")) {
      if (el === document.activeElement) continue;
      const value = state.settings[el.dataset.key as Key];
      if (el instanceof HTMLInputElement && el.type === "checkbox") el.checked = !!value;
      else el.value = String(value ?? "");
    }
  });
  const restore = document.activeElement as HTMLElement | null;
  const done = (): void => {
    (document.activeElement as HTMLElement | null)?.blur?.();
    fadeOut(backdrop);
    off();
    close = null;
    restore?.focus?.();
  };
  close = done;
  sheet.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") done();
    keepTabInside(sheet, e);
  });
  sheet.tabIndex = -1;
  drawRules();
  drawVersion();
  document.body.append(backdrop);
  sheet.querySelector<HTMLElement>("select, input")?.focus();
}

export function closeSettings(): void {
  close?.();
}
