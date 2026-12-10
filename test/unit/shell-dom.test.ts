/** The small helpers the whole window leans on: fuzzy search, "5m ago", "1.2k", and the debounce behind every save. */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { fc } from "../fixtures/prop";

type Dom = typeof import("../../src/shell/dom");
let dom: Dom;

beforeAll(async () => {
  // `debounce` asks the window for its timers; Node's own do the same job.
  vi.stubGlobal("window", globalThis);
  dom = await import("../../src/shell/dom");
});
afterEach(() => vi.useRealTimers());

/** Whether the letters of `query` appear in `text` in order, the way the search reads them. */
function subsequence(query: string, text: string): boolean {
  const t = text.toLowerCase();
  let from = 0;
  for (const c of query.toLowerCase()) {
    if (c === " ") continue;
    const at = t.indexOf(c, from);
    if (at < 0) return false;
    from = at + 1;
  }
  return true;
}

describe("fuzzy", () => {
  it("matches letters in order and nothing else", () => {
    expect(dom.fuzzy("pg", "app/page.tsx")).toBeGreaterThanOrEqual(0);
    expect(dom.fuzzy("gp", "page")).toBe(-1);
    expect(dom.fuzzy("xyz", "app/page.tsx")).toBe(-1);
    expect(dom.fuzzy("", "anything")).toBe(0);
    expect(dom.fuzzy("a", "")).toBe(-1);
    expect(dom.fuzzy("PAGE", "app/page.tsx")).toBeGreaterThan(0);
    expect(dom.fuzzy("new chat", "New chat beside this one")).toBeGreaterThan(0);
  });

  it("ranks the file name above the same letters spread over folders", () => {
    const hits = ["components/pagination/list.tsx", "app/page.tsx", "pages/api/get.ts"].map((f) => ({ f, s: dom.fuzzy("page", f) })).sort((a, b) => b.s - a.s);
    expect(hits[0]!.f).toBe("app/page.tsx");
    expect(dom.fuzzy("card", "components/card.tsx")).toBeGreaterThan(dom.fuzzy("card", "components/account/reorder.tsx"));
    // Initials of the words in a name count for more than letters inside one word.
    expect(dom.fuzzy("btn", "src/a-big-thing-normal.tsx")).toBeGreaterThan(dom.fuzzy("btn", "src/obtain.tsx"));
  });

  it("ranks a match at the start of a word above one in the middle", () => {
    expect(dom.fuzzy("s", "open settings")).toBeGreaterThan(dom.fuzzy("s", "close this"));
    expect(dom.fuzzy("sp", "split pane")).toBeGreaterThan(dom.fuzzy("sp", "wasp"));
  });

  it("never hides a real match, however weak, and never invents one", () => {
    const text = fc.oneof(fc.string({ maxLength: 60 }), fc.array(fc.constantFrom("src", "app", "components", "page", "index", "/", ".", "-", "_", "tsx", " ", "Button", "x"), { maxLength: 14 }).map((p) => p.join("")));
    fc.assert(
      fc.property(text, fc.string({ maxLength: 8 }), (t, q) => {
        const score = dom.fuzzy(q, t);
        if (q === "") expect(score).toBe(0);
        else if (subsequence(q, t)) expect(score).toBeGreaterThanOrEqual(0);
        else expect(score).toBe(-1);
        expect(Number.isFinite(score)).toBe(true);
      }),
      { numRuns: 3000 },
    );
  });

  it("finds any letters picked out of the text itself", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1, maxLength: 80 }), fc.array(fc.boolean(), { minLength: 80, maxLength: 80 }), (t, keep) => {
        const q = [...t].filter((_c, i) => keep[i]).join("");
        fc.pre(q.toLowerCase().length === q.length && t.toLowerCase().length === t.length);
        expect(dom.fuzzy(q, t)).toBeGreaterThanOrEqual(0);
      }),
      { numRuns: 1000 },
    );
  });

  it("stays quick on a long path list", () => {
    const files = Array.from({ length: 20_000 }, (_v, i) => `src/features/area${i % 37}/components/widget-${i}/index.tsx`);
    const t = performance.now();
    let hits = 0;
    for (const f of files) if (dom.fuzzy("widx", f) >= 0) hits++;
    expect(hits).toBe(files.length);
    expect(performance.now() - t).toBeLessThan(500);
  });
});

describe("ago", () => {
  const now = Date.UTC(2026, 11, 10, 12, 0, 0);
  const s = (seconds: number): string => dom.ago(now - seconds * 1000, now);

  it("reads like a clock, rounded down", () => {
    expect(s(0)).toBe("now");
    expect(s(44)).toBe("now");
    expect(s(45)).toBe("1m");
    expect(s(119)).toBe("1m");
    expect(s(120)).toBe("2m");
    expect(s(3599)).toBe("59m");
    expect(s(3600)).toBe("1h");
    expect(s(7199)).toBe("1h");
    expect(s(86399)).toBe("23h");
    expect(s(86400)).toBe("1d");
    expect(s(86400 * 13 + 86399)).toBe("13d");
  });

  it("switches to a date after two weeks, and treats the future as now", () => {
    expect(s(86400 * 14)).toMatch(/\d/);
    expect(s(86400 * 14)).not.toMatch(/^\d+d$/);
    expect(s(-500)).toBe("now");
  });

  it("never shows a unit overflowing into the next (60m, 24h, 14d)", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 86400 * 14 - 1 }), (seconds) => {
        const out = s(seconds);
        const m = /^(\d+)([mhd])$/.exec(out);
        if (!m) expect(out).toBe("now");
        else expect(Number(m[1])).toBeLessThan(m[2] === "m" ? 60 : m[2] === "h" ? 24 : 14);
        if (m) expect(Number(m[1])).toBeGreaterThan(0);
      }),
      { numRuns: 2000 },
    );
  });

  it("never goes backwards as time passes", () => {
    const rank = (out: string): number => {
      const m = /^(\d+)([mhd])$/.exec(out);
      return !m ? 0 : Number(m[1]) * (m[2] === "m" ? 60 : m[2] === "h" ? 3600 : 86400);
    };
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 86400 * 14 - 2 }), fc.integer({ min: 1, max: 5000 }), (a, more) => {
        const b = Math.min(86400 * 14 - 1, a + more);
        expect(rank(s(b))).toBeGreaterThanOrEqual(rank(s(a)));
      }),
      { numRuns: 2000 },
    );
  });
});

describe("elapsed", () => {
  it("counts seconds, then minutes and seconds", () => {
    expect(dom.elapsed(0)).toBe("1s");
    expect(dom.elapsed(400)).toBe("1s");
    expect(dom.elapsed(3200)).toBe("3s");
    expect(dom.elapsed(59_400)).toBe("59s");
    expect(dom.elapsed(59_600)).toBe("1m 00s");
    expect(dom.elapsed(125_000)).toBe("2m 05s");
    expect(dom.elapsed(3_600_000)).toBe("60m 00s");
    expect(dom.elapsed(-5000)).toBe("1s");
  });

  it("always shows seconds below sixty", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 36_000_000 }), (ms) => {
        const m = /^(?:(\d+)m )?(\d+)s$/.exec(dom.elapsed(ms));
        expect(m).not.toBeNull();
        expect(Number(m![2])).toBeLessThan(60);
        if (m![1] !== undefined) expect(m![2]).toHaveLength(2);
      }),
      { numRuns: 1000 },
    );
  });
});

describe("compact", () => {
  it("shortens thousands and millions", () => {
    expect(dom.compact(0)).toBe("0");
    expect(dom.compact(999)).toBe("999");
    expect(dom.compact(1000)).toBe("1k");
    expect(dom.compact(1234)).toBe("1.2k");
    expect(dom.compact(9999)).toBe("10k");
    expect(dom.compact(12_345)).toBe("12k");
    expect(dom.compact(200_000)).toBe("200k");
    expect(dom.compact(999_499)).toBe("999k");
    expect(dom.compact(999_500)).toBe("1M");
    expect(dom.compact(1_000_000)).toBe("1M");
    expect(dom.compact(1_200_000)).toBe("1.2M");
    expect(dom.compact(12_000_000)).toBe("12M");
  });

  it("never shows four digits before a unit, and stays close to the number", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 900_000_000 }), (n) => {
        const out = dom.compact(n);
        const m = /^(\d+(?:\.\d)?)([kM]?)$/.exec(out);
        expect(m, out).not.toBeNull();
        const value = Number(m![1]) * (m![2] === "k" ? 1000 : m![2] === "M" ? 1_000_000 : 1);
        if (n >= 1000) expect(Number(m![1])).toBeLessThan(1000);
        expect(Math.abs(value - n)).toBeLessThanOrEqual(Math.max(0.5, n * 0.06));
      }),
      { numRuns: 3000 },
    );
  });
});

describe("paths", () => {
  it("splits a path into folder and name", () => {
    expect(dom.baseName("app/page.tsx")).toBe("page.tsx");
    expect(dom.baseName("page.tsx")).toBe("page.tsx");
    expect(dom.baseName("C:\\work\\a.ts")).toBe("a.ts");
    expect(dom.baseName("a/b/")).toBe("");
    expect(dom.dirName("app/sub/page.tsx")).toBe("app/sub");
    expect(dom.dirName("page.tsx")).toBe("");
  });

  it("clamps and escapes", () => {
    expect(dom.clamp(5, 0, 3)).toBe(3);
    expect(dom.clamp(-5, 0, 3)).toBe(0);
    expect(dom.clamp(2, 0, 3)).toBe(2);
    expect(dom.esc(`<b a="1">&</b>`)).toBe("&lt;b a=&quot;1&quot;&gt;&amp;&lt;/b&gt;");
  });
});

describe("debounce", () => {
  it("runs once, after the calls stop, with the latest arguments", () => {
    vi.useFakeTimers();
    const calls: number[] = [];
    const save = dom.debounce((n: number) => void calls.push(n), 100);
    save(1);
    vi.advanceTimersByTime(60);
    save(2);
    vi.advanceTimersByTime(60);
    save(3);
    expect(calls).toEqual([]);
    vi.advanceTimersByTime(99);
    expect(calls).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(calls).toEqual([3]);
    vi.advanceTimersByTime(1000);
    expect(calls).toEqual([3]);
  });

  it("flushes what is waiting, once", () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const save = dom.debounce((s: string) => void calls.push(s), 100);
    save.flush();
    expect(calls).toEqual([]);
    save("a");
    save.flush();
    expect(calls).toEqual(["a"]);
    save.flush();
    vi.advanceTimersByTime(500);
    expect(calls).toEqual(["a"]);
  });

  it("cancels what is waiting", () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const save = dom.debounce((s: string) => void calls.push(s), 100);
    save("a");
    save.cancel();
    save.flush();
    vi.advanceTimersByTime(500);
    expect(calls).toEqual([]);
    save("b");
    vi.advanceTimersByTime(100);
    expect(calls).toEqual(["b"]);
  });

  it("can be called again from inside its own callback", () => {
    vi.useFakeTimers();
    const calls: number[] = [];
    const save = dom.debounce((n: number) => {
      calls.push(n);
      if (n < 3) save(n + 1);
    }, 10);
    save(1);
    vi.advanceTimersByTime(100);
    expect(calls).toEqual([1, 2, 3]);
  });

  it("runs exactly once per burst, whatever the timing (500 schedules)", () => {
    fc.assert(
      fc.property(fc.array(fc.record({ wait: fc.integer({ min: 0, max: 250 }), act: fc.constantFrom("call", "call", "call", "flush", "cancel") }), { minLength: 1, maxLength: 30 }), (steps) => {
        vi.useFakeTimers();
        const calls: number[] = [];
        const save = dom.debounce((n: number) => void calls.push(n), 100);
        let pending: number | null = null;
        let since = 0;
        const expected: number[] = [];
        steps.forEach((s, i) => {
          vi.advanceTimersByTime(s.wait);
          since += s.wait;
          if (pending !== null && since >= 100) {
            expected.push(pending);
            pending = null;
          }
          if (s.act === "call") {
            save(i);
            pending = i;
            since = 0;
          } else if (s.act === "flush") {
            save.flush();
            if (pending !== null) expected.push(pending);
            pending = null;
          } else {
            save.cancel();
            pending = null;
          }
        });
        vi.advanceTimersByTime(1000);
        if (pending !== null) expected.push(pending);
        expect(calls).toEqual(expected);
        vi.useRealTimers();
      }),
      { numRuns: 500 },
    );
  });
});

describe("emitter", () => {
  it("calls listeners in order and lets them leave", () => {
    const e = new dom.Emitter<number>();
    const seen: string[] = [];
    const offA = e.on((n) => void seen.push(`a${n}`));
    e.on((n) => void seen.push(`b${n}`));
    e.emit(1);
    offA();
    e.emit(2);
    expect(seen).toEqual(["a1", "b1", "b2"]);
  });

  it("finishes the round when a listener leaves or joins during it", () => {
    const e = new dom.Emitter<number>();
    const seen: string[] = [];
    const offB = e.on(() => {
      seen.push("first");
      offB();
      e.on(() => void seen.push("late"));
    });
    e.on(() => void seen.push("second"));
    e.emit(1);
    expect(seen).toEqual(["first", "second"]);
    e.emit(2);
    expect(seen).toEqual(["first", "second", "second", "late"]);
  });
});
