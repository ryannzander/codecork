/**
 * The three dialogs of the pull request views: opening one, merging one, and
 * writing a review. Each keeps what was typed if GitHub says no, and shows
 * GitHub's reason in its own words.
 */
import type { MergeMethod, PrDetail, PrDraft } from "../host/services/pr";
import { h } from "./dom";
import { icons } from "./icons";
import { confirm, keepTabInside, toast } from "./menu";
import { openPr, prs } from "./pr";
import { checksText, mergeNote } from "./prmodel";
import { mod, projectKey, save, saved } from "./store";

interface Modal {
  box: HTMLElement;
  close(): void;
  /** Shows a problem under the fields; "" clears it. */
  error(text: string): void;
  /** Greys the buttons out while something is on its way. */
  busy(label: string | null): void;
  ok: HTMLButtonElement;
}

function modal(opts: { title: string; cls?: string; ok: string; tone?: "primary" | "danger"; left?: HTMLElement[]; submit: (m: Modal) => void | Promise<void>; closed?: () => void }, ...content: (HTMLElement | null)[]): Modal {
  const restore = document.activeElement as HTMLElement | null;
  const error = h("div", { class: "error", role: "alert" });
  const ok = h("button", { type: "button", class: `btn ${opts.tone ?? "primary"}` }, opts.ok);
  const cancel = h("button", { type: "button", class: "btn" }, "Cancel");
  let working = false;
  const m: Modal = {
    box: h(
      "div",
      { class: `dialog pr-dialog ${opts.cls ?? ""}`.trim(), role: "dialog", "aria-modal": "true", "aria-label": opts.title },
      h("div", { class: "dialog-title" }, opts.title),
      ...content,
      error,
      h("div", { class: "dialog-foot" }, ...(opts.left ?? []), h("span", { class: "pr-grow" }), cancel, ok),
    ),
    ok,
    close: () => {
      backdrop.remove();
      opts.closed?.();
      if (restore?.isConnected) restore.focus?.();
    },
    error: (text) => {
      error.textContent = text;
    },
    busy: (label) => {
      working = label !== null;
      ok.disabled = working;
      ok.replaceChildren(...(label ? [h("i", { class: "spin" }), label] : [opts.ok]));
      for (const b of opts.left ?? []) (b as HTMLButtonElement).disabled = working;
    },
  };
  const submit = (): void => {
    if (working || ok.disabled) return;
    m.error("");
    void opts.submit(m);
  };
  ok.addEventListener("click", submit);
  cancel.addEventListener("click", () => m.close());
  const backdrop = h("div", { class: "backdrop" }, m.box);
  m.box.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      m.close();
    } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      submit();
    }
    keepTabInside(m.box, e);
  });
  document.body.append(backdrop);
  return m;
}

const sparkle = (label: string, run: () => void): HTMLButtonElement => h("button", { type: "button", class: "btn pr-ai", onclick: run }, h("i", { html: icons.sparkle }), label);

// ---- a new pull request --------------------------------------------------------------------

interface Kept {
  branch: string;
  title: string;
  body: string;
}

export function openCreate(): void {
  const key = projectKey("pr.new");
  let draft: PrDraft | null = null;
  /** What the fields were filled with, to tell a typed change from an untouched suggestion. */
  let filled = { title: "", body: "" };
  let created = false;

  const title = h("input", { type: "text", class: "pr-in", "aria-label": "Title", placeholder: "Title", maxlength: "256", spellcheck: "true" });
  const body = h("textarea", { class: "pr-text", rows: "10", "aria-label": "Description", placeholder: "What does this change, and why?", spellcheck: "true" });
  const base = h("select", { class: "pr-base", "aria-label": "Branch to merge into" });
  const isDraft = h("input", { type: "checkbox" });
  const about = h("div", { class: "pr-about" }, h("i", { class: "spin" }), "Reading the branch…");
  const write = sparkle("Write with Claude", () => void suggest());
  const fields = h(
    "div",
    { class: "pr-fields" },
    title,
    body,
    h("div", { class: "pr-field-row" }, h("label", { class: "pr-label" }, "Into", base), h("label", { class: "pr-tick" }, isDraft, "Open as a draft")),
    about,
  );

  const edited = (): boolean => title.value !== filled.title || body.value !== filled.body;

  const m = modal(
    {
      title: "New pull request",
      cls: "pr-create",
      ok: "Create pull request",
      left: [write],
      submit: async (dialog) => {
        if (!draft) return;
        if (!title.value.trim()) {
          dialog.error("Give it a title first");
          title.focus();
          return;
        }
        dialog.busy(draft.needsPush ? "Pushing and creating…" : "Creating…");
        try {
          const made = await prs.create({ title: title.value, body: body.value, base: base.value, draft: isDraft.checked });
          created = true;
          save(key, null);
          dialog.close();
          toast(`Opened pull request #${made.number}`);
          openPr(made.number);
        } catch (err) {
          dialog.busy(null);
          dialog.error((err as Error).message);
        }
      },
      closed: () => {
        // Closing by accident must not lose a description someone wrote.
        if (!created && draft && edited() && (title.value.trim() || body.value.trim())) save(key, { branch: draft.branch, title: title.value, body: body.value } satisfies Kept);
      },
    },
    fields,
  );
  m.ok.disabled = true;
  write.disabled = true;

  function show(next: PrDraft, keepText: boolean): void {
    draft = next;
    base.replaceChildren(...next.bases.map((b) => h("option", { value: b, selected: b === next.base }, b)));
    if (!next.bases.includes(next.base)) base.append(h("option", { value: next.base, selected: true }, next.base));
    if (!keepText) {
      const kept = saved<Kept | null>(key, null);
      const mine = kept && kept.branch === next.branch ? kept : null;
      filled = { title: next.title, body: next.body };
      title.value = mine ? mine.title : next.title;
      body.value = mine ? mine.body : next.body;
    }
    const n = next.commits.length;
    const parts: (HTMLElement | string)[] = [];
    if (next.blocked) parts.push(h("span", { class: "bad" }, next.blocked));
    else if (next.existing) {
      const existing = next.existing;
      parts.push(
        h("span", { class: "bad" }, `This branch already has pull request #${existing}.`),
        h(
          "button",
          {
            type: "button",
            class: "btn slim",
            onclick: () => {
              m.close();
              openPr(existing);
            },
          },
          "Open it",
        ),
      );
    } else {
      parts.push(`${n} ${n === 1 ? "commit" : "commits"} from ${next.branch}.`);
      if (next.needsPush) parts.push(" The branch is pushed first.");
      if (next.template && !keepText) parts.push(" Started from the repository's template.");
    }
    about.replaceChildren(...parts);
    const usable = !next.blocked && !next.existing;
    m.ok.disabled = !usable;
    write.disabled = !usable;
  }

  async function load(wanted?: string, keepText = false): Promise<void> {
    try {
      show(await prs.draft(wanted), keepText);
      if (!keepText) {
        title.focus();
        title.select();
      }
    } catch (err) {
      about.replaceChildren(h("span", { class: "bad" }, (err as Error).message));
    }
  }

  async function suggest(): Promise<void> {
    if (!draft) return;
    const before = { title: title.value, body: body.value };
    write.disabled = true;
    write.replaceChildren(h("i", { class: "spin" }), "Writing…");
    try {
      const got = await prs.suggest(base.value);
      // Words typed by hand (before asking, or while waiting) are only replaced with a yes.
      const typed = edited() || title.value !== before.title || body.value !== before.body;
      if (typed && (title.value.trim() || body.value.trim()) && !(await confirm("Replace what you wrote?", "Claude's title and description will take its place.", "Replace"))) return;
      title.value = got.title;
      body.value = got.body;
      body.focus();
    } catch (err) {
      m.error((err as Error).message);
    } finally {
      write.replaceChildren(h("i", { html: icons.sparkle }), "Write with Claude");
      write.disabled = !draft || !!draft.blocked || !!draft.existing;
    }
  }

  // Another target branch means other commits: the summary line follows, the text only if nobody touched it.
  base.addEventListener("change", () => void load(base.value, edited()));
  title.focus();
  void load();
}

// ---- merging ---------------------------------------------------------------------------------

const METHOD: Record<MergeMethod, { label: string; detail: string }> = {
  squash: { label: "Squash and merge", detail: "All of its commits become one." },
  merge: { label: "Merge commit", detail: "Every commit is kept, joined by a merge commit." },
  rebase: { label: "Rebase and merge", detail: "Its commits are replayed on top, one by one." },
};

export function openMerge(pr: PrDetail, done: () => void): void {
  const allowed = pr.context.mergeMethods?.length ? pr.context.mergeMethods : (["merge"] as MergeMethod[]);
  let method = saved<MergeMethod>("pr.mergeMethod", allowed[0]!);
  if (!allowed.includes(method)) method = allowed[0]!;
  const sameRepo = !!pr.headRepo && pr.headRepo.toLowerCase() === `${pr.context.owner}/${pr.context.repo}`.toLowerCase();
  const canDelete = sameRepo && !pr.context.deleteBranchOnMerge && pr.branch !== pr.context.defaultBranch;
  const remove = h("input", { type: "checkbox", checked: canDelete && saved("pr.deleteBranch", false) });

  const choices = h(
    "div",
    { class: "pr-choices", role: "radiogroup", "aria-label": "How to merge" },
    ...allowed.map((id) =>
      h(
        "label",
        { class: "pr-choice" },
        h("input", {
          type: "radio",
          name: "pr-merge-method",
          value: id,
          checked: id === method,
          onchange: () => {
            method = id;
            m.ok.replaceChildren(METHOD[id].label);
          },
        }),
        h("span", {}, h("b", {}, METHOD[id].label), h("small", {}, METHOD[id].detail)),
      ),
    ),
  );
  const note = mergeNote(pr.mergeableState, pr.mergeable, pr.base);
  const failing = pr.checks?.state === "failing" || pr.checks?.state === "running";
  const m = modal(
    {
      title: `Merge #${pr.number} into ${pr.base}?`,
      cls: "pr-merge",
      ok: METHOD[method].label,
      submit: async (dialog) => {
        dialog.busy("Merging…");
        try {
          const r = await prs.merge(pr.number, { method, deleteBranch: canDelete && remove.checked });
          save("pr.mergeMethod", method);
          if (canDelete) save("pr.deleteBranch", remove.checked);
          dialog.close();
          toast(`Merged #${pr.number} into ${pr.base}${r.branchDeleted ? `, and deleted ${pr.branch}` : ""}`);
          done();
        } catch (err) {
          dialog.busy(null);
          // Branch protection and the like: GitHub's own sentence, as it is.
          dialog.error((err as Error).message);
        }
      },
    },
    h("div", { class: "dialog-text" }, pr.title),
    // "Some checks have not passed" would only repeat the line under it, which has the numbers.
    note && !(failing && pr.mergeableState === "unstable") ? h("div", { class: `pr-warn${note.bad ? " bad" : ""}` }, h("i", { html: icons.warn }), note.text) : null,
    failing ? h("div", { class: "pr-warn" }, h("i", { html: icons.warn }), `${checksText(pr.checks)}.`) : null,
    choices,
    canDelete ? h("label", { class: "pr-tick" }, remove, `Delete ${pr.branch} afterwards`) : null,
  );
  // A merge cannot be taken back: Enter must not do it by accident, so the keyboard starts on the choices.
  (choices.querySelector<HTMLElement>("input:checked") ?? m.ok).focus();
}

// ---- reviewing --------------------------------------------------------------------------------

type ReviewEvent = "comment" | "approve" | "request-changes";

export function openReview(pr: PrDetail, opts: { withClaude?: boolean; done: () => void }): void {
  const own = pr.mine;
  let event: ReviewEvent = "comment";
  const text = h("textarea", { class: "pr-text", rows: "9", "aria-label": "Review", placeholder: "What do you think of this change?", spellcheck: "true" });
  const hint = h("div", { class: "pr-about" }, `${mod()}↵ to submit`);
  const ask = sparkle("Draft with Claude", () => void draftIt());
  const kinds: { id: ReviewEvent; label: string; detail: string; off?: boolean }[] = [
    { id: "comment", label: "Comment", detail: "General feedback, no verdict." },
    { id: "approve", label: "Approve", detail: own ? "You cannot approve your own pull request." : "Good to merge.", off: own },
    { id: "request-changes", label: "Request changes", detail: own ? "You cannot request changes on your own pull request." : "Something has to change first.", off: own },
  ];
  const choices = h(
    "div",
    { class: "pr-choices", role: "radiogroup", "aria-label": "Kind of review" },
    ...kinds.map((k) =>
      h(
        "label",
        { class: `pr-choice${k.off ? " off" : ""}` },
        h("input", {
          type: "radio",
          name: "pr-review-kind",
          value: k.id,
          checked: k.id === event,
          disabled: k.off,
          onchange: () => {
            event = k.id;
          },
        }),
        h("span", {}, h("b", {}, k.label), h("small", {}, k.detail)),
      ),
    ),
  );
  const m = modal(
    {
      title: `Review #${pr.number}`,
      cls: "pr-review",
      ok: "Submit review",
      left: [ask],
      submit: async (dialog) => {
        if (event !== "approve" && !text.value.trim()) {
          dialog.error("Write something first");
          text.focus();
          return;
        }
        dialog.busy("Sending…");
        try {
          await prs.review(pr.number, { event, body: text.value });
          dialog.close();
          toast(event === "approve" ? `Approved #${pr.number}` : event === "request-changes" ? `Requested changes on #${pr.number}` : `Review posted on #${pr.number}`);
          opts.done();
        } catch (err) {
          dialog.busy(null);
          dialog.error((err as Error).message);
        }
      },
    },
    h("div", { class: "dialog-text" }, pr.title),
    text,
    hint,
    choices,
  );

  async function draftIt(): Promise<void> {
    const before = text.value;
    ask.disabled = true;
    ask.replaceChildren(h("i", { class: "spin" }), "Reading the diff…");
    try {
      const got = await prs.draftReview(pr.number);
      if (!m.box.isConnected) return;
      if ((text.value.trim() || before.trim()) && !(await confirm("Replace what you wrote?", "Claude's draft will take its place.", "Replace"))) return;
      text.value = got.body;
      // Nothing is posted until Submit: this is a draft to read and change.
      hint.textContent = "A draft by Claude. Read it and make it yours before you submit.";
      text.focus();
      text.setSelectionRange(0, 0);
      text.scrollTop = 0;
    } catch (err) {
      m.error((err as Error).message);
    } finally {
      ask.replaceChildren(h("i", { html: icons.sparkle }), "Draft with Claude");
      ask.disabled = false;
    }
  }

  text.focus();
  if (opts.withClaude) void draftIt();
}
