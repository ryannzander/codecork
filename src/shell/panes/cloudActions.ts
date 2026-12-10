/**
 * The less common things done with a cloud session, kept out of the first load: the "what is sent" dialog
 * before a start, bringing its branch here, looking at what it changed, moving the conversation into a
 * local chat, and its live view in a terminal for CLIs that cannot stream to the app.
 *
 * Each action returns what went wrong, if anything, so the caller can put it where the session is shown.
 */
import type { CloudProblem, CloudSession, WorkChanges } from "../../host/services/cloud";
import type { TermInfo } from "../../host/services/term";
import { checkRow, cloud, cloudStatus, errorText, load, SESSION_ID } from "../cloud";
import { h } from "../dom";
import { icons } from "../icons";
import { confirm, keepTabInside, toast } from "../menu";
import { on, service } from "../rpc";
import { mod, state } from "../store";
import { openChat, openTerminal } from "../workspace";

type Outcome = Promise<CloudProblem | void>;

const git = service<{ push(opts?: { setUpstream?: boolean }): Promise<{ remote: string; branch: string; published: boolean }> }>("git");
const term = service<{ list(): TermInfo[]; write(sid: string, data: string): void }>("term");

/** A dialog that closes on Escape or a click outside and gives the keyboard back to where it was. */
function dialog<T>(label: string, cls: string, build: (done: (value: T | null) => void) => { body: HTMLElement[]; focus?: HTMLElement; closed?: () => void }): Promise<T | null> {
  return new Promise((resolve) => {
    const restore = document.activeElement as HTMLElement | null;
    let over = false;
    const done = (value: T | null): void => {
      if (over) return;
      over = true;
      built.closed?.();
      backdrop.remove();
      if (restore?.isConnected) restore.focus?.();
      resolve(value);
    };
    const built = build(done);
    const box = h("div", { class: `dialog ${cls}`, role: "dialog", "aria-modal": "true", "aria-label": label, tabindex: "-1" }, ...built.body);
    const backdrop = h("div", { class: "backdrop", onpointerdown: (e: PointerEvent) => e.target === backdrop && done(null) }, box);
    box.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Escape") {
        e.preventDefault();
        done(null);
      }
      keepTabInside(box, e);
    });
    document.body.append(backdrop);
    (built.focus ?? box).focus();
  });
}

// ---- starting ---------------------------------------------------------------------------------

/** Pushes the current branch, from the warning that says it is not on GitHub yet. */
export async function pushNow(button: HTMLButtonElement): Promise<void> {
  button.disabled = true;
  button.textContent = "Pushing…";
  try {
    const r = await git.push({ setUpstream: true });
    toast(r.published ? `Published ${r.branch} to ${r.remote}` : `Pushed ${r.branch}`);
  } catch (err) {
    toast(errorText(err), { bad: true });
  }
  // The checks are worked out again either way: the warning goes, or the button comes back.
  await load({ checks: true, fresh: true });
  if (button.isConnected) {
    button.disabled = false;
    button.textContent = "Push now";
  }
}

/**
 * Before a task leaves the composer for the cloud: the task (still editable), where the session will start
 * from, and what on this computer it will not see. Resolves to the task to send, or null.
 */
export function startDialog(prompt: string): Promise<string | null> {
  return dialog<string>("Run in the cloud", "cl-start-dialog", (done) => {
    const input = h("textarea", { class: "cl-input cl-dialog-input", rows: "3", placeholder: "Describe the task…", "aria-label": "Task for the cloud session", spellcheck: "true" });
    input.value = prompt;
    const sent = h("div", { class: "cl-sent" });
    const checks = h("div", { class: "cl-notices" });
    const go = h("button", { type: "button", class: "btn primary", title: `${mod()}Enter` }, "Start in the cloud");
    const submit = (): void => {
      if (!go.disabled) done(input.value.trim());
    };
    go.addEventListener("click", submit);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        submit();
      }
    });

    const render = (): void => {
      const s = cloudStatus();
      const blocks = s?.checks.filter((c) => c.level === "block") ?? [];
      const warns = s?.checks.filter((c) => c.level === "warn") ?? [];
      go.disabled = !s || blocks.length > 0 || !input.value.trim();
      if (!s) {
        sent.replaceChildren(h("i", { class: "spin" }), h("span", {}, "Checking what the cloud will see…"));
        checks.replaceChildren();
        return;
      }
      const from = s.repo ? `${s.repo}${s.branch ? `, branch ${s.branch}` : ""}, as it is on GitHub` : "a copy of this repository's committed files";
      sent.replaceChildren(
        h("div", { class: "cl-sent-head" }, "What is sent"),
        h("div", { class: "cl-sent-row" }, h("i", { html: icons.chat }), h("span", {}, "The task above")),
        h("div", { class: "cl-sent-row" }, h("i", { html: icons.branch }), h("span", {}, from)),
        h("div", { class: "cl-sent-row dim" }, h("i", { html: icons.x }), h("span", {}, "Not sent: this chat's earlier messages, and anything that is not committed and pushed")),
      );
      checks.replaceChildren(...blocks.map(checkRow), ...warns.map(checkRow));
    };
    input.addEventListener("input", render);
    // A push or a commit made while the dialog is open changes what it says.
    const off = on("git", "status", () => void load({ checks: true }).then(render));
    void load({ checks: true, fresh: true }).then(render, render);
    render();
    return {
      body: [
        h("div", { class: "dialog-title" }, "Run in the cloud"),
        h("div", { class: "dialog-text" }, "Claude Code works on this on Anthropic's servers and keeps going while this computer is closed. You can follow it here and bring its branch back."),
        input,
        sent,
        checks,
        h("div", { class: "dialog-foot" }, h("button", { type: "button", class: "btn", onclick: () => done(null) }, "Cancel"), go),
      ],
      focus: input,
      closed: off,
    };
  });
}

// ---- its branch --------------------------------------------------------------------------------

/** The branch the session pushed: the one it named, or one picked from what is new on the remote. */
async function branchOf(s: CloudSession): Promise<string | CloudProblem | null> {
  if (s.work?.branch) return s.work.branch;
  const found = await cloud.candidates(s.id);
  if (!Array.isArray(found)) return found.error;
  if (!found.length) return { code: "missing", message: "No branch from this session is on the remote yet.", fix: "It may not have pushed its work. Ask it to push, then try again." };
  const picked = await dialog<string>("Which branch is this session's?", "small", (done) => ({
    body: [
      h("div", { class: "dialog-title" }, "Which branch is this session's?"),
      h("div", { class: "dialog-text" }, "It has not said which branch it pushed. These appeared on the remote since it started."),
      h("div", { class: "cl-pick", role: "list" }, ...found.slice(0, 30).map((b) => h("button", { type: "button", class: "cl-pick-row", role: "listitem", onclick: () => done(b) }, h("i", { html: icons.branch }), h("span", {}, b)))),
      h("div", { class: "dialog-foot" }, h("button", { type: "button", class: "btn", onclick: () => done(null) }, "Cancel")),
    ],
  }));
  if (!picked) return null;
  const set = await cloud.setBranch(s.id, picked);
  if ("error" in set) return set.error;
  return picked;
}

/** "Open locally": fetches the session's branch and switches this folder to it. */
export async function checkout(s: CloudSession): Outcome {
  const branch = await branchOf(s);
  if (!branch) return;
  if (typeof branch !== "string") return branch;
  if (!(await confirm(`Switch this folder to ${branch}?`, "The session's branch is fetched and checked out here. Your current branch stays as it is; uncommitted changes to tracked files have to be committed or stashed first.", "Check out", "primary"))) return;
  const r = await cloud.checkout(s.id);
  if ("error" in r) {
    toast(r.error.message, { bad: true });
    return r.error;
  }
  toast(`Now on ${r.branch}`);
}

function diffNode(text: string): HTMLElement {
  const pre = h("pre", { class: "cl-diff" });
  if (!text.trim()) pre.append(h("span", { class: "meta" }, "No text changes to show (a binary file, or only its mode changed)."));
  for (const line of text.split("\n")) {
    const cls = line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ") || line.startsWith("index ") ? "meta" : line.startsWith("@@") ? "hunk" : line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "";
    pre.append(h("span", { class: cls }, `${line}\n`));
  }
  return pre;
}

/** "View changes": the files the session changed against where it started, and each file's diff. */
export async function viewChanges(s: CloudSession): Outcome {
  const branch = await branchOf(s);
  if (!branch) return;
  if (typeof branch !== "string") return branch;
  const changes = await cloud.changes(s.id);
  if ("error" in changes) {
    toast(changes.error.message, { bad: true });
    return changes.error;
  }
  await dialog<void>("Changes from the cloud session", "cl-changes", (done) => {
    const c: WorkChanges = changes;
    const files = h("div", { class: "cl-files", role: "listbox", "aria-label": "Changed files" });
    const shown = h("div", { class: "cl-diff-wrap", tabindex: "0", "aria-label": "Diff" }, h("div", { class: "cl-diff-empty" }, c.files.length ? "Pick a file to see what changed." : "This branch has no changes against where it started."));
    let seq = 0;
    const pick = (file: string, row: HTMLElement): void => {
      const mine = ++seq;
      for (const r of files.children) r.classList.toggle("on", r === row);
      shown.replaceChildren(h("div", { class: "cl-diff-empty" }, h("i", { class: "spin" })));
      void cloud.diff(s.id, file).then(
        (d) => mine === seq && shown.replaceChildren(typeof d === "string" ? diffNode(d) : h("div", { class: "cl-diff-empty" }, d.error.message)),
        (err) => mine === seq && shown.replaceChildren(h("div", { class: "cl-diff-empty" }, errorText(err))),
      );
    };
    for (const f of c.files) {
      const row = h(
        "button",
        { type: "button", class: "cl-file", role: "option", title: f.file, onclick: () => pick(f.file, row) },
        h("span", { class: "name" }, f.file),
        f.binary ? h("span", { class: "bin" }, "binary") : null,
        f.added ? h("span", { class: "add" }, `+${f.added}`) : null,
        f.removed ? h("span", { class: "del" }, `−${f.removed}`) : null,
      );
      files.append(row);
    }
    const first = files.firstElementChild as HTMLElement | null;
    if (first && c.files[0]) pick(c.files[0].file, first);
    return {
      body: [
        h("div", { class: "dialog-head" }, h("div", { class: "dialog-title" }, s.title), h("button", { type: "button", class: "icon-btn", title: "Close", "aria-label": "Close", html: icons.x, onclick: () => done(null) })),
        h("div", { class: "cl-changes-sub" }, h("i", { html: icons.branch }), h("code", {}, c.branch), h("span", {}, `against ${c.base} · ${c.commits} commit${c.commits === 1 ? "" : "s"} · ${c.files.length} file${c.files.length === 1 ? "" : "s"}`)),
        h("div", { class: "cl-changes-body" }, files, shown),
        h("div", { class: "dialog-foot" }, h("button", { type: "button", class: "btn", onclick: () => done(null) }, "Close"), h("button", { type: "button", class: "btn primary", onclick: () => (done(null), void checkout(s)) }, "Check out this branch")),
      ],
      focus: first ?? undefined,
    };
  });
}

// ---- the conversation, here ----------------------------------------------------------------------

const moving = new Set<string>();

/** Teleports the session: Claude Code copies the conversation here and it continues in an ordinary chat. */
export async function continueHere(s: CloudSession): Outcome {
  if (moving.has(s.id)) return;
  if (s.state !== "local") {
    const yes = await confirm(
      "Continue this session in a local chat?",
      "Claude Code copies the conversation to this computer, switches this folder to the session's branch and writes a short recap, which uses a little of your plan. The cloud session stays as it is: what you do here is not sent back to it.",
      "Continue here",
      "primary",
    );
    if (!yes) return;
    toast("Bringing the session here…");
  }
  moving.add(s.id);
  try {
    const r = await cloud.teleport(s.id);
    if ("error" in r) {
      toast(r.error.message, { bad: true });
      return r.error;
    }
    openChat(r.chat, { tab: true });
    if (!r.existing) toast(r.branch ? `Continued here, on branch ${r.branch}` : "Continued here");
  } finally {
    moving.delete(s.id);
    void load();
  }
}

/**
 * Opens a terminal with the CLI's own live view of the session typed in, for the person to start with
 * Enter. Nothing is run for them: what goes into their shell is theirs to send.
 */
export async function liveInTerminal(id: string): Promise<void> {
  if (!SESSION_ID.test(id) || !state.project) return;
  const before = new Set((await term.list().catch(() => [] as TermInfo[])).map((t) => t.sid));
  openTerminal(true);
  for (let tries = 0; tries < 40; tries++) {
    await new Promise((r) => setTimeout(r, 150));
    const fresh = (await term.list().catch(() => [] as TermInfo[])).find((t) => !before.has(t.sid) && t.running);
    if (!fresh) continue;
    // A moment for the shell to draw its prompt, so the command lands after it.
    await new Promise((r) => setTimeout(r, 350));
    await term.write(fresh.sid, `claude --cloud ${id}`);
    toast("Press Enter in the terminal to open the session's live view");
    return;
  }
  toast(`Run this in a terminal: claude --cloud ${id}`);
}
