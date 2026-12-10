import { describe, expect, it } from "vitest";
import { applySpan, classOnly, lineOf, locate, minimal, offsetOf, reindent } from "../../src/core/edits";
import { lineDelta } from "../../src/core/tasks";
import { syntaxError } from "../../src/core/parse";
import { elementAt, excerpt } from "../../src/core/snippet";

const FILE = `export default function Home() {
  return (
    <main className="p-6">
      <h1 className="text-4xl font-bold">Edit what you see</h1>
      <p className="mt-4">One</p>
      <p className="mt-4">Two</p>
    </main>
  );
}
`;

describe("locate", () => {
  it("finds a unique exact match", () => {
    const r = locate(FILE, `className="text-4xl font-bold"`);
    expect(r.ok && FILE.slice(r.start, r.end)).toBe(`className="text-4xl font-bold"`);
  });

  it("reports ambiguity without a line hint and resolves it with one", () => {
    expect(locate(FILE, `className="mt-4"`)).toEqual({ ok: false, reason: "ambiguous", count: 2 });
    const r = locate(FILE, `className="mt-4"`, 6);
    expect(r.ok && lineOf(FILE, r.start)).toBe(6);
  });

  it("matches lines whose indentation differs", () => {
    const r = locate(FILE, `<p className="mt-4">One</p>\n<p className="mt-4">Two</p>`);
    expect(r.ok && FILE.slice(r.start, r.end)).toBe(`<p className="mt-4">One</p>\n      <p className="mt-4">Two</p>`);
  });

  it("reports missing text", () => {
    expect(locate(FILE, "nothing like this")).toEqual({ ok: false, reason: "missing", count: 0 });
    expect(locate(FILE, "")).toMatchObject({ ok: false });
  });
});

describe("minimal", () => {
  it("shrinks a replacement to the characters that change", () => {
    const old = `className="text-4xl font-bold"`;
    const start = FILE.indexOf(old);
    const span = minimal(FILE, start, start + old.length, `className="text-4xl font-bold text-red-600"`);
    expect(span.text).toBe(" text-red-600");
    expect(span.start).toBe(span.end);
    expect(applySpan(FILE, span)).toContain(`<h1 className="text-4xl font-bold text-red-600">`);
  });

  it("returns an empty span when nothing changes", () => {
    const span = minimal(FILE, 0, 10, FILE.slice(0, 10));
    expect(span).toMatchObject({ text: "" });
    expect(span.start).toBe(span.end);
  });

  it("handles pure deletions and replacements in the middle", () => {
    expect(minimal("abcXdef", 0, 7, "abcdef")).toEqual({ start: 3, end: 4, text: "" });
    expect(minimal("text-sm", 0, 7, "text-lg")).toEqual({ start: 5, end: 7, text: "lg" });
  });
});

describe("reindent", () => {
  it("gives a fuzzy-matched replacement the file's indentation", () => {
    const start = FILE.indexOf(`<p className="mt-4">One`);
    const out = reindent(FILE, start, `<p className="mt-4">One</p>`, `<p className="mt-4">One</p>\n<p>New</p>`);
    expect(out).toBe(`<p className="mt-4">One</p>\n      <p>New</p>`);
  });
});

describe("classOnly", () => {
  const spanFor = (from: string, to: string) => {
    const start = FILE.indexOf(from);
    return minimal(FILE, start, start + from.length, to);
  };

  it("detects a class-only change on a host element", () => {
    const res = classOnly("app/page.tsx", FILE, spanFor(`className="text-4xl font-bold"`, `className="text-4xl font-bold text-red-600"`));
    expect(res).toEqual({ at: "4:7", className: "text-4xl font-bold text-red-600" });
  });

  it("ignores changes that leave the class string", () => {
    expect(classOnly("app/page.tsx", FILE, spanFor("Edit what you see", "Hello"))).toBeNull();
    expect(classOnly("app/page.tsx", FILE, spanFor(`<h1 className="text-4xl font-bold">`, `<h2 className="text-4xl">`))).toBeNull();
  });

  it("ignores component usages and dynamic class names", () => {
    const comp = `const a = <Button className="px-2">x</Button>;`;
    const s1 = minimal(comp, 0, comp.length, comp.replace("px-2", "px-4"));
    expect(classOnly("a.tsx", comp, s1)).toBeNull();
    const dyn = "const a = <div className={`px-2 ${x}`}>x</div>;";
    const s2 = minimal(dyn, 0, dyn.length, dyn.replace("px-2", "px-4"));
    expect(classOnly("a.tsx", dyn, s2)).toBeNull();
  });
});

describe("offsets", () => {
  it("round-trips lines and offsets", () => {
    const at = offsetOf(FILE, 4, 7);
    expect(FILE.slice(at, at + 3)).toBe("<h1");
    expect(lineOf(FILE, at)).toBe(4);
  });
});

describe("syntaxError", () => {
  it("accepts valid TSX and rejects broken TSX", () => {
    expect(syntaxError("a.tsx", FILE)).toBeNull();
    expect(syntaxError("a.tsx", FILE.replace("</h1>", ""))).toMatch(/^\d+:\d+ /);
  });

  it("treats .ts as JSX-free and .js as JSX-capable", () => {
    expect(syntaxError("a.ts", "const a = <T,>(x: T) => x;")).toBeNull();
    expect(syntaxError("a.js", "export const A = () => <div/>;")).toBeNull();
  });

  it("checks JSON (with comments) and CSS braces", () => {
    expect(syntaxError("tsconfig.json", `{ // c\n "a": 1, }`)).toBeNull();
    expect(syntaxError("package.json", `{ "a": }`)).not.toBeNull();
    expect(syntaxError("a.css", `@theme { --x: 1; }\n.a { color: red; }`)).toBeNull();
    expect(syntaxError("a.css", `.a { color: red;`)).toBe("unclosed {");
    expect(syntaxError("a.css", `.a { content: "}"; }`)).toBeNull();
  });

  it("does not judge files it cannot parse", () => {
    expect(syntaxError("README.md", "{{{")).toBeNull();
  });
});

describe("snippet", () => {
  it("finds the element at a stamp", () => {
    const el = elementAt("app/page.tsx", FILE, 3, 5);
    expect(el).toMatchObject({ startLine: 3, endLine: 7 });
    expect(elementAt("app/page.tsx", FILE, 4, 7)).toMatchObject({ startLine: 4, endLine: 4 });
    expect(elementAt("app/page.tsx", FILE, 1, 1)).toBeNull();
  });

  it("shows small files whole and cuts large ones around the element", () => {
    expect(excerpt(FILE, { startLine: 4, endLine: 4 })).toMatchObject({ fromLine: 1, whole: true });
    const big = Array.from({ length: 600 }, (_, i) => `// line ${i + 1}`).join("\n");
    const ex = excerpt(big, { startLine: 300, endLine: 310 });
    expect(ex).toMatchObject({ fromLine: 288, toLine: 322, whole: false, totalLines: 600 });
  });
});

describe("lineDelta", () => {
  const text = "one\ntwo\nthree\n";
  const at = (needle: string): number => text.indexOf(needle);

  it("counts a change inside a line as one line out and one in", () => {
    expect(lineDelta(text, at("two"), at("two") + 3, "TWO")).toEqual({ added: 1, removed: 1 });
    expect(lineDelta(text, at("two") + 3, at("two") + 3, ", again")).toEqual({ added: 1, removed: 1 });
  });

  it("counts whole lines put in or taken out without touching their neighbours", () => {
    expect(lineDelta(text, at("two"), at("two"), "new\n")).toEqual({ added: 1, removed: 0 });
    expect(lineDelta(text, at("two"), at("three"), "")).toEqual({ added: 0, removed: 1 });
    expect(lineDelta(text, text.length, text.length, "four\nfive\n")).toEqual({ added: 2, removed: 0 });
  });

  it("counts a change across lines by the lines it leaves different", () => {
    expect(lineDelta(text, at("ne"), at("hree"), "N\nT")).toEqual({ added: 2, removed: 3 });
    expect(lineDelta(text, at("two"), at("two") + 3, "two")).toEqual({ added: 0, removed: 0 });
    expect(lineDelta("", 0, 0, "a\nb")).toEqual({ added: 2, removed: 0 });
  });
});
