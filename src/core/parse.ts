/** Syntax gate: a file is saved only when this returns null. */
import { parse, type ParserPlugin } from "@babel/parser";

const SCRIPT = /\.([cm]?[jt]sx?)$/i;

export function syntaxError(file: string, text: string): string | null {
  const script = SCRIPT.exec(file);
  if (script) {
    const ext = script[1]!.toLowerCase();
    const plugins: ParserPlugin[] = [];
    if (ext.includes("ts")) plugins.push("typescript");
    // .ts cannot hold JSX; .js often does in Next projects.
    if (ext.endsWith("x") || ext.endsWith("js")) plugins.push("jsx");
    plugins.push("decorators-legacy");
    try {
      parse(text, { sourceType: "module", plugins, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true });
      return null;
    } catch (err) {
      const e = err as { message?: string; loc?: { line: number; column: number } };
      const where = e.loc ? `${e.loc.line}:${e.loc.column + 1} ` : "";
      return `${where}${(e.message ?? "syntax error").replace(/\s*\(\d+:\d+\)$/, "")}`;
    }
  }
  if (/\.json$/i.test(file)) {
    try {
      // tsconfig-style files allow comments and trailing commas.
      JSON.parse(stripJsonComments(text).replace(/,(\s*[}\]])/g, "$1"));
      return null;
    } catch (err) {
      return (err as Error).message;
    }
  }
  if (/\.(css|scss)$/i.test(file)) return braceError(text);
  return null;
}

/** Removes // and block comments that sit outside strings. */
function stripJsonComments(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') {
      const start = i;
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
      out += text.slice(start, i + 1);
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 1;
    } else out += c;
  }
  return out;
}

/** CSS has no cheap full parser here; unbalanced braces are what break a stylesheet mid-edit. */
function braceError(text: string): string | null {
  let depth = 0;
  let line = 1;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "\n") line++;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) return `${line}:1 unterminated comment`;
      line += text.slice(i, end).split("\n").length - 1;
      i = end + 1;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "{") depth++;
    else if (c === "}" && --depth < 0) return `${line}:1 unexpected }`;
  }
  return depth === 0 ? null : "unclosed {";
}
