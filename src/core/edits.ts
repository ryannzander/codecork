/**
 * Turns "replace this text with that" into one minimal span edit.
 * Pure string work: the editor port applies the result.
 */
import { parse } from "@babel/parser";

export interface Span {
  /** Offsets into the text the edit was computed against. */
  start: number;
  end: number;
  text: string;
}

export type Located = { ok: true; start: number; end: number } | { ok: false; reason: "missing" | "ambiguous"; count: number };

export function lineOf(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

export function offsetOf(text: string, line: number, col = 1): number {
  let offset = 0;
  for (let l = 1; l < line; l++) {
    const nl = text.indexOf("\n", offset);
    if (nl < 0) return text.length;
    offset = nl + 1;
  }
  return Math.min(text.length, offset + col - 1);
}

/**
 * Finds `old` in `text`. An exact match wins; several exact matches are
 * settled by `nearLine` (the circled element's line). Failing that, lines are
 * compared with indentation and trailing space ignored, since models often
 * re-indent what they quote.
 */
export function locate(text: string, old: string, nearLine?: number): Located {
  if (!old) return { ok: false, reason: "missing", count: 0 };
  const exact: number[] = [];
  for (let i = text.indexOf(old); i >= 0; i = text.indexOf(old, i + 1)) exact.push(i);
  if (exact.length === 1) return { ok: true, start: exact[0]!, end: exact[0]! + old.length };
  if (exact.length > 1) {
    if (nearLine === undefined) return { ok: false, reason: "ambiguous", count: exact.length };
    const best = closest(exact, (o) => lineOf(text, o), nearLine);
    return { ok: true, start: best, end: best + old.length };
  }

  const want = old.split("\n").map((l) => l.trim());
  while (want.length && want[0] === "") want.shift();
  while (want.length && want[want.length - 1] === "") want.pop();
  if (want.length === 0) return { ok: false, reason: "missing", count: 0 };
  const lines = text.split("\n");
  const starts: number[] = [];
  let offset = 0;
  const lineStart = lines.map((l) => {
    const at = offset;
    offset += l.length + 1;
    return at;
  });
  for (let i = 0; i + want.length <= lines.length; i++) {
    if (want.every((w, k) => lines[i + k]!.trim() === w)) starts.push(i);
  }
  if (starts.length === 0) return { ok: false, reason: "missing", count: 0 };
  let first = starts[0]!;
  if (starts.length > 1) {
    if (nearLine === undefined) return { ok: false, reason: "ambiguous", count: starts.length };
    first = closest(starts, (i) => i + 1, nearLine);
  }
  const last = first + want.length - 1;
  const lead = lines[first]!.length - lines[first]!.trimStart().length;
  return { ok: true, start: lineStart[first]! + lead, end: lineStart[last]! + lines[last]!.trimEnd().length };
}

function closest(items: number[], lineFor: (item: number) => number, nearLine: number): number {
  let best = items[0]!;
  let bestDist = Infinity;
  for (const item of items) {
    const d = Math.abs(lineFor(item) - nearLine);
    if (d < bestDist) {
      best = item;
      bestDist = d;
    }
  }
  return best;
}

/** When a fuzzy match dropped the indentation, give the replacement the indentation of the matched line. */
export function reindent(text: string, start: number, old: string, replacement: string): string {
  const lineStart = text.lastIndexOf("\n", start - 1) + 1;
  const indent = /^[ \t]*/.exec(text.slice(lineStart, start))?.[0] ?? "";
  if (start - lineStart !== indent.length) return replacement;
  const oldIndent = /^[ \t]*/.exec(old.replace(/^\n+/, ""))?.[0] ?? "";
  const lines = replacement.split("\n");
  return lines
    .map((l, i) => {
      const body = l.startsWith(oldIndent) ? l.slice(oldIndent.length) : l.trimStart();
      return i === 0 ? body : body.trim() === "" ? "" : indent + body;
    })
    .join("\n");
}

/** Shrinks a replacement to the characters that actually change, so the cursor types only those. */
export function minimal(text: string, start: number, end: number, replacement: string): Span {
  const old = text.slice(start, end);
  let head = 0;
  const max = Math.min(old.length, replacement.length);
  while (head < max && old.charCodeAt(head) === replacement.charCodeAt(head)) head++;
  let tail = 0;
  while (tail < max - head && old.charCodeAt(old.length - 1 - tail) === replacement.charCodeAt(replacement.length - 1 - tail)) tail++;
  return { start: start + head, end: end - tail, text: replacement.slice(head, replacement.length - tail) };
}

export function applySpan(text: string, span: Span): string {
  return text.slice(0, span.start) + span.text + text.slice(span.end);
}

export interface ClassChange {
  /** `line:col` of the host element whose className changed; joins with the file to make its stamp. */
  at: string;
  className: string;
}

/**
 * If `span` only changes the inside of a plain-string `className` on a host
 * element, returns the new class list so the live DOM can show it before the
 * save lands.
 */
export function classOnly(file: string, text: string, span: Span): ClassChange | null {
  if (!/\.[jt]sx$/.test(file) || /["'`{}\n<>]/.test(span.text)) return null;
  let ast: unknown;
  try {
    ast = parse(text, { sourceType: "module", plugins: file.endsWith(".tsx") ? ["typescript", "jsx"] : ["jsx"], errorRecovery: true });
  } catch {
    return null;
  }
  let found: ClassChange | null = null;
  const visit = (node: unknown): void => {
    if (found || !node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const n of node) visit(n);
      return;
    }
    const n = node as { type?: string; start?: number; end?: number; [k: string]: unknown };
    if (typeof n.start === "number" && typeof n.end === "number" && (n.end < span.start || n.start > span.end)) return;
    if (n.type === "JSXOpeningElement") {
      const name = n.name as { type: string; name?: string };
      const host = name.type === "JSXIdentifier" && /^[a-z]/.test(name.name ?? "");
      for (const attr of (n.attributes as { type: string; name?: { name?: string }; value?: { type: string; start: number; end: number; value: string } }[]) ?? []) {
        if (attr.type !== "JSXAttribute" || attr.name?.name !== "className" || attr.value?.type !== "StringLiteral") continue;
        const v = attr.value;
        // Strictly inside the quotes.
        if (span.start < v.start + 1 || span.end > v.end - 1) continue;
        if (!host) return;
        const loc = (n as unknown as { loc: { start: { line: number; column: number } } }).loc.start;
        const inner = text.slice(v.start + 1, v.end - 1);
        const rel = span.start - (v.start + 1);
        found = { at: `${loc.line}:${loc.column + 1}`, className: inner.slice(0, rel) + span.text + inner.slice(rel + (span.end - span.start)) };
        return;
      }
    }
    for (const key in n) {
      if (key === "loc" || key === "extra") continue;
      const v = n[key];
      if (v && typeof v === "object") visit(v);
    }
  };
  visit(ast);
  return found;
}
