/**
 * The pure modules, checked against generated input: the model catalogue,
 * span edits, the syntax gate, snippets, folder names, selection geometry
 * and the JSX stamp.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { parse } from "@babel/parser";
import { describe, expect, it } from "vitest";
import { applySpan, classOnly, lineOf, locate, minimal, offsetOf, reindent } from "../../src/core/edits";
import { DEFAULT_EFFORT, DEFAULT_MODEL, EFFORTS, EFFORT_HINT, EFFORT_LABEL, MODELS, PERMISSIONS, PERMISSION_HINT, PERMISSION_LABEL, clampEffort, familyOf, modelInfo, prettyModel, type Effort } from "../../src/core/models";
import { syntaxError } from "../../src/core/parse";
import { isEmptyDir, scaffold, slug, uniqueDir } from "../../src/core/scaffold";
import { elementAt, excerpt, tagLine } from "../../src/core/snippet";
import { parseQuickReply, quickPrompt } from "../../src/core/claude/quick";
import { CLICK_SLOP, INSIDE, bounds, centroid, circled, coverage, pathLength, placePopup, pointInPolygon, rectPath, type Candidate, type Point } from "../../src/overlay/geometry";
import { SRC_ATTR, USE_ATTR, parseStamp, stamp } from "../../src/stamp/transform";
import { tmp } from "../fixtures/harness";
import { fc } from "../fixtures/prop";

const anyString = (maxLength = 80): fc.Arbitrary<string> => fc.oneof(fc.string({ maxLength }), fc.string({ unit: "binary", maxLength }), fc.array(fc.integer({ min: 0, max: 0xffff }), { maxLength }).map((c) => String.fromCharCode(...c)));
/** Text that looks like source: short lines, indentation, repeats. */
const codeText = (): fc.Arbitrary<string> =>
  fc
    .array(fc.tuple(fc.constantFrom("", "  ", "    ", "\t"), fc.constantFrom("a", "b", "<p>One</p>", "<p>Two</p>", "return (", ");", "}", "{", "x = 1;", "", "className=\"mt-4\""), fc.constantFrom("", " ", "  ")), { maxLength: 12 })
    .chain((lines) => fc.constantFrom("\n", "\r\n").map((nl) => lines.map(([i, l, t]) => i + l + t).join(nl)));

describe("models", () => {
  it("has a catalogue that makes sense", () => {
    expect(new Set(MODELS.map((m) => m.id)).size).toBe(MODELS.length);
    expect(MODELS.some((m) => m.id === DEFAULT_MODEL)).toBe(true);
    expect(EFFORTS).toContain(DEFAULT_EFFORT);
    for (const m of MODELS) {
      expect(m.id).toMatch(/^claude-[a-z]+-[\d-]+$/);
      expect(m.name.length).toBeGreaterThan(0);
      expect(m.window).toBeGreaterThanOrEqual(100_000);
      expect(familyOf(m.id)).toBe(m.family);
      // Efforts are listed lowest first, each a known level, none twice.
      expect(m.efforts.map((e) => EFFORTS.indexOf(e))).toEqual([...new Set(m.efforts.map((e) => EFFORTS.indexOf(e)))].sort((a, b) => a - b));
      expect(m.efforts.every((e) => EFFORTS.includes(e))).toBe(true);
      expect(prettyModel(m.id)).toBe(m.name);
    }
    for (const e of EFFORTS) expect(EFFORT_LABEL[e] && EFFORT_HINT[e]).toBeTruthy();
    for (const p of PERMISSIONS) expect(PERMISSION_LABEL[p] && PERMISSION_HINT[p]).toBeTruthy();
    // The newest of each family is offered up front; the rest are filed under older models.
    expect(MODELS.filter((m) => !m.older).map((m) => m.family).sort()).toEqual(["fable", "haiku", "opus", "sonnet"]);
  });

  it.each(MODELS.map((m) => [m.id, m] as const))("modelInfo(%s) is its catalogue entry", (id, entry) => {
    expect(modelInfo(id)).toBe(entry);
  });

  it("resolves the short names to the newest model of the family", () => {
    for (const family of ["fable", "opus", "sonnet", "haiku"] as const) {
      const info = modelInfo(family);
      expect(info.family).toBe(family);
      expect(info.older).toBeUndefined();
      expect(MODELS).toContain(info);
    }
  });

  it("gives an unknown model a permissive stand-in and never throws", () => {
    expect(modelInfo("claude-opus-9-1")).toEqual({ id: "claude-opus-9-1", name: "Opus 9.1", family: "opus", hint: "Custom model", efforts: EFFORTS, window: 200_000 });
    expect(modelInfo("claude-haiku-6-20270101").name).toBe("Haiku 6");
    expect(modelInfo("my-gateway/model").name).toBe("my-gateway/model");
    expect(modelInfo("").family).toBe("sonnet");
    for (const odd of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"]) {
      const info = modelInfo(odd);
      expect(info).toMatchObject({ id: odd, name: odd, family: "sonnet", efforts: EFFORTS });
      expect(clampEffort(odd, "max")).toBe("max");
    }
    fc.assert(
      fc.property(anyString(40), fc.constantFrom(...EFFORTS), (id, effort) => {
        const info = modelInfo(id);
        expect(typeof info.name).toBe("string");
        expect(["fable", "opus", "sonnet", "haiku"]).toContain(info.family);
        expect(info.window).toBeGreaterThan(0);
        const clamped = clampEffort(id, effort);
        expect(clamped === undefined ? info.efforts.length === 0 : info.efforts.includes(clamped)).toBe(true);
      }),
      { numRuns: 2000 },
    );
  });

  describe.each(MODELS.map((m) => [m.id, m] as const))("clampEffort for %s", (id, m) => {
    it.each(EFFORTS)("%s lands on a level the model accepts", (effort) => {
      const got = clampEffort(id, effort);
      if (m.efforts.length === 0) return expect(got).toBeUndefined();
      expect(m.efforts).toContain(got);
      if (m.efforts.includes(effort)) return expect(got).toBe(effort);
      // Not offered: the nearest lower level, or the lowest there is when none is lower.
      const lower = [...m.efforts].reverse().find((e) => EFFORTS.indexOf(e) < EFFORTS.indexOf(effort));
      expect(got).toBe(lower ?? m.efforts[0]);
      // Clamping what was clamped changes nothing.
      expect(clampEffort(id, got as Effort)).toBe(got);
    });
  });

  it("clamps the documented cases", () => {
    expect(clampEffort("claude-opus-4-6", "xhigh")).toBe("high");
    expect(clampEffort("claude-opus-4-5", "max")).toBe("high");
    expect(clampEffort("claude-opus-4-5", "xhigh")).toBe("high");
    expect(clampEffort("claude-haiku-4-5", "low")).toBeUndefined();
    expect(clampEffort("sonnet", "xhigh")).toBe("xhigh");
    expect(clampEffort("claude-sonnet-4-6", "max")).toBe("max");
  });
});

describe("edits", () => {
  it("lineOf and offsetOf agree with each other for every offset", () => {
    fc.assert(
      fc.property(fc.oneof(codeText(), anyString(120)), (text) => {
        const newlines = [...text].filter((c) => c === "\n").length;
        expect(lineOf(text, 0)).toBe(1);
        expect(lineOf(text, text.length)).toBe(newlines + 1);
        expect(lineOf(text, text.length + 50)).toBe(newlines + 1);
        let last = 1;
        for (let o = 0; o <= text.length; o++) {
          const line = lineOf(text, o);
          expect(line).toBeGreaterThanOrEqual(last);
          expect(line - last).toBeLessThanOrEqual(1);
          last = line;
          const lineStart = o === 0 ? 0 : text.lastIndexOf("\n", o - 1) + 1;
          expect(offsetOf(text, line, o - lineStart + 1)).toBe(o);
          expect(offsetOf(text, line)).toBe(lineStart);
        }
        // Past the end is the end.
        expect(offsetOf(text, newlines + 5)).toBe(text.length);
        expect(offsetOf(text, 1, text.length + 10)).toBe(text.length);
      }),
      { numRuns: 1000 },
    );
  });

  it("minimal changes only what differs and applySpan lands on the same text", () => {
    fc.assert(
      fc.property(anyString(60), fc.nat(60), fc.nat(60), anyString(30), (text, a, b, replacement) => {
        const start = Math.min(a, b, text.length);
        const end = Math.min(Math.max(a, b), text.length);
        const span = minimal(text, start, end, replacement);
        expect(applySpan(text, span)).toBe(text.slice(0, start) + replacement + text.slice(end));
        expect(span.start).toBeGreaterThanOrEqual(start);
        expect(span.end).toBeLessThanOrEqual(end);
        expect(span.start).toBeLessThanOrEqual(span.end);
        expect(span.text.length).toBeLessThanOrEqual(replacement.length);
        const removed = text.slice(span.start, span.end);
        // Nothing left to trim from either end.
        if (removed && span.text) {
          expect(removed[0]).not.toBe(span.text[0]);
          expect(removed[removed.length - 1] === span.text[span.text.length - 1] && removed.length > 1 && span.text.length > 1).toBe(false);
        }
        if (replacement === text.slice(start, end)) {
          expect(span.text).toBe("");
          expect(span.start).toBe(span.end);
        }
      }),
      { numRuns: 3000 },
    );
  });

  it("a minimal span can be undone by its inverse", () => {
    fc.assert(
      fc.property(anyString(60), fc.nat(60), fc.nat(60), anyString(30), (text, a, b, replacement) => {
        const start = Math.min(a, b, text.length);
        const end = Math.min(Math.max(a, b), text.length);
        const span = minimal(text, start, end, replacement);
        const after = applySpan(text, span);
        const inverse = { start: span.start, end: span.start + span.text.length, text: text.slice(span.start, span.end) };
        expect(applySpan(after, inverse)).toBe(text);
      }),
      { numRuns: 2000 },
    );
  });

  it("locate finds text that occurs once exactly where it is", () => {
    fc.assert(
      fc.property(anyString(40), fc.string({ minLength: 1, maxLength: 10 }), anyString(40), (before, old, after) => {
        const text = `${before}${old}${after}`;
        const exact: number[] = [];
        for (let i = text.indexOf(old); i >= 0; i = text.indexOf(old, i + 1)) exact.push(i);
        const found = locate(text, old);
        if (exact.length === 1) expect(found).toEqual({ ok: true, start: exact[0], end: exact[0]! + old.length });
        else expect(found).toEqual({ ok: false, reason: "ambiguous", count: exact.length });
        // A line hint always settles it on one of the real places.
        const hinted = locate(text, old, 1);
        expect(hinted.ok && exact.includes(hinted.start) && text.slice(hinted.start, hinted.end) === old).toBe(true);
      }),
      { numRuns: 3000 },
    );
  });

  it("locate never throws, and whatever it finds is inside the text and reads like what was asked for", () => {
    fc.assert(
      fc.property(codeText(), fc.oneof(codeText(), anyString(20)), fc.option(fc.integer({ min: -5, max: 40 }), { nil: undefined }), (text, old, near) => {
        const found = locate(text, old, near);
        if (!found.ok) {
          expect(["missing", "ambiguous"]).toContain(found.reason);
          if (found.reason === "ambiguous") expect(found.count).toBeGreaterThan(1);
          if (found.reason === "ambiguous") expect(near).toBeUndefined();
          return;
        }
        expect(found.start).toBeGreaterThanOrEqual(0);
        expect(found.end).toBeLessThanOrEqual(text.length);
        expect(found.start).toBeLessThan(found.end);
        const got = text.slice(found.start, found.end);
        if (text.includes(old)) expect(got).toBe(old);
        else {
          // A match with indentation ignored: the same lines once trimmed.
          const trimmed = (s: string): string[] => {
            const lines = s.split("\n").map((l) => l.trim());
            while (lines.length && lines[0] === "") lines.shift();
            while (lines.length && lines[lines.length - 1] === "") lines.pop();
            return lines;
          };
          expect(trimmed(got)).toEqual(trimmed(old));
        }
      }),
      { numRuns: 3000 },
    );
    for (const text of ["", "a", "\n\n"]) for (const old of ["", "\n", "  ", "\n \n"]) expect(locate(text, old).ok && text.includes(old) === false).toBe(false);
  });

  it("locate, minimal and applySpan together replace exactly the quoted text", () => {
    fc.assert(
      fc.property(codeText(), fc.constantFrom("UNIQUE-MARK", "<b>new</b>", "x"), anyString(20), fc.nat(200), (text, old, replacement, at) => {
        fc.pre(!text.includes(old));
        const pos = Math.min(at, text.length);
        const doc = text.slice(0, pos) + old + text.slice(pos);
        fc.pre(doc.indexOf(old) === doc.lastIndexOf(old));
        const found = locate(doc, old);
        expect(found.ok).toBe(true);
        if (!found.ok) return;
        expect(applySpan(doc, minimal(doc, found.start, found.end, replacement))).toBe(text.slice(0, pos) + replacement + text.slice(pos));
      }),
      { numRuns: 2000 },
    );
  });

  it("reindent keeps the line count, leaves mid-line matches alone and gives later lines the matched indentation", () => {
    fc.assert(
      fc.property(codeText(), fc.nat(200), codeText(), codeText(), (text, at, old, replacement) => {
        const start = Math.min(at, text.length);
        const out = reindent(text, start, old, replacement);
        expect(out.split("\n").length).toBe(replacement.split("\n").length);
        const lineStart = text.lastIndexOf("\n", start - 1) + 1;
        const lead = text.slice(lineStart, start);
        if (!/^[ \t]*$/.test(lead)) expect(out).toBe(replacement);
        else out.split("\n").slice(1).forEach((l) => expect(l === "" || l.startsWith(lead)).toBe(true));
      }),
      { numRuns: 2000 },
    );
    expect(reindent("    <p>One</p>\n", 4, "<p>One</p>", "<p>\n  Uno\n</p>")).toBe("<p>\n      Uno\n    </p>");
    expect(reindent("    <p>One</p>\n", 4, "  <p>One</p>", "  <p>\n    Uno\n\n  </p>")).toBe("<p>\n      Uno\n\n    </p>");
  });

  it("classOnly never throws and only reports class lists of plain elements", () => {
    const file = `export const A = () => <div className="p-4 mt-2"><Card className="x y" /><p className={cx("a")}>t</p></div>;\n`;
    fc.assert(
      fc.property(fc.nat(file.length), fc.nat(6), fc.constantFrom("", "z", "mt-8", " gap-2", '"', "{", "\n", "<"), fc.constantFrom("a.tsx", "a.jsx", "a.ts", "a.css"), (start, len, text, name) => {
        const span = { start, end: Math.min(file.length, start + len), text };
        const out = classOnly(name, file, span);
        if (!out) return;
        expect(name).toMatch(/\.[jt]sx$/);
        expect(out.at).toBe("1:24");
        expect(text).not.toMatch(/["'`{}\n<>]/);
        expect(out.className).toBe(applySpan(file, span).slice(file.indexOf('"p-4') + 1, applySpan(file, span).indexOf('"><Card')));
      }),
      { numRuns: 2000 },
    );
    expect(classOnly("a.tsx", "not < valid >>> jsx {{{", { start: 1, end: 2, text: "x" })).toBeNull();
  });
});

describe("syntaxError", () => {
  it("accepts any JSON value however it is written, comments and trailing commas included", () => {
    fc.assert(
      fc.property(fc.jsonValue(), fc.constantFrom(0, 2, "\t"), (value, indent) => {
        const text = JSON.stringify(value, null, indent);
        expect(syntaxError("data.json", text)).toBeNull();
        expect(syntaxError("DATA.JSON", `// note\n/* block */\n${text}\n// end`)).toBeNull();
      }),
      { numRuns: 2000 },
    );
    expect(syntaxError("tsconfig.json", '{\n  // comment\n  "a": [1, 2,],\n  "b": "http://x/*y*/", /* c */\n}\n')).toBeNull();
    expect(syntaxError("a.json", '{ "a": "//not a comment", "b": "/* nor this */", "c": "quote \\" // still inside" }')).toBeNull();
  });

  it.each([
    ["a.json", "{"],
    ["a.json", '{ "a": }'],
    ["a.json", ""],
    ["a.json", "/* never closed"],
    ["a.ts", "const = ;"],
    ["a.ts", "const a = <div />;"],
    ["a.tsx", "const a = <div>;"],
    ["a.jsx", "function ("],
    ["a.js", "let let = 1"],
    ["a.mjs", "export default {"],
    ["a.cjs", "module.exports = ("],
    ["a.mts", "type A = ;"],
    ["a.css", "a { color: red;"],
    ["a.css", "a { color: red; } }"],
    ["a.scss", ".a { .b { c: d; }"],
    ["a.css", "/* open"],
  ])("rejects %s containing %j with a message", (file, text) => {
    const err = syntaxError(file, text);
    expect(typeof err).toBe("string");
    expect(err!.length).toBeGreaterThan(0);
    expect(err).not.toMatch(/\(\d+:\d+\)$/);
  });

  it.each([
    ["a.ts", "export const a: number = 1;\nenum E { A }\n"],
    ["a.ts", "const a = <T,>(x: T) => x;"],
    ["a.tsx", "export default () => <div className=\"a\">{1 + 1}</div>;"],
    ["a.js", "export const A = () => <a href=\"/\">x</a>;"],
    ["a.jsx", "const a = <></>;"],
    ["a.mjs", "export default await Promise.resolve(1);"],
    ["a.cjs", "return 1;"],
    ["a.ts", "@dec class A {}"],
    ["a.css", 'a { content: "}"; } /* } */ b { c: url(\'{\'); }'],
    ["a.css", ""],
    ["a.scss", ".a { .b { c: d; } }"],
    ["README.md", "anything {{{ goes"],
    ["a.html", "<div>"],
    ["noext", "{"],
    [".env", "A=1"],
  ])("accepts %s containing %j", (file, text) => {
    expect(syntaxError(file, text)).toBeNull();
  });

  it("never throws, whatever the file is called and whatever is in it", () => {
    fc.assert(
      fc.property(fc.constantFrom("a.ts", "a.tsx", "a.js", "a.jsx", "a.mjs", "a.cjs", "a.json", "a.css", "a.scss", "a.md", "a", "a.TSX", ".json", "weird.ts.bak"), fc.oneof(anyString(120), codeText()), (file, text) => {
        const err = syntaxError(file, text);
        expect(err === null || (typeof err === "string" && err.length > 0)).toBe(true);
      }),
      { numRuns: 3000 },
    );
  });

  it("agrees with the brace count for stylesheets made of balanced blocks", () => {
    const block: fc.Arbitrary<string> = fc.letrec((tie) => ({
      rule: fc.oneof({ depthSize: "small" }, fc.constantFrom("a: b;", "/* } */", '"}"', "'{'", ""), fc.array(tie("rule"), { maxLength: 3 }).map((inner) => `.x { ${inner.join(" ")} }`)),
    })).rule as fc.Arbitrary<string>;
    fc.assert(
      fc.property(fc.array(block, { maxLength: 5 }), fc.constantFrom("", "{", "}", "/*"), (rules, junk) => {
        const css = rules.join("\n");
        expect(syntaxError("a.css", css)).toBeNull();
        if (junk) expect(syntaxError("a.css", `${css}\n${junk}`)).not.toBeNull();
      }),
      { numRuns: 1000 },
    );
  });
});

describe("snippets", () => {
  const big = Array.from({ length: 400 }, (_, i) => `  <p>line ${i + 1}</p>`).join("\n");

  it("excerpt always cuts whole lines out of the file and says which", () => {
    fc.assert(
      fc.property(fc.oneof(codeText(), fc.constant(big), fc.nat(600).map((n) => "x\n".repeat(n))), fc.option(fc.tuple(fc.integer({ min: 1, max: 500 }), fc.nat(300)), { nil: null }), (text, focus) => {
        const lines = text.split("\n");
        const ex = excerpt(text, focus && { startLine: focus[0], endLine: focus[0] + focus[1] });
        expect(ex.totalLines).toBe(lines.length);
        expect(ex.fromLine).toBeGreaterThanOrEqual(1);
        expect(ex.toLine).toBeLessThanOrEqual(Math.max(lines.length, ex.fromLine));
        expect(ex.code).toBe(lines.slice(ex.fromLine - 1, ex.toLine).join("\n"));
        if (ex.whole) expect(ex.code).toBe(text);
        if (lines.length <= 220) expect(ex).toMatchObject({ fromLine: 1, toLine: lines.length, whole: true });
        else {
          expect(ex.whole).toBe(false);
          expect(ex.toLine - ex.fromLine).toBeLessThanOrEqual(220);
          if (focus && focus[0] <= lines.length) expect(ex.fromLine).toBeLessThanOrEqual(focus[0]);
        }
      }),
      { numRuns: 1000 },
    );
  });

  it("finds the element a stamp points at, in a file of any size", () => {
    const file = `export default function Page() {\n  return (\n    <main>\n      <h1 className="a">Title</h1> <span>x</span>\n      <Card title="t">\n        <p>body</p>\n      </Card>\n    </main>\n  );\n}\n`;
    expect(elementAt("app/page.tsx", file, 4, 7)).toMatchObject({ startLine: 4, endLine: 4 });
    expect(file.slice(elementAt("p.tsx", file, 4, 7)!.start, elementAt("p.tsx", file, 4, 7)!.end)).toBe('<h1 className="a">Title</h1>');
    expect(file.slice(elementAt("p.tsx", file, 4, 36)!.start, elementAt("p.tsx", file, 4, 36)!.end)).toBe("<span>x</span>");
    expect(elementAt("p.tsx", file, 5, 7)).toMatchObject({ startLine: 5, endLine: 7 });
    expect(elementAt("p.jsx", file, 3, 5)).toMatchObject({ startLine: 3, endLine: 8 });
    expect(elementAt("p.tsx", file, 1, 1)).toBeNull();
    expect(elementAt("p.tsx", file, 99, 1)).toBeNull();
    expect(tagLine(file, 4)).toBe('<h1 className="a">Title</h1> <span>x</span>');
    expect(tagLine(file, 10)).toBe("}");
    expect(tagLine(file, 999)).toBe("");
    fc.assert(
      fc.property(fc.oneof(anyString(100), codeText()), fc.integer({ min: -2, max: 30 }), fc.integer({ min: -2, max: 80 }), (text, line, col) => {
        const el = elementAt("x.tsx", text, line, col);
        if (el) {
          expect(el.startLine).toBe(line);
          expect(el.endLine).toBeGreaterThanOrEqual(el.startLine);
          expect(text.slice(el.start, el.end).startsWith("<")).toBe(true);
        }
        expect(typeof tagLine(text, line)).toBe("string");
      }),
      { numRuns: 1500 },
    );
  });

  it("reads quick replies of any shape without throwing", () => {
    fc.assert(
      fc.property(fc.array(fc.oneof(anyString(30), fc.constantFrom("<edit path=\"a.tsx\">", "<old>", "</old>", "<new>", "</new>", "</edit>", "<escalate>", "</escalate>", "\n", "```")), { maxLength: 14 }), (parts) => {
        const reply = parseQuickReply(parts.join(""));
        expect(["edits", "escalate", "invalid"]).toContain(reply.kind);
        if (reply.kind === "edits") {
          expect(reply.edits.length).toBeGreaterThan(0);
          for (const e of reply.edits) expect([typeof e.path, typeof e.old, typeof e.new]).toEqual(["string", "string", "string"]);
        }
      }),
      { numRuns: 2000 },
    );
    const el = { tag: "p", classes: "", text: "", html: "", rect: { x: 0, y: 0, w: 1, h: 1 } };
    expect(quickPrompt({ prompt: "x", url: "not a url", target: el, parts: [el], files: [] })).toContain("Page: not a url");
  });
});

describe("scaffold names", () => {
  it("slug is always a safe folder name", () => {
    fc.assert(
      fc.property(fc.oneof(anyString(120), fc.string({ unit: "grapheme", maxLength: 60 }), fc.constantFrom("../../etc/passwd", "..", ".", "/", "C:\\Windows", "a/b\\c", "con", "   ", "-----", "the a an", "Ünïcödé Çafé", "日本語 アプリ", "<script>")), (text) => {
        const s = slug(text);
        expect(s).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
        expect(s.length).toBeLessThanOrEqual(40);
        expect(s.split("-").length).toBeLessThanOrEqual(text.trim() ? 40 : 2);
        expect(path.basename(s)).toBe(s);
        // A slug is a fixed point unless it is made of filler words only.
        expect(slug(s).length).toBeGreaterThan(0);
      }),
      { numRuns: 3000 },
    );
    expect(slug("Build me a habit tracker for runners, please!")).toBe("habit-tracker-for-runners");
    expect(slug("the app")).toBe("the-app");
    expect(slug("Ünïcödé Çafé")).toBe("unicode-cafe");
    expect(slug("../../etc/passwd")).toBe("etc-passwd");
    expect(slug("日本語")).toBe("new-app");
    expect(slug("one two three four five six")).toBe("one-two-three-four");
  });

  it("uniqueDir never returns a folder that exists, and counts up from 2", () => {
    const base = tmp("codecork-unique-");
    fc.assert(
      fc.property(fc.constantFrom("app", "site", "new-app"), fc.nat(5), (name, taken) => {
        const made: string[] = [];
        for (let i = 0; i < taken; i++) {
          const dir = uniqueDir(base, name);
          expect(fs.existsSync(dir)).toBe(false);
          fs.mkdirSync(dir);
          made.push(path.basename(dir));
        }
        expect(made).toEqual(Array.from({ length: taken }, (_, i) => (i === 0 ? name : `${name}-${i + 1}`)));
        expect(path.dirname(uniqueDir(base, name))).toBe(base);
        for (const m of made) fs.rmdirSync(path.join(base, m));
      }),
      { numRuns: 60 },
    );
    // A file in the way counts as taken too, and a missing base folder is fine.
    fs.writeFileSync(path.join(base, "file"), "");
    expect(uniqueDir(base, "file")).toBe(path.join(base, "file-2"));
    expect(uniqueDir(path.join(base, "nope"), "x")).toBe(path.join(base, "nope", "x"));
  });

  it("scaffolds files that all pass the syntax gate, and leaves existing files alone", () => {
    const dir = path.join(tmp("codecork-scaffold-"), "My App!");
    const title = 'A "quoted" </title> title\nwith a newline';
    const written = scaffold(dir, title);
    expect(written.sort()).toEqual([".gitignore", "app/globals.css", "app/layout.tsx", "app/page.tsx", "next.config.ts", "package.json", "postcss.config.mjs", "tsconfig.json"]);
    for (const rel of written) expect(syntaxError(rel, fs.readFileSync(path.join(dir, rel), "utf8")), rel).toBeNull();
    expect(JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).name).toBe("my-app");
    expect(fs.readFileSync(path.join(dir, "app/layout.tsx"), "utf8")).toContain(JSON.stringify(title));
    expect(isEmptyDir(dir)).toBe(false);
    fs.writeFileSync(path.join(dir, "app/page.tsx"), "mine");
    fs.rmSync(path.join(dir, "next.config.ts"));
    expect(scaffold(dir, "Other")).toEqual(["next.config.ts"]);
    expect(fs.readFileSync(path.join(dir, "app/page.tsx"), "utf8")).toBe("mine");
    const dots = tmp("codecork-dots-");
    fs.writeFileSync(path.join(dots, ".gitkeep"), "");
    expect(isEmptyDir(dots)).toBe(true);
    expect(isEmptyDir(path.join(dots, "missing"))).toBe(false);
    expect(isEmptyDir(path.join(dots, ".gitkeep"))).toBe(false);
  });
});

describe("selection geometry", () => {
  const coord = fc.integer({ min: -2000, max: 2000 });
  const point = fc.record({ x: coord, y: coord });
  const size = fc.integer({ min: 1, max: 800 });
  const rect = fc.record({ x: coord, y: coord, w: size, h: size });

  it("bounds contain every point and are as tight as they can be", () => {
    fc.assert(
      fc.property(fc.array(point, { minLength: 1, maxLength: 30 }), (points) => {
        const b = bounds(points);
        for (const p of points) {
          expect(p.x).toBeGreaterThanOrEqual(b.x);
          expect(p.x).toBeLessThanOrEqual(b.x + b.w);
          expect(p.y).toBeGreaterThanOrEqual(b.y);
          expect(p.y).toBeLessThanOrEqual(b.y + b.h);
        }
        expect(points.some((p) => p.x === b.x) && points.some((p) => p.x === b.x + b.w) && points.some((p) => p.y === b.y) && points.some((p) => p.y === b.y + b.h)).toBe(true);
        const c = centroid(points);
        expect([c.x, c.y]).toEqual([b.x + b.w / 2, b.y + b.h / 2]);
        expect(pathLength(points)).toBeGreaterThanOrEqual(Math.hypot(points[0]!.x - points[points.length - 1]!.x, points[0]!.y - points[points.length - 1]!.y) - 1e-6);
        expect(pathLength([...points].reverse())).toBeCloseTo(pathLength(points), 6);
      }),
      { numRuns: 2000 },
    );
    expect(pathLength([])).toBe(0);
    expect(pathLength([{ x: 1, y: 1 }])).toBe(0);
  });

  it("a dragged box is the same whichever corners it was dragged between", () => {
    fc.assert(
      fc.property(point, point, (a, b) => {
        const box = rectPath(a, b);
        expect(box).toHaveLength(4);
        expect(rectPath(b, a)).toEqual(box);
        expect(rectPath({ x: a.x, y: b.y }, { x: b.x, y: a.y })).toEqual(box);
        expect(bounds(box)).toEqual({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) });
        expect(pathLength([...box, box[0]!])).toBe(2 * (Math.abs(a.x - b.x) + Math.abs(a.y - b.y)));
      }),
      { numRuns: 2000 },
    );
  });

  it("knows inside from outside for a box, and coverage follows the overlap", () => {
    fc.assert(
      fc.property(rect, point, rect, (box, p, r) => {
        const poly = rectPath({ x: box.x, y: box.y }, { x: box.x + box.w, y: box.y + box.h });
        const strictlyIn = p.x > box.x && p.x < box.x + box.w && p.y > box.y && p.y < box.y + box.h;
        const strictlyOut = p.x < box.x || p.x > box.x + box.w || p.y < box.y || p.y > box.y + box.h;
        if (strictlyIn) expect(pointInPolygon(p, poly)).toBe(true);
        if (strictlyOut) expect(pointInPolygon(p, poly)).toBe(false);
        // The direction the path was drawn in does not matter.
        expect(pointInPolygon(p, [...poly].reverse())).toBe(pointInPolygon(p, poly));

        const c = coverage(r, poly);
        expect(c).toBeGreaterThanOrEqual(0);
        expect(c).toBeLessThanOrEqual(1);
        expect(Number.isInteger(c * 16)).toBe(true);
        const within = r.x >= box.x && r.y >= box.y && r.x + r.w <= box.x + box.w && r.y + r.h <= box.y + box.h;
        const apart = r.x >= box.x + box.w || r.x + r.w <= box.x || r.y >= box.y + box.h || r.y + r.h <= box.y;
        if (within) expect(c).toBe(1);
        if (apart) expect(c).toBe(0);
        expect(coverage(r, [])).toBe(0);
      }),
      { numRuns: 3000 },
    );
  });

  it("selects what is mostly inside the box, and a parent instead of its children", () => {
    const tree = fc.array(fc.tuple(rect, fc.nat(10)), { maxLength: 12 }).map((items) => items.map(([r, parentSeed], i): Candidate<number> => ({ item: i, rect: r, parent: i === 0 ? -1 : (parentSeed % (i + 1)) - 1 })));
    fc.assert(
      fc.property(tree, rect, (candidates, box) => {
        const poly = rectPath({ x: box.x, y: box.y }, { x: box.x + box.w, y: box.y + box.h });
        const picked = circled(candidates, poly);
        expect(new Set(picked).size).toBe(picked.length);
        expect([...picked].sort((a, b) => a - b)).toEqual(picked);
        const inside = (i: number): boolean => coverage(candidates[i]!.rect, poly) >= INSIDE;
        for (const i of picked) {
          expect(inside(i)).toBe(true);
          for (let p = candidates[i]!.parent; p >= 0; p = candidates[p]!.parent) expect(inside(p)).toBe(false);
        }
        // Everything inside is either picked or covered by a picked ancestor.
        candidates.forEach((_, i) => {
          if (!inside(i) || picked.includes(i)) return;
          let covered = false;
          for (let p = candidates[i]!.parent; p >= 0; p = candidates[p]!.parent) covered ||= inside(p);
          expect(covered).toBe(true);
        });
      }),
      { numRuns: 2000 },
    );
    expect(circled([{ item: "flat", rect: { x: 0, y: 0, w: 0, h: 10 }, parent: -1 }], rectPath({ x: -5, y: -5 }, { x: 50, y: 50 }))).toEqual([]);
    expect(CLICK_SLOP).toBeGreaterThan(0);
  });

  it("keeps the prompt popup on screen whenever it fits there", () => {
    fc.assert(
      fc.property(rect, fc.record({ w: fc.integer({ min: 50, max: 500 }), h: fc.integer({ min: 30, max: 400 }) }), fc.record({ w: fc.integer({ min: 200, max: 3000 }), h: fc.integer({ min: 200, max: 2000 }) }), (sel, popup, viewport) => {
        const at = placePopup(sel, popup, viewport);
        expect(Number.isFinite(at.x) && Number.isFinite(at.y)).toBe(true);
        expect(at.x).toBeGreaterThanOrEqual(8);
        expect(at.y).toBeGreaterThanOrEqual(8);
        if (viewport.w >= popup.w + 16) expect(at.x + popup.w).toBeLessThanOrEqual(viewport.w - 8);
        if (viewport.h >= popup.h + 16) expect(at.y + popup.h).toBeLessThanOrEqual(viewport.h - 8);
        // Beside the selection when there is room on the right.
        if (sel.x >= 0 && sel.y >= 8 && sel.x + sel.w + 10 + popup.w <= viewport.w - 8 && sel.y + popup.h <= viewport.h - 8) expect(at).toEqual({ x: sel.x + sel.w + 10, y: sel.y });
      }),
      { numRuns: 3000 },
    );
  });
});

describe("the JSX stamp", () => {
  const parses = (code: string, file: string): boolean => {
    try {
      parse(code, { sourceType: "module", plugins: /\.[cm]?tsx?$/.test(file) ? ["typescript", "jsx"] : ["jsx"] });
      return true;
    } catch {
      return false;
    }
  };
  const ATTR = new RegExp(` (${SRC_ATTR}|${USE_ATTR})="([^"]*)"`, "g");

  /** Random component source built from the kinds of JSX real projects contain. */
  const jsx: fc.Arbitrary<string> = fc.letrec((tie) => ({
    node: fc.oneof(
      { depthSize: "small", withCrossShrink: true },
      fc.constantFrom("text", "{value}", "{items.map((i) => <li key={i}>{i}</li>)}", "<br />", '<img src="/a.png" alt="" />', "<Icon />", "<motion.div layout />", "<Ctx.Provider value={1} />", "<></>", "{cond ? <b>yes</b> : null}", "<svg:rect />", '<input value="a > b" />', "{/* <notjsx> */}", "<Select<Option> items={x} />", "{`<p>${1}</p>`}", '<p title="<b>">x</p>'),
      fc.tuple(fc.constantFrom("div", "main", "section", "p", "h1", "ul", "Card", "Button", "ui.Box", "Fragment", "Suspense", "html", "head", "body", "title"), fc.constantFrom("", ' className="p-4"', " {...props}", ' data-x="1"', "\n      onClick={() => go()}", ' data-src="kept"'), fc.array(tie("node"), { maxLength: 3 }), fc.constantFrom("", "\n", "\n    ")).map(
        ([tag, attrs, kids, ws]) => `<${tag}${attrs}>${ws}${kids.join(ws)}${ws}</${tag}>`,
      ),
    ),
  })).node as fc.Arbitrary<string>;
  const moduleArb = fc.tuple(fc.constantFrom("", '"use client";\n', "import { x } from 'y';\n", "// a < b comment\n", "const lt = 1 < 2;\n", "type A<T> = T[];\n"), jsx, fc.constantFrom("a.tsx", "app/page.tsx", "src/c/Button.tsx")).map(([head, body, file]) => ({ file, code: `${head}export default function C(props: any) {\n  return (\n    ${body}\n  );\n}\n` }));

  it("leaves valid source valid, changes nothing but the attributes it adds, and points each at its own tag", () => {
    fc.assert(
      fc.property(moduleArb, fc.boolean(), ({ file, code }, components) => {
        fc.pre(parses(code, file));
        const out = stamp(code, { file, components });
        if (!out) return;
        expect(parses(out.code, file)).toBe(true);
        expect(out.code.split("\n").length).toBe(code.split("\n").length);
        expect(out.count).toBeGreaterThan(0);
        // Take the stamps out again and the source is as it was.
        const added: { attr: string; file: string; line: number; col: number; at: number }[] = [];
        let removed = "";
        let last = 0;
        for (const m of out.code.matchAll(ATTR)) {
          if (m[2] === "kept") continue;
          const s = parseStamp(m[2]!)!;
          removed += out.code.slice(last, m.index);
          added.push({ attr: m[1]!, ...s, at: removed.length });
          last = m.index + m[0].length;
        }
        removed += out.code.slice(last);
        expect(removed).toBe(code);
        expect(added).toHaveLength(out.count);
        const lines = code.split("\n");
        for (const a of added) {
          expect(a.file).toBe(file);
          // line:col is where the tag opens in the original source.
          const tag = lines[a.line - 1]!.slice(a.col - 1);
          expect(tag[0]).toBe("<");
          const name = /^<([\w.]+)/.exec(tag)![1]!;
          expect(a.attr).toBe(/^[a-z]/.test(name) && !name.includes(".") ? SRC_ATTR : USE_ATTR);
          if (!components) expect(a.attr).toBe(SRC_ATTR);
          expect(["html", "head", "title", "Fragment", "Suspense"]).not.toContain(name);
          expect(name.endsWith(".Provider")).toBe(false);
        }
        // Stamping what is already stamped adds nothing.
        expect(stamp(out.code, { file, components })).toBeNull();
        // The same input gives the same output, with or without a source map.
        expect(stamp(code, { file, components, sourceMap: false })).toEqual({ code: out.code, map: null, count: out.count });
        expect(out.map).not.toBeNull();
      }),
      { numRuns: 1500 },
    );
  });

  it("never throws on text that is not valid source", () => {
    fc.assert(
      fc.property(fc.oneof(anyString(200), moduleArb.chain(({ code }) => fc.tuple(fc.nat(code.length), fc.nat(code.length)).map(([a, b]) => code.slice(0, Math.min(a, b)) + code.slice(Math.max(a, b))))), fc.constantFrom("a.tsx", "a.jsx", "a.ts", "a.js", "weird"), (code, file) => {
        const out = stamp(code, { file });
        if (out) {
          expect(out.count).toBeGreaterThan(0);
          expect(out.code.length).toBeGreaterThan(code.length);
          expect(out.code.split("\n").length).toBe(code.split("\n").length);
        }
      }),
      { numRuns: 3000 },
    );
  });

  it("round-trips stamps through parseStamp, colons in the path and all", () => {
    fc.assert(
      fc.property(fc.oneof(fc.constantFrom("app/page.tsx", "C:\\proj\\app\\page.tsx", "a:b:c.tsx", "", "with space/x.tsx"), fc.string({ maxLength: 30 })), fc.nat(100000), fc.nat(1000), (file, line, col) => {
        expect(parseStamp(`${file}:${line}:${col}`)).toEqual({ file, line, col });
      }),
      { numRuns: 2000 },
    );
    for (const bad of ["", "a.tsx", "a.tsx:1", "a.tsx:x:1", "a.tsx:1:", "a.tsx:1:2:", ":1:x", "a.tsx:-1:2"]) {
      const got = parseStamp(bad);
      if (bad === "a.tsx:-1:2") expect(got).toBeNull();
      else if (got) expect(`${got.file}:${got.line}:${got.col}`).toBe(bad);
    }
    fc.assert(
      fc.property(anyString(60), (text) => {
        const got = parseStamp(text);
        expect(got === null || text.endsWith(`:${got.line}:${got.col}`) || /:0*\d+:0*\d+$/.test(text)).toBe(true);
      }),
      { numRuns: 2000 },
    );
  });
});
