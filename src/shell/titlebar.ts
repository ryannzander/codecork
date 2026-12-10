/** The strip across the top: sidebar toggle, the project, a way into every command, and quick pane toggles. */
import { hint, run } from "./commands";
import { h, iconBtn } from "./dom";
import { icons } from "./icons";
import { menu } from "./menu";
import { call } from "./rpc";
import { openProject, railOpen, setRail } from "./rail";
import { pickProject, startScratch } from "./home";
import { changed, state } from "./store";
import { dock, status } from "./workspace";
import * as tree from "./layout/tree";
import { split } from "./panes";

const project = h("button", { type: "button", class: "project", onclick: () => projectMenu() });
const center = h("button", { type: "button", class: "command-pill", onclick: () => run("app.palette") });
const statusEl = h("span", { class: "status" });
const update = h("button", { type: "button", class: "update", hidden: true });
const toggles = h("div", { class: "toggles" });

function projectMenu(): void {
  menu(project, [
    { cap: "Projects" },
    ...state.projects.slice(0, 10).map((p) => ({ label: p.name, detail: p.path.replace(/^\/(Users|home)\/[^/]+/, "~"), icon: icons.folder, checked: p.current, run: () => void openProject(p.path) })),
    { sep: true },
    { label: "New project", icon: icons.plus, run: () => startScratch() },
    { label: "Open a folder…", icon: icons.folderPlus, run: () => void pickProject() },
    ...(state.project ? [{ label: "Close this project", icon: icons.home, run: () => run("project.close") }] : []),
  ], { cls: "wide" });
}

function renderUpdate(): void {
  const u = state.update;
  const show = !!u && (u.state === "available" || u.state === "downloading" || u.state === "ready");
  update.hidden = !show;
  if (!u || !show) return;
  if (u.state === "ready") {
    update.textContent = "Restart to update";
    update.title = `Version ${u.version ?? ""} is ready`;
    update.onclick = () => void call("native", "installUpdate").catch(() => undefined);
  } else if (u.state === "downloading") {
    update.textContent = `Updating… ${Math.round(u.percent ?? 0)}%`;
    update.title = `Downloading version ${u.version ?? ""}`;
    update.onclick = null;
  } else {
    update.textContent = `Update to ${u.version ?? "the new version"}`;
    update.title = u.url ? "Opens the download page" : "Downloads in the background";
    update.onclick = () => {
      if (u.url) void call("app", "openExternal", u.url);
      else void call("native", "downloadUpdate").catch(() => undefined);
    };
  }
}

function renderToggles(): void {
  const l = dock.layout;
  const has = (kind: string): boolean => tree.panes(l).some((p) => split(p).kind === kind);
  const btn = (icon: string, title: string, command: string, on: boolean): HTMLElement => {
    const b = iconBtn(icon, `${title}  ${hint(command)}`.trim(), () => run(command), on ? "on" : "");
    b.setAttribute("aria-pressed", String(on));
    return b;
  };
  toggles.hidden = !state.project;
  toggles.replaceChildren(
    btn(icons.globe, "Preview", "view.preview", has("preview")),
    btn(icons.code, "Code", "view.code", has("file")),
    btn(icons.terminal, "Terminal", "view.terminal", has("term")),
    iconBtn(icons.layout, "Layouts", (e) =>
      menu(e.currentTarget as HTMLElement, [
        { label: "Chat only", hint: hint("layout.chat"), run: () => run("layout.chat") },
        { label: "Chat and preview", hint: hint("layout.preview"), run: () => run("layout.preview") },
        { label: "Chat, preview and code", hint: hint("layout.code"), run: () => run("layout.code") },
        { sep: true },
        { label: "Make panes the same size", run: () => run("window.equalize") },
        { label: "Reset the layout", run: () => run("layout.reset") },
      ], { align: "right" }),
    ),
  );
}

function render(): void {
  project.hidden = false;
  project.innerHTML = "";
  project.append(h("span", {}, state.project?.name ?? "CodeCork"), h("i", { html: icons.chevron }));
  center.replaceChildren(h("i", { html: icons.search }), h("span", {}, "Search files, chats and commands"), h("kbd", {}, hint("app.palette")));
  renderUpdate();
  renderToggles();
}

export function createTitlebar(): HTMLElement {
  const bar = h(
    "header",
    { class: "titlebar" },
    h("div", { class: "left" }, iconBtn(icons.sidebar, `Sidebar  ${hint("view.rail")}`, () => setRail(!railOpen()), "rail-toggle"), project),
    h("div", { class: "mid" }, center, statusEl),
    h("div", { class: "right" }, update, toggles),
  );
  changed.on(render);
  dock.changed.on(renderToggles);
  status.on((text) => {
    statusEl.textContent = text ?? "";
    bar.classList.toggle("has-status", !!text);
  });
  render();
  return bar;
}
