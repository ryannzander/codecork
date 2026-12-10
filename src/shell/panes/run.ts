/**
 * How a project's preview is started, as the preview pane shows and edits it: the first look at a command
 * before it ever runs, the calm state for projects that have nothing to preview, and the Run settings dialog.
 *
 * Nothing here starts anything by itself. The host runs a command only after the user pressed Run or Save.
 */
import "../style/run.css";
import { h } from "../dom";
import { keepTabInside, toast } from "../menu";
import type { RunChoice, RunConfig, RunInfo } from "../protocol";
import { call } from "../rpc";

type Kind = RunConfig["kind"];
type Saved = { ok: true } | { error: string };

const EMPTY: RunConfig = { kind: "command", command: "", cwd: "", install: "", url: "", env: {} };

function send(config: RunConfig): Promise<Saved> {
  return call<Saved>("run", "set", config).catch((err: Error) => ({ error: err.message }));
}

/** Saves a setting and says so when the host refuses it. */
async function apply(config: RunConfig): Promise<void> {
  const res = await send(config);
  if ("error" in res) toast(res.error, { bad: true });
}

/** The lines that say what would run: the install, the command, the folder. */
function what(config: RunConfig, installs: boolean): HTMLElement {
  const row = (name: string, value: string): HTMLElement => h("div", { class: "run-row" }, h("dt", {}, name), h("dd", {}, h("code", {}, value)));
  const list = h("dl", { class: "run-what" });
  if (config.kind === "static") {
    list.append(row("Serve", config.cwd ? `the files in ${config.cwd}` : "the files in this folder"));
    return list;
  }
  if (config.install && installs) list.append(row("Install", config.install));
  list.append(row("Run", config.command));
  if (config.cwd) list.append(row("In", config.cwd));
  for (const [name, value] of Object.entries(config.env)) list.append(row("With", `${name}=${value}`));
  return list;
}

const where = (c: RunChoice): string => (c.config.kind === "static" ? `Plain files${c.config.cwd ? ` in ${c.config.cwd}` : ""}` : `${c.config.command}${c.config.cwd ? `  ·  ${c.config.cwd}` : ""}`);

/**
 * What the preview pane shows before a found command has ever run here: exactly what would be started, with
 * Run, Change and No preview. With several apps in the project, the user first picks one.
 */
export function firstLook(run: RunInfo): HTMLElement {
  const apps = run.choices.filter((c) => !c.offered);
  let chosen: RunChoice | undefined = run.config ? undefined : apps[0];
  const body = h("div", { class: "run-body" });
  const config = (): RunConfig | undefined => run.config ?? chosen?.config;
  const go = h("button", { type: "button", class: "btn primary", onclick: () => config() && void apply(config()!) }, "Run");
  const paint = (): void => {
    const c = config();
    body.replaceChildren();
    if (!run.config && apps.length) {
      const list = h("div", { class: "run-pick", role: "radiogroup", "aria-label": "Which app to preview" });
      for (const app of apps) {
        const on = app === chosen;
        list.append(
          h(
            "button",
            {
              type: "button",
              role: "radio",
              "aria-checked": on ? "true" : "false",
              class: `run-app${on ? " on" : ""}`,
              onclick: () => {
                chosen = app;
                paint();
                (body.querySelector(".run-app.on") as HTMLElement | null)?.focus();
              },
            },
            h("span", { class: "run-app-name" }, app.config.cwd || app.label),
            h("span", { class: "run-app-what" }, app.config.cwd ? app.label : where(app)),
          ),
        );
      }
      body.append(list);
    }
    // Whether an install would run is only known for what the host itself proposed; for a pick, show it to be safe.
    if (c) body.append(what(c, run.config ? run.installs === true : true));
    go.disabled = !c;
  };
  paint();
  const label = run.label ?? chosen?.label;
  return h(
    "div",
    { class: "run-card", role: "group", "aria-label": "Start the preview" },
    h("div", { class: "big" }, run.config ? "Start the preview?" : "Which app should the preview show?"),
    h(
      "div",
      { class: "small" },
      run.changed ? "This project now starts differently than when you last approved it. " : "",
      run.config ? `${label ? `This looks like ${label}. ` : ""}Nothing has run yet: this is what CodeCork would start.` : "This project has several apps. Nothing has run yet.",
    ),
    body,
    run.detail ? h("div", { class: "small" }, run.detail) : null,
    h(
      "div",
      { class: "run-foot" },
      h("button", { type: "button", class: "btn ghost", onclick: () => void apply({ ...EMPTY, kind: "none" }) }, "No preview"),
      h("button", { type: "button", class: "btn", onclick: () => void runSettings(run, config()) }, "Change…"),
      go,
    ),
  );
}

/** The state for a project with nothing to preview: a library, a script, a command-line tool. It asks for nothing. */
export function noPreview(run: RunInfo | undefined): HTMLElement {
  const found = (run?.choices ?? []).filter((c) => c.offered).slice(0, 4);
  return h(
    "div",
    { class: "run-card", role: "group", "aria-label": "No preview" },
    h("div", { class: "big" }, "No preview for this project"),
    h("div", { class: "small" }, run?.declined ? "You turned the preview off here. Chat, files and the terminal work as usual." : "Not everything has a page to show. Chat, files and the terminal work as usual."),
    h("button", { type: "button", class: "btn", onclick: () => void runSettings(run) }, "Set a run command"),
    found.length
      ? h(
          "div",
          { class: "run-found" },
          h("div", { class: "small" }, "Found here, if you want one of them:"),
          ...found.map((c) => h("button", { type: "button", class: "run-app", onclick: () => void runSettings(run, c.config) }, h("span", { class: "run-app-name" }, c.label), h("span", { class: "run-app-what" }, where(c)))),
        )
      : null,
  );
}

function parseEnv(text: string): Record<string, string> | string {
  const env: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const eq = line.indexOf("=");
    const name = eq > 0 ? line.slice(0, eq).trim() : "";
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return `"${line.slice(0, 40)}" is not NAME=value`;
    env[name] = line.slice(eq + 1);
  }
  return env;
}

let open = false;

/** The Run settings dialog. `start` prefills it (a found choice); otherwise it opens on what is set or proposed. */
export function runSettings(run: RunInfo | undefined, start?: RunConfig): Promise<void> {
  if (open) return Promise.resolve();
  open = true;
  return new Promise((resolve) => {
    const first = start ?? run?.config ?? run?.choices.find((c) => !c.offered)?.config ?? EMPTY;
    let kind: Kind = first.kind;
    const input = (label: string, placeholder: string, mono = true): HTMLInputElement => h("input", { type: "text", class: mono ? "mono" : "", spellcheck: "false", autocomplete: "off", "aria-label": label, placeholder });
    const command = input("Command", "npm run dev");
    const cwd = input("Folder", "The project folder");
    const install = input("Install command", "Nothing to install");
    const url = input("Address", "Found automatically");
    const env = h("textarea", { class: "mono", rows: "3", spellcheck: "false", "aria-label": "Environment variables", placeholder: "NAME=value, one per line" });
    const error = h("div", { class: "error", role: "alert" });
    const fields = h("div", { class: "run-fields" });
    const ok = h("button", { type: "button", class: "btn primary" }, "Save and run");
    const fill = (c: RunConfig): void => {
      kind = c.kind;
      command.value = c.command;
      cwd.value = c.cwd;
      install.value = c.install;
      url.value = c.url;
      env.value = Object.entries(c.env).map(([k, v]) => `${k}=${v}`).join("\n");
    };
    const field = (label: string, control: HTMLElement, hint?: string): HTMLElement => h("label", { class: "run-field" }, h("span", { class: "run-label" }, label), control, hint ? h("span", { class: "run-hint" }, hint) : null);
    const KINDS: [Kind, string][] = [["command", "Command"], ["static", "Plain files"], ["own", "My own server"], ["none", "No preview"]];
    const seg = h("div", { class: "seg", role: "tablist", "aria-label": "Kind of preview" });
    const paint = (): void => {
      seg.replaceChildren(
        ...KINDS.map(([k, label]) =>
          h(
            "button",
            {
              type: "button",
              role: "tab",
              "aria-selected": k === kind ? "true" : "false",
              class: k === kind ? "on" : "",
              onclick: () => {
                kind = k;
                error.textContent = "";
                paint();
                (seg.querySelector("button.on") as HTMLElement | null)?.focus();
              },
            },
            label,
          ),
        ),
      );
      url.placeholder = kind === "own" ? "http://localhost:3000" : "Found automatically";
      fields.replaceChildren(
        ...(kind === "command"
          ? [
              field("Command", command, "$PORT stands for a free port CodeCork picks."),
              field("Folder", cwd, "Where it runs, inside the project."),
              field("Install", install, "Runs first when the project's packages are missing."),
              field("Address", url, "Only if it cannot be found: where the server answers."),
              field("Variables", env),
            ]
          : kind === "static"
            ? [field("Folder", cwd, "Served as a website, reloading when a file changes.")]
            : kind === "own"
              ? [field("Address", url, "A server you start yourself, on this computer.")]
              : [h("div", { class: "dialog-text" }, "This project has no preview. Chat, files and the terminal work as usual.")]),
      );
      ok.textContent = kind === "none" ? "Save" : kind === "own" ? "Use it" : "Save and run";
    };
    fill(first);
    const found = run?.choices ?? [];
    const picker = found.length
      ? h(
          "select",
          {
            "aria-label": "Fill in from what was found in the project",
            onchange: () => {
              const c = found[Number(picker!.value)];
              picker!.value = "";
              if (!c) return;
              fill(c.config);
              paint();
            },
          },
          h("option", { value: "" }, "Fill in from what was found…"),
          ...found.map((c, i) => h("option", { value: String(i) }, `${c.label}: ${where(c)}`.slice(0, 90))),
        )
      : null;
    const restore = document.activeElement as HTMLElement | null;
    const done = (): void => {
      open = false;
      backdrop.remove();
      if (restore?.isConnected) restore.focus?.();
      resolve();
    };
    let busy = false;
    const submit = async (): Promise<void> => {
      if (busy) return;
      const vars = kind === "command" ? parseEnv(env.value) : {};
      if (typeof vars === "string") {
        error.textContent = vars;
        return;
      }
      if (kind === "command" && !command.value.trim()) {
        error.textContent = "Type the command that starts the project";
        command.focus();
        return;
      }
      if (kind === "own" && !url.value.trim()) {
        error.textContent = "Type the address your server answers at";
        url.focus();
        return;
      }
      busy = true;
      ok.disabled = true;
      const res = await send({ kind, command: command.value.trim(), cwd: cwd.value.trim(), install: install.value.trim(), url: url.value.trim(), env: vars });
      busy = false;
      ok.disabled = false;
      if ("error" in res) error.textContent = res.error;
      else done();
    };
    ok.addEventListener("click", () => void submit());
    const reset = h(
      "button",
      {
        type: "button",
        class: "btn ghost",
        title: "Forget this setting and look at the project again",
        onclick: () => {
          void call("run", "reset").catch((err: Error) => toast(err.message, { bad: true }));
          done();
        },
      },
      "Reset",
    );
    const box = h(
      "div",
      { class: "dialog run-dialog", role: "dialog", "aria-modal": "true", "aria-label": "Run settings" },
      h("div", { class: "dialog-title" }, "Run settings"),
      h("div", { class: "dialog-text" }, "How this project's preview is started. It is kept with the project."),
      seg,
      picker,
      fields,
      error,
      h("div", { class: "dialog-foot" }, reset, h("span", { class: "run-gap" }), h("button", { type: "button", class: "btn", onclick: done }, "Cancel"), ok),
    );
    const backdrop = h("div", { class: "backdrop", onpointerdown: (e: PointerEvent) => e.target === backdrop && done() }, box);
    box.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Escape") {
        e.preventDefault();
        done();
      }
      // Enter saves from a one-line field; in the variables box it is a new line.
      if (e.key === "Enter" && e.target instanceof HTMLInputElement) {
        e.preventDefault();
        void submit();
      }
      keepTabInside(box, e);
    });
    paint();
    document.body.append(backdrop);
    const firstField = fields.querySelector<HTMLElement>("input, textarea") ?? ok;
    firstField.focus();
  });
}
