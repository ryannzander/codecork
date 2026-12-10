/** One box that finds anything: a command, a chat, a project, a file. Type ">" for commands only, "#" to search inside files. */
import { all as allCommands, comboOf, get as getCommand, normalize, pretty, run } from "./commands";
import { baseName, debounce, dirName, fuzzy, h } from "./dom";
import { icons } from "./icons";
import { leave, settleHeight } from "./motion";
import { call } from "./rpc";
import { openProject } from "./rail";
import { state } from "./store";
import { openChat, openFile } from "./workspace";

interface Entry {
  label: string;
  detail?: string;
  icon: string;
  hint?: string;
  group: string;
  run: () => void;
}

let close: (() => void) | null = null;
let files: { root: string; list: string[] } | null = null;

export type PaletteMode = "all" | "commands" | "files";

export function openPalette(mode: PaletteMode = "all"): void {
  close?.();
  const input = h("input", { type: "text", spellcheck: "false", placeholder: mode === "files" ? "Go to a file" : "Search files, chats and commands", "aria-label": "Search" });
  input.value = mode === "commands" ? ">" : "";
  const list = h("div", { class: "palette-list", role: "listbox" });
  const box = h("div", { class: "palette", role: "dialog", "aria-modal": "true", "aria-label": "Search" }, h("div", { class: "palette-input" }, h("i", { html: icons.search }), input), list);
  const backdrop = h("div", { class: "backdrop top", onpointerdown: (e: PointerEvent) => e.target === backdrop && done() }, box);
  let entries: Entry[] = [];
  let pick = 0;
  let grepSeq = 0;
  const restore = document.activeElement as HTMLElement | null;

  const done = (then?: () => void): void => {
    leave(backdrop);
    close = null;
    // The keyboard goes back to where it was first: a command that does not move it then leaves it there,
    // instead of nowhere.
    restore?.focus?.();
    then?.();
  };
  close = () => done();

  const root = state.project?.path;
  if (root && files?.root !== root) {
    files = null;
    void call<string[]>("files", "all").then((l) => {
      files = { root, list: l };
      draw();
    }, () => undefined);
  }

  const commandEntries = (): Entry[] => allCommands().map((c) => ({ label: c.title, icon: icons.command, hint: c.keys?.[0] ? pretty(c.keys[0]) : undefined, group: c.group ?? "Commands", run: () => run(c.id) }));
  const chatEntries = (): Entry[] => state.chats.map((c) => ({ label: c.title, icon: icons.chat, group: "Chats", run: () => openChat(c.id) }));
  const projectEntries = (): Entry[] => state.projects.filter((p) => !p.current).map((p) => ({ label: p.name, detail: p.path, icon: icons.folder, group: "Projects", run: () => void openProject(p.path) }));
  const fileEntries = (): Entry[] => (files?.list ?? []).map((f) => ({ label: baseName(f), detail: dirName(f), icon: icons.file, group: "Files", run: () => openFile(f) }));

  const rank = (items: Entry[], q: string, cap: number): Entry[] =>
    q
      ? items
          .map((e) => ({ e, s: fuzzy(q, e.detail ? `${e.detail}/${e.label}` : e.label) }))
          .filter((x) => x.s >= 0)
          .sort((a, b) => b.s - a.s)
          .slice(0, cap)
          .map((x) => x.e)
      : items.slice(0, cap);

  const grep = debounce((q: string) => {
    const seq = ++grepSeq;
    void call<{ file: string; line: number; text: string }[]>("files", "grep", q).then((hits) => {
      if (seq !== grepSeq || !backdrop.isConnected) return;
      entries = hits.slice(0, 60).map((hit) => ({ label: hit.text, detail: `${hit.file}:${hit.line}`, icon: icons.search, group: "In files", run: () => openFile(hit.file, hit.line) }));
      pick = 0;
      paint(q.length < 2 ? "Type at least two letters" : "Nothing found");
    }, () => undefined);
  }, 160);

  const draw = (): void => {
    const raw = input.value;
    if (raw.startsWith("#")) {
      grep(raw.slice(1).trim());
      return;
    }
    grepSeq++;
    const q = raw.replace(/^>/, "").trim();
    if (raw.startsWith(">")) entries = rank(commandEntries(), q, 50);
    else if (mode === "files") entries = rank(fileEntries(), q, 50);
    else if (!q) entries = [...chatEntries().slice(0, 5), ...commandEntries().slice(0, 40)];
    else entries = [...rank(fileEntries(), q, 8), ...rank(chatEntries(), q, 5), ...rank(commandEntries(), q, 8), ...rank(projectEntries(), q, 4)];
    pick = Math.min(pick, Math.max(0, entries.length - 1));
    paint(mode === "files" && !files ? "Reading the project…" : "Nothing matches");
  };

  const paint = (emptyText: string): void => {
    let group = "";
    const nodes: HTMLElement[] = [];
    entries.forEach((e, i) => {
      if (e.group !== group) {
        group = e.group;
        nodes.push(h("div", { class: "cap" }, group));
      }
      nodes.push(
        h(
          "button",
          { type: "button", role: "option", "aria-selected": String(i === pick), class: `item${i === pick ? " on" : ""}`, "data-i": i, onclick: () => done(e.run), onpointermove: () => i !== pick && select(i) },
          h("i", { class: "ic", html: e.icon }),
          h("span", { class: "text" }, h("span", { class: "label" }, e.label), e.detail ? h("span", { class: "detail" }, e.detail) : null),
          e.hint ? h("kbd", {}, e.hint) : null,
        ),
      );
    });
    // A shorter or longer list of results eases to its new height instead of jumping.
    const height = list.offsetHeight;
    list.replaceChildren(...(nodes.length ? nodes : [h("div", { class: "empty" }, emptyText)]));
    settleHeight(list, height);
    list.querySelector(".item.on")?.scrollIntoView({ block: "nearest" });
  };

  const select = (i: number): void => {
    list.querySelector(".item.on")?.classList.remove("on");
    pick = i;
    const node = list.querySelector(`.item[data-i="${i}"]`);
    node?.classList.add("on");
    node?.scrollIntoView({ block: "nearest" });
  };

  input.addEventListener("input", () => {
    pick = 0;
    draw();
  });
  box.addEventListener("keydown", (e) => {
    e.stopPropagation();
    // The shortcut that opened it puts it away again.
    const combo = comboOf(e);
    const opener = ["app.palette", "app.commands", "app.quickOpen"].some((id) => getCommand(id)?.keys?.some((k) => normalize(k) === combo));
    if (e.key === "Escape" || opener) {
      e.preventDefault();
      done();
    } else if (e.key === "ArrowDown" || (e.key === "n" && e.ctrlKey)) {
      e.preventDefault();
      if (entries.length) select((pick + 1) % entries.length);
    } else if (e.key === "ArrowUp" || (e.key === "p" && e.ctrlKey)) {
      e.preventDefault();
      if (entries.length) select((pick - 1 + entries.length) % entries.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const entry = entries[pick];
      if (entry) done(entry.run);
    }
  });
  document.body.append(backdrop);
  draw();
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}

export function closePalette(): void {
  close?.();
}
