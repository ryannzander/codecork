/** Cuts the code a model needs to see out of a file, around a stamped element. */
import { parse } from "@babel/parser";
import { offsetOf } from "./edits";

export interface ElementRange {
  start: number;
  end: number;
  startLine: number;
  endLine: number;
}

/** The JSX element whose opening tag starts at `line:col` (1-based), or the nearest one on that line. */
export function elementAt(file: string, text: string, line: number, col: number): ElementRange | null {
  let ast: unknown;
  try {
    ast = parse(text, { sourceType: "module", plugins: /\.[cm]?tsx?$/.test(file) ? ["typescript", "jsx"] : ["jsx"], errorRecovery: true });
  } catch {
    return null;
  }
  type N = { type?: string; start: number; end: number; loc: { start: { line: number; column: number }; end: { line: number } }; [k: string]: unknown };
  let best: N | null = null;
  let bestDist = Infinity;
  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const n of node) visit(n);
      return;
    }
    const n = node as N;
    if (n.type === "JSXElement" && n.loc.start.line === line) {
      const d = Math.abs(n.loc.start.column + 1 - col);
      if (d < bestDist) {
        best = n;
        bestDist = d;
      }
    }
    for (const key in n) {
      if (key === "loc" || key === "extra") continue;
      const v = n[key];
      if (v && typeof v === "object") visit(v);
    }
  };
  visit(ast);
  if (!best) return null;
  const b = best as N;
  return { start: b.start, end: b.end, startLine: b.loc.start.line, endLine: b.loc.end.line };
}

export interface Excerpt {
  /** 1-based, inclusive. */
  fromLine: number;
  toLine: number;
  totalLines: number;
  code: string;
  whole: boolean;
}

const WHOLE_FILE_LINES = 220;
const CONTEXT = 12;
const MAX_LINES = 140;

/**
 * A small file is shown whole (the model edits best with full context and the
 * cost is a few hundred tokens). A large one is cut to the element plus a
 * margin.
 */
export function excerpt(text: string, focus: { startLine: number; endLine: number } | null): Excerpt {
  const lines = text.split("\n");
  if (lines.length <= WHOLE_FILE_LINES || !focus) {
    const to = Math.min(lines.length, focus ? lines.length : WHOLE_FILE_LINES);
    return { fromLine: 1, toLine: to, totalLines: lines.length, code: lines.slice(0, to).join("\n"), whole: to === lines.length };
  }
  const from = Math.max(1, focus.startLine - CONTEXT);
  const to = Math.min(lines.length, Math.min(focus.endLine, focus.startLine + MAX_LINES) + CONTEXT);
  return { fromLine: from, toLine: to, totalLines: lines.length, code: lines.slice(from - 1, to).join("\n"), whole: false };
}

/** The opening tag's first line, for pointing the model at the circled element. */
export function tagLine(text: string, line: number): string {
  const start = offsetOf(text, line);
  const end = text.indexOf("\n", start);
  return text.slice(start, end < 0 ? undefined : end).trim();
}
