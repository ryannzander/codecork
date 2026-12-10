/**
 * The motion vocabulary is written down twice, once for CSS (motion.css) and once for the
 * animations worked out in code (motion.ts). They must say the same thing, and stay inside the
 * rules: short, and with every curve ending exactly where the thing rests.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { defaultSettings, sanitize } from "../../src/host/settings";

const root = path.join(__dirname, "../..");
const css = fs.readFileSync(path.join(root, "src/shell/style/motion.css"), "utf8");
const ts = fs.readFileSync(path.join(root, "src/shell/motion.ts"), "utf8");

const norm = (s: string): string => s.replace(/\s+/g, "").replace(/0\./g, ".");
const cssVar = (name: string): string => {
  const m = new RegExp(`--${name}:\\s*([^;]+);`).exec(css);
  if (!m) throw new Error(`motion.css does not define --${name}`);
  return m[1]!.trim();
};
const durations = (): Record<string, number> => {
  const m = /export const DUR = \{([^}]+)\}/.exec(ts);
  if (!m) throw new Error("motion.ts does not define DUR");
  return Object.fromEntries(m[1]!.split(",").map((pair) => pair.split(":").map((s) => s.trim())).map(([k, v]) => [k!, Number(v)]));
};
const easings = (): Record<string, string> => {
  const block = /export const EASE = \{([\s\S]+?)\n\} as const;/.exec(ts);
  if (!block) throw new Error("motion.ts does not define EASE");
  const out: Record<string, string> = {};
  for (const m of block[1]!.matchAll(/^\s*(\w+):\s*\n?\s*"([^"]+)",/gm)) out[m[1]!] = m[2]!;
  return out;
};

describe("motion tokens", () => {
  it("every duration is the same in CSS and in code", () => {
    const dur = durations();
    expect(Object.keys(dur).sort()).toEqual(["emph", "exit", "instant", "move", "snap", "spring", "std"]);
    for (const [name, ms] of Object.entries(dur)) expect(cssVar(`dur-${name}`), name).toBe(`${ms}ms`);
  });

  it("every curve is the same in CSS and in code", () => {
    const ease = easings();
    expect(Object.keys(ease).sort()).toEqual(["exit", "move", "out", "spring"]);
    expect(norm(cssVar("ease-out"))).toBe(norm(ease.out!));
    expect(norm(cssVar("ease-move"))).toBe(norm(ease.move!));
    expect(norm(cssVar("ease-exit"))).toBe(norm(ease.exit!));
    expect(norm(cssVar("spring"))).toBe(norm(ease.spring!));
  });

  it("nothing is slow, and leaving is quicker than arriving", () => {
    const dur = durations();
    for (const [name, ms] of Object.entries(dur)) {
      expect(ms, name).toBeGreaterThanOrEqual(60);
      expect(ms, name).toBeLessThanOrEqual(400);
    }
    expect(dur.exit!).toBeLessThan(dur.snap!);
    expect(dur.snap!).toBeLessThan(dur.std!);
    expect(dur.std!).toBeLessThan(dur.move!);
    expect(dur.move!).toBeLessThan(dur.emph!);
  });

  it("the spring starts at rest, overshoots only a little, and ends exactly in place", () => {
    const points = /linear\(([^)]+)\)/.exec(easings().spring!)![1]!.split(",").map(Number);
    expect(points[0]).toBe(0);
    expect(points[points.length - 1]).toBe(1);
    expect(Math.max(...points)).toBeGreaterThan(1);
    expect(Math.max(...points)).toBeLessThan(1.08);
    // It goes past once and comes back: it does not ring.
    const settled = points.slice(points.indexOf(Math.max(...points)));
    expect(Math.min(...settled)).toBeGreaterThan(0.99);
  });

  it("only loops that run for as long as they show may be longer than 400 ms", () => {
    // Every time written out in the stylesheet, outside the token block and the reduced-motion block.
    const body = css.slice(css.indexOf("/* ---- answering the pointer"), css.indexOf("/* ---- reduced motion"));
    expect(body.length).toBeGreaterThan(1000);
    const long: string[] = [];
    for (const line of body.split("\n")) {
      // The one exception: the ring around a question that is waiting for an answer breathes out twice, slowly, and stops.
      if (/infinite/.test(line) || /animation: ask-call /.test(line)) continue;
      for (const m of line.matchAll(/(?<![\w-])(\d*\.?\d+)(ms|s)\b/g)) {
        const ms = Number(m[1]) * (m[2] === "s" ? 1000 : 1);
        if (ms > 400) long.push(line.trim().slice(0, 120));
      }
    }
    expect(long).toEqual([]);
  });

  it("reduced motion is switched in one place, by an attribute the setting controls", () => {
    expect(css).toMatch(/:root\[data-motion="reduce"\]/);
    expect(css).not.toMatch(/@media \(prefers-reduced-motion/);
    expect(ts).toMatch(/dataset\.motion/);
  });
});

describe("the reduce-motion setting", () => {
  it("follows the system unless told otherwise, and takes nothing but its three values", () => {
    expect(defaultSettings().reduceMotion).toBe("system");
    expect(sanitize({ reduceMotion: "on" }).reduceMotion).toBe("on");
    expect(sanitize({ reduceMotion: "off" }).reduceMotion).toBe("off");
    for (const bad of ["yes", 1, true, null, {}, []]) expect(sanitize({ reduceMotion: bad }).reduceMotion, String(bad)).toBe("system");
  });
});
