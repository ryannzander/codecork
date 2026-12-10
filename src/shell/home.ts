/** The first screen: one box to describe an app, and the projects to go back to. Also shown over a project to start another. */
import { clampEffort, DEFAULT_EFFORT } from "../core/models";
import { createComposer, type Composer } from "./composer";
import { ago, h, iconBtn } from "./dom";
import { icons } from "./icons";
import { menu, toast } from "./menu";
import { leave } from "./motion";
import type { DirListing } from "./protocol";
import { app } from "./rpc";
import { openProject } from "./rail";
import { changed, state } from "./store";

const STARTERS = ["A habit tracker with streaks", "A coffee roaster landing page", "A kanban board", "A personal finance dashboard"];

let scratch = false;
let composer: Composer | null = null;
const el = h("div", { class: "home", hidden: true });
const recents = h("div", { class: "recents" });
const hintEl = h("div", { class: "hint" });
const backBtn = h("button", { type: "button", class: "btn ghost back", hidden: true, onclick: () => endScratch() }, "Back to the project");

export const homeShowing = (): boolean => !state.project || scratch;

/** Shows the home screen over the open project, to start a new one. */
export function startScratch(): void {
  scratch = true;
  render();
  composer?.focus();
}

export function endScratch(): void {
  if (!scratch) return;
  scratch = false;
  render();
}

/** Opens a folder as a project: the system's dialog in the app, a small browser of our own in a tab. */
export async function pickProject(): Promise<void> {
  const dir = state.desktop ? await app.pickFolder() : await folderDialog();
  if (!dir) return;
  if (await openProject(dir)) endScratch();
}

function folderDialog(): Promise<string | null> {
  return new Promise((resolve) => {
    let here: DirListing | null = null;
    const pathInput = h("input", { type: "text", spellcheck: "false", "aria-label": "Folder" });
    const list = h("div", { class: "folder-list" });
    const done = (value: string | null): void => {
      leave(backdrop);
      resolve(value);
    };
    let asked = 0;
    const load = async (dir?: string): Promise<void> => {
      const mine = ++asked;
      const typed = pathInput.value;
      let listing: DirListing;
      try {
        listing = await app.browse(dir);
      } catch {
        return;
      }
      // A listing that arrives late must not replace a newer one, or what was typed while it was on its way.
      if (mine !== asked) return;
      here = listing;
      if (pathInput.value === typed) pathInput.value = here.path;
      list.replaceChildren(
        ...(here.parent ? [h("button", { type: "button", class: "row", onclick: () => void load(here!.parent!) }, h("i", { class: "ic", html: icons.back }), h("span", { class: "name" }, ".."))] : []),
        ...here.dirs.map((name) => h("button", { type: "button", class: "row", onclick: () => void load(`${here!.path}/${name}`) }, h("i", { class: "ic", html: icons.folder }), h("span", { class: "name" }, name))),
        ...(here.dirs.length === 0 ? [h("div", { class: "empty" }, "No folders in here")] : []),
      );
      list.scrollTop = 0;
    };
    const box = h(
      "div",
      { class: "dialog", role: "dialog", "aria-modal": "true", "aria-label": "Open a folder" },
      h("div", { class: "dialog-title" }, "Open a folder"),
      pathInput,
      list,
      h("div", { class: "dialog-foot" }, h("button", { type: "button", class: "btn", onclick: () => done(null) }, "Cancel"), h("button", { type: "button", class: "btn primary", onclick: () => done(pathInput.value.trim() || null) }, "Open this folder")),
    );
    const backdrop = h("div", { class: "backdrop", onpointerdown: (e: PointerEvent) => e.target === backdrop && done(null) }, box);
    box.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Escape") done(null);
      if (e.key === "Enter" && e.target === pathInput) void load(pathInput.value.trim());
    });
    document.body.append(backdrop);
    void load(state.project?.path ? `${state.project.path}/..` : undefined);
    pathInput.focus();
  });
}

function render(): void {
  const show = homeShowing();
  el.hidden = !show;
  document.documentElement.classList.toggle("at-home", show);
  if (!show) return;
  backBtn.hidden = !state.project;
  hintEl.className = `hint${state.problem ? " bad" : ""}`;
  hintEl.textContent = state.problem ?? "Enter to build. CodeCork sets up the project, writes the code and shows it live.";
  const others = state.projects.filter((p) => !p.current).slice(0, 6);
  recents.replaceChildren(
    ...(others.length
      ? [
          h("div", { class: "recents-title" }, "Pick up where you left off"),
          h(
            "div",
            { class: "recents-grid" },
            ...others.map((p) =>
              h(
                "button",
                {
                  type: "button",
                  class: "recent",
                  title: p.path,
                  onclick: () => void openProject(p.path).then((ok) => ok && endScratch()),
                },
                h("i", { html: icons.folder }),
                h("span", { class: "name" }, p.name),
                h("span", { class: "path" }, p.path.replace(/^\/(Users|home)\/[^/]+/, "~")),
                p.running ? h("i", { class: "dot" }) : null,
              ),
            ),
          ),
        ]
      : []),
  );
  composer?.refresh();
  void ago;
}

export function createHome(): HTMLElement {
  const lead = h("button", { type: "button", class: "chip", onclick: () => leadMenu() });
  lead.innerHTML = `${icons.box}<span>New project</span>${icons.chevron}`;
  const leadMenu = (): void => {
    menu(lead, [
      { label: "Start from scratch", detail: `A new Next.js app in ${state.settings.projectsFolder.replace(/^\/(Users|home)\/[^/]+/, "~")}`, icon: icons.box, checked: true },
      { sep: true },
      ...state.projects.slice(0, 6).map((p) => ({ label: p.name, icon: icons.folder, run: () => void openProject(p.path).then((ok) => ok && endScratch()) })),
      ...(state.projects.length ? [{ sep: true }] : []),
      { label: "Open a folder…", icon: icons.folderPlus, run: () => void pickProject() },
    ], { above: true, cls: "wide" });
  };
  composer = createComposer({
    draftKey: "draft:home",
    lead,
    placeholder: () => "Describe the app you want to build",
    busy: () => false,
    config: () => {
      const s = state.settings;
      return { model: s.model, effort: clampEffort(s.model, s.effort) ?? DEFAULT_EFFORT, permission: s.permission };
    },
    setConfig: (patch) => void app.settings(patch),
    send: (out) => {
      void app.send({ text: out.text, images: out.images, scratch: true }).then((r) => {
        if ("error" in r) {
          toast(r.error, { bad: true });
          composer?.setText(out.text);
        } else endScratch();
      });
    },
    stop: () => undefined,
  });
  el.append(
    h(
      "div",
      { class: "home-inner" },
      h("div", { class: "home-top" }, backBtn),
      h("h1", {}, "What do you want to build?"),
      composer.el,
      h(
        "div",
        { class: "starters" },
        ...STARTERS.map((text) =>
          h(
            "button",
            {
              type: "button",
              class: "starter",
              onclick: () => {
                composer!.setText(text);
                composer!.focus();
              },
            },
            text,
          ),
        ),
      ),
      hintEl,
      h("div", { class: "home-open" }, h("button", { type: "button", class: "btn ghost", onclick: () => void pickProject() }, h("i", { html: icons.folderPlus }), "Open an existing project")),
      recents,
    ),
  );
  changed.on((prev) => {
    // A project opened while "new project" was showing because we just made it.
    if (prev.project?.path !== state.project?.path) scratch = false;
    render();
  });
  render();
  void iconBtn;
  return el;
}

export function focusHome(): void {
  composer?.focus();
}
