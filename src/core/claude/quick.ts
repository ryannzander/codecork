/**
 * Quick path: one model turn, no tools. The model sees the exact code behind
 * the circled element and answers with search/replace blocks.
 */
import type { ElementInfo } from "../protocol";

export const QUICK_SYSTEM = `You are the quick-edit engine of CodeCork, a visual editor for Next.js (App Router) projects styled with Tailwind CSS. The user circled something in the live preview of their app and typed a change. Make the smallest source edit that achieves it.

Reply with edit blocks and nothing else. No prose, no markdown fences.

<edit path="relative/path.tsx">
<old>text exactly as it appears in the file</old>
<new>replacement text</new>
</edit>

Rules:
- <old> must be copied character for character from the code you were shown and must identify one place. Keep it short: usually a single line or a single attribute.
- Change only what the request needs. Keep the file's formatting, quote style and class ordering.
- Use Tailwind utilities that fit the classes already in use. Prefer the project's theme tokens when they are listed.
- Several <edit> blocks are allowed. Only edit files you were shown.
- When an element is rendered by a shared component and the request is about this one instance (its text, or a one-off style), edit the usage site, not the shared component.
- Never add comments or explanations to the code.
- If the change cannot be made correctly from the code shown (it needs other files, a new dependency, or the request is unclear), reply with exactly: <escalate>one short reason</escalate>`;

export interface QuickFile {
  path: string;
  code: string;
  fromLine: number;
  toLine: number;
  totalLines: number;
  /** Why this file is shown, e.g. "renders the circled element (line 13)". */
  role: string;
}

export interface QuickRequest {
  prompt: string;
  target: ElementInfo;
  parts: ElementInfo[];
  files: QuickFile[];
  url: string;
}

export function quickPrompt(req: QuickRequest): string {
  const out: string[] = [];
  out.push(`Change requested: ${req.prompt}`, "");
  out.push(`Page: ${pathOf(req.url)}`);
  out.push(`Circled element: ${describe(req.target)}`);
  if (req.parts.length) {
    out.push("It contains these circled elements:");
    for (const p of req.parts) out.push(`- ${describe(p)}`);
  }
  out.push("");
  for (const f of req.files) {
    const range = f.fromLine === 1 && f.toLine === f.totalLines ? "whole file" : `lines ${f.fromLine}-${f.toLine} of ${f.totalLines}`;
    out.push(`<file path="${f.path}" shows="${range}" role="${f.role}">`, f.code, "</file>", "");
  }
  return out.join("\n");
}

function describe(el: ElementInfo): string {
  const bits = [`<${el.tag}>`];
  if (el.text) bits.push(`text "${el.text.slice(0, 120)}"`);
  if (el.classes) bits.push(`classes "${el.classes.slice(0, 200)}"`);
  if (el.src) bits.push(`${el.inherited ? "inside the element written" : "written"} at ${el.src}`);
  if (el.use) bits.push(`rendered by the component used at ${el.use}`);
  return bits.join(", ");
}

function pathOf(url: string): string {
  try {
    const u = new URL(url);
    return u.pathname + u.search;
  } catch {
    return url;
  }
}

export interface QuickEdit {
  path: string;
  old: string;
  new: string;
}

export type QuickReply = { kind: "edits"; edits: QuickEdit[] } | { kind: "escalate"; reason: string } | { kind: "invalid"; reason: string };

const EDIT = /<edit\s+path="([^"]+)"\s*>\s*<old>([\s\S]*?)<\/old>\s*<new>([\s\S]*?)<\/new>\s*<\/edit>/g;

export function parseQuickReply(text: string): QuickReply {
  const escalate = /<escalate>([\s\S]*?)<\/escalate>/.exec(text);
  const edits: QuickEdit[] = [];
  for (const m of text.matchAll(EDIT)) {
    edits.push({ path: m[1]!.trim(), old: unpad(m[2]!), new: unpad(m[3]!) });
  }
  if (edits.length) return { kind: "edits", edits };
  if (escalate) return { kind: "escalate", reason: escalate[1]!.trim() };
  return { kind: "invalid", reason: "the reply contained no <edit> block" };
}

/** Models often put the tag contents on their own lines; drop that one wrapping newline. */
function unpad(s: string): string {
  return s.replace(/^\r?\n/, "").replace(/\r?\n[ \t]*$/, "");
}
