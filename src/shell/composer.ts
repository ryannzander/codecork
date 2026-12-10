/**
 * The message box: text, images, @-mentioned files, dictation, and the chips
 * that choose the model, the effort and how much the agent may do unasked.
 * The chat pane and the home screen both use it.
 */
import type { Usage } from "../core/chat";
import { EFFORT_HINT, EFFORT_LABEL, modelInfo, PERMISSION_HINT, PERMISSION_LABEL, PERMISSIONS, type Effort, type ModelInfo, type Permission } from "../core/models";
import { hint, register } from "./commands";
import { baseName, compact, dirName, esc, fuzzy, h, iconBtn } from "./dom";
import { icons } from "./icons";
import { closePopover, menu, popover, toast } from "./menu";
import { call } from "./rpc";
import { attachSlash, type SlashActions } from "./slash";
import { mod, save, saved, state } from "./store";

export interface Config {
  model: string;
  effort: Effort;
  permission: Permission;
}

export interface Outgoing {
  text: string;
  images: string[];
  files: string[];
}

export interface ComposerOptions {
  /** Where the draft is kept between restarts. */
  draftKey: string;
  placeholder: () => string;
  busy: () => boolean;
  config: () => Config;
  setConfig: (patch: Partial<Config>) => void;
  send: (out: Outgoing) => void;
  stop: () => void;
  usage?: () => Usage | undefined;
  /** Offer project files after "@". Off on the home screen, where there is no project yet. */
  mentions?: boolean;
  /** Extra chips at the start of the tray (the home screen's project picker). */
  lead?: HTMLElement;
  /** Offer the session's commands after "/" and a memory note after "#". Unset, both are just text (the home screen has no session yet). */
  slash?: Omit<SlashActions, "model">;
}

export interface Composer {
  el: HTMLElement;
  focus(): void;
  /** Redraw chips and the send button after state changed. */
  refresh(): void;
  setText(text: string): void;
  text(): string;
  /** Adds text at the cursor (dictation, a quoted error). */
  insert(text: string): void;
}

const MAX_IMAGES = 6;
const MAX_IMAGE_BYTES = 5_000_000;

/** Dictation, loaded the first time the microphone is used. */
interface Dictation {
  toggle(): void;
  stop(): void;
}
type DictationState = "idle" | "loading" | "listening" | "transcribing" | "error";

// From the keyboard, dictation starts and stops in the message box being typed in.
register({
  id: "chat.dictate",
  title: "Dictate a message",
  group: "Chat",
  keys: ["mod+shift+d"],
  // The box being typed in, else the first one on screen (a hidden pane keeps its own).
  run: () => (document.querySelector<HTMLElement>(".composer:focus-within .mic") ?? [...document.querySelectorAll<HTMLElement>(".composer .mic")].find((b) => b.offsetParent))?.click(),
});
const micTitle = (): string => `Dictate  ${hint("chat.dictate")}`.trim();

export function createComposer(opts: ComposerOptions): Composer {
  let images: string[] = [];
  let history = -1;
  let stash = "";
  let dictation: Dictation | null = null;
  let mentionClose: (() => void) | null = null;
  /** Redraws the model menu while it is open, so a choice shows as soon as the chat has taken it. */
  let modelDraw: (() => void) | null = null;

  const thumbs = h("div", { class: "thumbs" });
  const input = h("textarea", { rows: "1", spellcheck: "false", "aria-label": "Message" });
  const fileInput = h("input", { type: "file", accept: "image/*", multiple: true, hidden: true });
  const modelChip = h("button", { class: "chip", type: "button", title: "Model and effort", onclick: () => modelMenu() });
  const permChip = h("button", { class: "chip", type: "button", title: "What the agent may do without asking", onclick: () => permissionMenu() });
  const cloudBtn = iconBtn(icons.cloud, `Run in the cloud instead  ${mod()}Alt+Enter`, () => toCloud(), "to-cloud");
  const ring = h("button", { class: "ring", type: "button", title: "Context window", hidden: true, onclick: () => usagePopover() });
  const micBtn = iconBtn(icons.mic, micTitle(), () => void dictate(), "mic");
  const sendBtn = h("button", { class: "send", type: "button", onclick: () => (opts.busy() && !input.value.trim() && images.length === 0 ? opts.stop() : send()) });
  const tray = h(
    "div",
    { class: "tray" },
    iconBtn(icons.plus, "Attach an image", () => fileInput.click()),
    opts.lead ?? null,
    permChip,
    cloudBtn,
    h("span", { class: "grow" }),
    ring,
    modelChip,
    micBtn,
    sendBtn,
  );
  const box = h(
    "div",
    {
      class: "composer",
      onclick: (e: MouseEvent) => {
        if (!(e.target as HTMLElement).closest("button, textarea, .popover")) input.focus();
      },
    },
    thumbs,
    input,
    tray,
    fileInput,
  );

  // ---- text -------------------------------------------------------------------

  const grow = (): void => {
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 240)}px`;
  };
  // Saved on every change: the store already spaces the writes out and flushes them when the window
  // closes, so text typed a moment before quitting is still there next time.
  const persist = (): void => save(opts.draftKey, input.value || null);
  const slash = opts.slash
    ? attachSlash({ box, input, actions: { ...opts.slash, model: () => modelMenu() }, changed: () => { grow(); persist(); renderSend(); }, send: () => send() })
    : null;

  input.value = saved(opts.draftKey, "");
  input.addEventListener("input", () => {
    history = -1;
    grow();
    persist();
    renderSend();
    maybeMention();
    // One list at a time: while files are being offered after "@", the command list waits.
    if (!mentionClose) slash?.update();
  });
  input.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (mentionKey(e)) return;
    if (slash?.key(e)) return;
    if (e.key === "Enter" && e.altKey && (e.metaKey || e.ctrlKey) && !e.shiftKey) {
      // Hand the message to Claude Code in the cloud instead of running it here.
      e.preventDefault();
      toCloud();
    } else if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      send();
    } else if (e.key === "Escape" && opts.busy() && !input.value) {
      e.preventDefault();
      opts.stop();
    } else if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
      // Walk through earlier messages, but only from an empty box or while already walking.
      const sent = saved<string[]>("sent", []);
      if (!sent.length || (input.value && history < 0)) return;
      // One press per message: the arrow walks whenever the caret has no line left to move to.
      // Inside a recalled message of several lines it first moves through the lines, as it would anywhere.
      const firstLine = !input.value.slice(0, input.selectionStart).includes("\n");
      const lastLine = !input.value.slice(input.selectionEnd).includes("\n");
      if (e.key === "ArrowUp" && firstLine) {
        if (history < 0) stash = input.value;
        history = Math.min(sent.length - 1, history + 1);
      } else if (e.key === "ArrowDown" && history >= 0 && lastLine) {
        history--;
      } else return;
      e.preventDefault();
      input.value = history < 0 ? stash : sent[sent.length - 1 - history]!;
      grow();
      renderSend();
    }
  });
  input.addEventListener("paste", (e) => {
    const files = [...(e.clipboardData?.files ?? [])];
    if (files.some((f) => f.type.startsWith("image/"))) {
      e.preventDefault();
      addImages(files);
    }
  });
  box.addEventListener("dragover", (e) => {
    if (e.dataTransfer?.types.includes("Files")) {
      e.preventDefault();
      box.classList.add("drop");
    }
  });
  box.addEventListener("dragleave", () => box.classList.remove("drop"));
  box.addEventListener("drop", (e) => {
    box.classList.remove("drop");
    if (!e.dataTransfer?.files.length) return;
    e.preventDefault();
    addImages(e.dataTransfer.files);
  });
  fileInput.addEventListener("change", () => {
    addImages(fileInput.files ?? []);
    fileInput.value = "";
  });

  function send(): void {
    const text = input.value.trim();
    if (!text && images.length === 0) return;
    dictation?.stop();
    // A command CodeCork carries out itself (/clear, /model, /memory…) is not a message.
    if (images.length === 0 && slash?.take(text)) {
      input.value = "";
      history = -1;
      persist();
      grow();
      renderSend();
      return;
    }
    // Only files still named in the message count as pointed at.
    const files = [...text.matchAll(/(?:^|\s)@([\w@./()[\]-]+)/g)].map((m) => m[1]!).filter((f) => f.includes(".") || f.includes("/"));
    opts.send({ text, images, files: [...new Set(files)] });
    if (text) {
      const sent = saved<string[]>("sent", []).filter((t) => t !== text);
      save("sent", [...sent, text.slice(0, 4000)].slice(-50));
    }
    input.value = "";
    images = [];
    history = -1;
    persist();
    grow();
    renderThumbs();
    renderSend();
  }

  function insert(text: string): void {
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? start;
    const before = input.value.slice(0, start);
    const pad = before && !/\s$/.test(before) && text && !/^\s/.test(text) ? " " : "";
    input.setRangeText(pad + text, start, end, "end");
    grow();
    persist();
    renderSend();
  }

  // ---- images -------------------------------------------------------------------

  function renderThumbs(): void {
    thumbs.replaceChildren(
      ...images.map((src, i) =>
        h(
          "div",
          { class: "thumb" },
          h("img", { src, alt: "" }),
          h("button", {
            type: "button",
            html: icons.x,
            title: "Remove",
            "aria-label": "Remove image",
            onclick: () => {
              images.splice(i, 1);
              renderThumbs();
              renderSend();
              // The pressed button is gone with its image: the keyboard goes back to the message.
              input.focus();
            },
          }),
        ),
      ),
    );
  }

  // Images still being read count towards the limit, so a batch that is too big is refused out loud
  // instead of losing its last few without a word.
  let reading = 0;

  function addImages(files: Iterable<File>): void {
    for (const file of files) {
      if (!file.type.startsWith("image/")) continue;
      if (file.size > MAX_IMAGE_BYTES) {
        toast(`${file.name} is too large to attach (5 MB at most)`, { bad: true });
        continue;
      }
      if (images.length + reading >= MAX_IMAGES) {
        toast(`Up to ${MAX_IMAGES} images per message`, { bad: true });
        break;
      }
      const reader = new FileReader();
      reading++;
      reader.onloadend = () => reading--;
      reader.onload = () => {
        if (typeof reader.result === "string" && images.length < MAX_IMAGES) {
          images.push(reader.result);
          renderThumbs();
          renderSend();
        }
      };
      reader.readAsDataURL(file);
    }
  }

  // ---- @ mentions -----------------------------------------------------------------

  let mentionList: HTMLElement | null = null;
  let mentionFiles: string[] | null = null;
  let mentionPick = 0;
  let mentionHits: string[] = [];

  function mentionQuery(): { at: number; query: string } | null {
    if (!opts.mentions) return null;
    const pos = input.selectionStart ?? 0;
    const before = input.value.slice(0, pos);
    const m = /(?:^|\s)@([\w@./()[\]-]*)$/.exec(before);
    return m ? { at: pos - m[1]!.length - 1, query: m[1]! } : null;
  }

  function maybeMention(): void {
    const q = mentionQuery();
    if (!q) {
      mentionClose?.();
      return;
    }
    if (!mentionFiles) {
      mentionFiles = [];
      void call<string[]>("files", "all").then(
        (files) => {
          mentionFiles = files;
          maybeMention();
        },
        () => (mentionFiles = null),
      );
    }
    mentionHits = (q.query ? mentionFiles.map((f) => ({ f, s: fuzzy(q.query, f) })).filter((x) => x.s >= 0).sort((a, b) => b.s - a.s) : mentionFiles.map((f) => ({ f, s: 0 })))
      .slice(0, 8)
      .map((x) => x.f);
    if (mentionHits.length === 0) {
      mentionClose?.();
      return;
    }
    mentionPick = Math.min(mentionPick, mentionHits.length - 1);
    const rows = mentionHits.map((f, i) =>
      h(
        "button",
        { type: "button", class: `item${i === mentionPick ? " on" : ""}`, onpointerdown: (e: PointerEvent) => e.preventDefault(), onclick: () => acceptMention(f) },
        h("i", { class: "ic", html: icons.file }),
        h("span", { class: "text" }, h("span", { class: "label" }, baseName(f)), h("span", { class: "detail" }, dirName(f))),
      ),
    );
    if (mentionList?.isConnected) {
      mentionList.replaceChildren(...rows);
      return;
    }
    mentionList = h("div", { class: "menu mention" }, ...rows);
    const close = popover(box, mentionList, { above: true, onClose: () => { mentionClose = null; mentionList = null; mentionPick = 0; } });
    mentionClose = close;
    input.focus();
  }

  function acceptMention(file: string): void {
    const q = mentionQuery();
    mentionClose?.();
    if (!q) return;
    input.setRangeText(`@${file} `, q.at, input.selectionStart ?? q.at, "end");
    input.focus();
    grow();
    persist();
    renderSend();
  }

  /** Arrow keys, Enter and Tab belong to the file list while it is open. */
  function mentionKey(e: KeyboardEvent): boolean {
    if (!mentionClose || mentionHits.length === 0) return false;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      mentionPick = (mentionPick + (e.key === "ArrowDown" ? 1 : -1) + mentionHits.length) % mentionHits.length;
      maybeMention();
      return true;
    }
    if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      acceptMention(mentionHits[mentionPick]!);
      return true;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      mentionClose();
      return true;
    }
    return false;
  }

  // ---- dictation ------------------------------------------------------------------

  async function dictate(): Promise<void> {
    if (dictation) {
      dictation.toggle();
      return;
    }
    micBtn.classList.add("loading");
    try {
      const voice = await import("./voice");
      let anchor = { start: 0, end: 0 };
      let shown = "";
      let seen = 0;
      dictation = voice.createDictation({
        // Words that are still being heard replace each other in place; the final text stays.
        onPartial: (t) => {
          // Typing or clicking elsewhere meanwhile moves the text: the next words then go where the cursor is.
          if (input.value.slice(anchor.start, anchor.end) !== shown) anchor = { start: input.selectionStart ?? input.value.length, end: input.selectionEnd ?? input.value.length };
          // Kept apart from the word before, the same way finished text is.
          const text = (t && anchor.start > 0 && !/\s$/.test(input.value.slice(0, anchor.start)) ? " " : "") + t;
          input.setRangeText(text, anchor.start, anchor.end, "end");
          anchor.end = anchor.start + text.length;
          shown = text;
          grow();
          renderSend();
        },
        onFinal: (t) => {
          if (input.value.slice(anchor.start, anchor.end) === shown) input.setRangeText("", anchor.start, anchor.end, "end");
          insert(t.trim());
          anchor = { start: input.selectionStart ?? 0, end: input.selectionStart ?? 0 };
          shown = "";
        },
        onState: (s, detail) => {
          micBtn.classList.toggle("loading", s === "loading" || s === "transcribing");
          micBtn.classList.toggle("on", s === "listening");
          micBtn.title = s === "listening" ? "Stop dictating" : s === "loading" ? detail || "Getting dictation ready…" : s === "transcribing" ? "Writing it down…" : micTitle();
          micBtn.setAttribute("aria-label", micBtn.title);
          micBtn.setAttribute("aria-pressed", String(s === "listening"));
          // Shown beside the button while the speech model downloads, so the wait explains itself.
          micBtn.dataset.note = s === "loading" ? (detail ?? "") : "";
          if (s === "listening") {
            anchor = { start: input.selectionStart ?? input.value.length, end: input.selectionEnd ?? input.value.length };
            shown = input.value.slice(anchor.start, anchor.end);
          }
          if (s === "error") toast(detail || "Dictation is not available", { bad: true, ms: 8000 });
        },
        // The button glows with the voice, and fills like a dial while the speech model downloads.
        onLevel: (level) => {
          micBtn.style.setProperty("--level", level.toFixed(2));
          // Never listen from a message box that is no longer on screen (its tab was closed or hidden).
          if (++seen % 12 === 0 && micBtn.getClientRects().length === 0) dictation?.stop();
        },
        onProgress: (fraction) => {
          micBtn.classList.toggle("fetching", fraction !== null);
          micBtn.style.setProperty("--progress", String(fraction ?? 0));
        },
      });
      dictation.toggle();
    } catch (err) {
      micBtn.classList.remove("loading");
      toast(`Dictation could not start: ${(err as Error).message}`, { bad: true });
    }
  }

  // ---- chips ----------------------------------------------------------------------

  function modelMenu(): void {
    const el = h("div", { class: "model-menu" });
    let showOlder = !!modelInfo(opts.config().model).older;
    let drawn = "";
    const draw = (): void => {
      const cfg = opts.config();
      // Nothing is replaced unless something changed: a button swapped out mid-press would swallow the press.
      const now = `${cfg.model} ${cfg.effort} ${showOlder}`;
      if (now === drawn) return;
      drawn = now;
      const current = modelInfo(cfg.model);
      const row = (m: ModelInfo): HTMLElement =>
        h(
          "button",
          {
            type: "button",
            class: `item tall${m.id === current.id ? " on" : ""}`,
            "data-key": `model:${m.id}`,
            "aria-current": m.id === current.id ? "true" : undefined,
            onclick: () => {
              opts.setConfig({ model: m.id });
              draw();
            },
          },
          h("span", { class: "text" }, h("span", { class: "label" }, m.name, m.retiring ? h("em", {}, "retiring") : null), h("span", { class: "detail" }, m.hint)),
          m.id === current.id ? h("i", { class: "tick", html: icons.check }) : null,
        );
      const known = state.models;
      const main = known.filter((m) => !m.older);
      const older = known.filter((m) => m.older);
      const custom = known.some((m) => m.id === current.id) ? [] : [current];
      const efforts = current.efforts;
      const parts: (Node | null)[] = [
        h("div", { class: "menu" }, ...custom.map(row), ...main.map(row)),
        older.length
          ? h(
              "button",
              { type: "button", class: "older-toggle", "data-key": "older", "aria-expanded": String(showOlder), onclick: () => { showOlder = !showOlder; draw(); } },
              h("span", {}, "Older models"),
              h("i", { class: showOlder ? "open" : "", html: icons.chevron }),
            )
          : null,
        showOlder ? h("div", { class: "menu older" }, ...older.map(row)) : null,
        h(
          "div",
          { class: "effort" },
          h("div", { class: "cap" }, "Effort"),
          efforts.length
            ? h(
                "div",
                { class: "seg", role: "radiogroup", "aria-label": "Effort" },
                ...efforts.map((e) =>
                  h(
                    "button",
                    {
                      type: "button",
                      role: "radio",
                      "aria-checked": String(e === cfg.effort),
                      "data-key": `effort:${e}`,
                      class: e === cfg.effort ? "on" : "",
                      title: EFFORT_HINT[e],
                      onclick: () => {
                        opts.setConfig({ effort: e });
                        draw();
                      },
                    },
                    EFFORT_LABEL[e],
                  ),
                ),
              )
            : h("div", { class: "effort-none" }, `${current.name} has no effort setting.`),
          efforts.includes(cfg.effort) ? h("div", { class: "effort-hint" }, EFFORT_HINT[cfg.effort]) : null,
        ),
      ];
      // Redrawing replaces the button that was just pressed: the keyboard stays on its successor.
      const held = (document.activeElement as HTMLElement | null)?.dataset?.key;
      const inside = el.contains(document.activeElement);
      el.replaceChildren(...parts.filter((n): n is Node => !!n));
      if (inside) (el.querySelector<HTMLElement>(`[data-key="${held}"]`) ?? el.querySelector<HTMLElement>(".item.on"))?.focus();
    };
    draw();
    modelDraw = draw;
    // Arrow keys walk the list like any menu: up and down through everything, left and right within the effort levels.
    el.addEventListener("keydown", (e) => {
      if (!["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
      const at = document.activeElement as HTMLElement | null;
      const radios = [...el.querySelectorAll<HTMLElement>(".seg button")];
      const sideways = e.key === "ArrowLeft" || e.key === "ArrowRight";
      const stops = sideways ? radios : [...el.querySelectorAll<HTMLElement>("button")];
      if (sideways && !radios.includes(at!)) return;
      e.preventDefault();
      const i = stops.indexOf(at!);
      const next = e.key === "Home" ? 0 : e.key === "End" ? stops.length - 1 : (i + (e.key === "ArrowDown" || e.key === "ArrowRight" ? 1 : -1) + stops.length) % stops.length;
      stops[next]?.focus();
    });
    popover(modelChip, el, { align: "right", above: true, onClose: () => {
      modelDraw = null;
      if (document.activeElement === document.body) input.focus();
    } });
    el.querySelector<HTMLElement>(".item.on")?.focus({ preventScroll: true });
  }

  /** Offers what is typed to a cloud session instead of this chat. The box is only cleared once the task was taken. */
  function toCloud(): void {
    if (!state.project) return;
    const text = input.value.trim();
    void import("./cloud").then((m) =>
      m.startCloudSession(text, () => {
        if (input.value.trim() !== text) return;
        input.value = "";
        input.dispatchEvent(new Event("input"));
      }),
    );
  }

  function permissionMenu(): void {
    const cfg = opts.config();
    const icon: Record<Permission, string> = { ask: icons.shield, auto: icons.bolt, full: icons.warn, plan: icons.list };
    menu(
      permChip,
      PERMISSIONS.map((p) => ({
        label: PERMISSION_LABEL[p],
        detail: PERMISSION_HINT[p],
        icon: icon[p],
        checked: p === cfg.permission,
        run: () => {
          opts.setConfig({ permission: p });
          refresh();
          // Back to typing: the choice is usually made on the way to sending a message.
          input.focus();
        },
      })),
      { above: true, cls: "wide" },
    );
  }

  function usagePopover(): void {
    const u = opts.usage?.();
    if (!u) return;
    const pct = u.window ? Math.min(100, (u.context / u.window) * 100) : 0;
    const part = (label: string, n: number, cls: string): HTMLElement => h("div", { class: "usage-row" }, h("i", { class: `sw ${cls}` }), h("span", {}, label), h("b", {}, compact(n)));
    const total = Math.max(1, u.cacheRead + u.cacheWrite + u.input + u.output);
    const bar = h(
      "div",
      { class: "usage-bar" },
      ...(
        [
          ["read", u.cacheRead],
          ["write", u.cacheWrite],
          ["fresh", u.input],
          ["out", u.output],
        ] as const
      ).map(([cls, n]) => h("i", { class: cls, style: `width:${(n / total) * 100}%` })),
    );
    popover(
      ring,
      h(
        "div",
        { class: "usage" },
        h("div", { class: "usage-head" }, h("b", {}, `${pct < 10 ? pct.toFixed(1) : Math.round(pct)}%`), h("span", {}, ` of the context window used`)),
        h("div", { class: "usage-sub" }, `${compact(u.context)} of ${compact(u.window)} tokens`),
        h("div", { class: "usage-meter" }, h("i", { style: `width:${pct}%`, class: pct > 85 ? "hot" : pct > 60 ? "warm" : "" })),
        h("div", { class: "cap" }, "Last reply"),
        bar,
        part("Read from cache", u.cacheRead, "read"),
        part("Written to cache", u.cacheWrite, "write"),
        part("New input", u.input, "fresh"),
        part("Output", u.output, "out"),
        h("div", { class: "usage-foot" }, `${u.turns} ${u.turns === 1 ? "reply" : "replies"} · about $${u.cost < 0.995 ? u.cost.toFixed(2) : u.cost.toFixed(1)} at list prices`),
        pct > 60 ? h("div", { class: "usage-tip" }, "A long chat costs more per message and the agent starts to forget the beginning. A new chat starts clean.") : null,
      ),
      { align: "right", above: true },
    );
  }

  function renderRing(): void {
    const u = opts.usage?.();
    ring.hidden = !u || !u.window;
    if (!u || !u.window) return;
    const pct = Math.min(1, u.context / u.window);
    const r = 6.5;
    const c = 2 * Math.PI * r;
    ring.className = `ring${pct > 0.85 ? " hot" : pct > 0.6 ? " warm" : ""}`;
    ring.title = `Context: ${compact(u.context)} of ${compact(u.window)} tokens (${Math.round(pct * 100)}%)`;
    ring.setAttribute("aria-label", ring.title);
    // The ring glides to its new fill (style/motion.css) instead of jumping.
    ring.style.setProperty("--fill", pct.toFixed(4));
    ring.innerHTML = `<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><circle cx="9" cy="9" r="${r}" fill="none" stroke="currentColor" stroke-opacity=".18" stroke-width="2"/><circle cx="9" cy="9" r="${r}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-dasharray="${(Math.max(0.02, pct) * c).toFixed(2)} ${c.toFixed(2)}" transform="rotate(-90 9 9)"/></svg>`;
  }

  function renderSend(): void {
    const busy = opts.busy();
    const has = !!input.value.trim() || images.length > 0;
    // While a turn runs: an empty box stops it, a filled one queues the message behind it.
    const stop = busy && !has;
    sendBtn.className = `send${stop ? " stop" : ""}${busy && has ? " queue" : ""}`;
    sendBtn.innerHTML = stop ? icons.stop : icons.up;
    const label = stop ? "Stop (Esc)" : busy ? "Send when this turn finishes" : "Send";
    sendBtn.title = label;
    sendBtn.setAttribute("aria-label", label);
    sendBtn.toggleAttribute("disabled", !busy && !has);
  }

  function refresh(): void {
    const cfg = opts.config();
    const info = modelInfo(cfg.model);
    const effort = info.efforts.includes(cfg.effort) ? ` · ${EFFORT_LABEL[cfg.effort]}` : "";
    modelChip.innerHTML = `<span>${esc(info.name)}<span class="dim">${esc(effort)}</span></span>${icons.chevron}`;
    const icon: Record<Permission, string> = { ask: icons.shield, auto: icons.bolt, full: icons.warn, plan: icons.list };
    permChip.innerHTML = `${icon[cfg.permission]}<span>${esc(PERMISSION_LABEL[cfg.permission])}</span>`;
    permChip.className = `chip perm perm-${cfg.permission}`;
    cloudBtn.hidden = !state.project;
    input.placeholder = opts.placeholder();
    renderRing();
    renderSend();
    modelDraw?.();
  }

  renderThumbs();
  refresh();
  queueMicrotask(grow);
  void mod;
  void closePopover;

  return {
    el: box,
    focus: () => input.focus({ preventScroll: true }),
    refresh,
    setText: (text) => {
      input.value = text;
      grow();
      persist();
      renderSend();
    },
    text: () => input.value,
    insert,
  };
}
