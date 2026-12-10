/**
 * Schedules: reading cron expressions, the friendly forms, plain-words descriptions, and above all
 * "when is the next run". The next run is checked against a reference that walks the clock one minute
 * at a time and asks the system's own calendar what each minute looks like in the zone, so it shares
 * no arithmetic with the code under test.
 */
import { describe, expect, it } from "vitest";
import {
  checkCron,
  cleanSchedule,
  describeCron,
  describeSchedule,
  describeWhen,
  EVERY_HOURS,
  EVERY_MINUTES,
  localText,
  momentOf,
  nextCron,
  nextRun,
  offsetAt,
  ordinal,
  parseCron,
  toCron,
  validZone,
  wallAt,
  type Schedule,
} from "../../src/core/cron";
import { fc } from "../fixtures/prop";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const utc = (text: string): number => Date.parse(`${text}:00Z`);
const iso = (t: number | null): string => (t === null ? "never" : new Date(t).toISOString().slice(0, 16));

// ---- the reference ----------------------------------------------------------------------

interface Clock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
}

const formats = new Map<string, Intl.DateTimeFormat>();
/** What the zone's clocks show at a moment, straight from the system. */
function clock(t: number, zone: string): Clock {
  let f = formats.get(zone);
  if (!f) formats.set(zone, (f = new Intl.DateTimeFormat("en-GB", { timeZone: zone, hourCycle: "h23", weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })));
  const p: Record<string, string> = {};
  for (const part of f.formatToParts(t)) p[part.type] = part.value;
  return { year: Number(p.year), month: Number(p.month), day: Number(p.day), hour: Number(p.hour), minute: Number(p.minute), weekday: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday!) };
}

const naiveOf = (c: Clock): number => Date.UTC(c.year, c.month - 1, c.day, c.hour, c.minute);
function clockOfNaive(naive: number): Clock {
  const d = new Date(naive);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: d.getUTCHours(), minute: d.getUTCMinutes(), weekday: d.getUTCDay() };
}

/** A schedule as sets of allowed values, made by the generator itself and never read back from the parser. */
interface Spec {
  expr: string;
  minutes: Set<number>;
  hours: Set<number>;
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  domStar: boolean;
  dowStar: boolean;
}

function matches(s: Spec, c: Clock): boolean {
  if (!s.minutes.has(c.minute) || !s.hours.has(c.hour) || !s.months.has(c.month)) return false;
  const dom = s.days.has(c.day);
  const dow = s.weekdays.has(c.weekday);
  return s.domStar || s.dowStar ? dom && dow : dom || dow;
}

/**
 * The next run by brute force: every minute after `after`, for `horizon` minutes.
 * - Every-hour schedules run whenever the clock shows a matching time.
 * - The rest run the first time the clock shows a matching time (not when it shows it again after going
 *   back), and at the moment the clocks jump forward over one.
 */
function reference(s: Spec, after: number, zone: string, horizon: number): number | null {
  const everyHour = s.hours.size === 24;
  const start = Math.floor(after / MINUTE) * MINUTE + MINUTE;
  let prev = clock(start - MINUTE, zone);
  for (let t = start; t < start + horizon * MINUTE; t += MINUTE) {
    const now = clock(t, zone);
    if (everyHour) {
      if (matches(s, now)) return t;
    } else {
      if (matches(s, now)) {
        let shownBefore = false;
        for (let back = 1; back <= 240 && !shownBefore; back++) shownBefore = naiveOf(clock(t - back * MINUTE, zone)) === naiveOf(now);
        if (!shownBefore) return t;
      }
      for (let skipped = naiveOf(prev) + MINUTE; skipped < naiveOf(now); skipped += MINUTE) if (matches(s, clockOfNaive(skipped))) return t;
    }
    prev = now;
  }
  return null;
}

// ---- generators -------------------------------------------------------------------------

function fieldArb(min: number, max: number, wrap = false): fc.Arbitrary<{ text: string; values: Set<number>; star: boolean }> {
  const range = (from: number, to: number, step: number): number[] => {
    const out: number[] = [];
    for (let v = from; v <= to; v += step) out.push(wrap ? v % 7 : v);
    return out;
  };
  const top = wrap ? 6 : max;
  const star = fc.constant({ text: "*", values: new Set(range(min, top, 1)), star: true });
  const starStep = fc.integer({ min: 1, max: Math.max(2, Math.floor((max - min) / 2)) }).map((step) => ({ text: `*/${step}`, values: new Set(range(min, top, step)), star: true }));
  const item = fc.oneof(
    fc.integer({ min, max }).map((v) => ({ text: String(v), values: range(v, v, 1) })),
    fc.tuple(fc.integer({ min, max }), fc.integer({ min, max })).map(([a, b]) => ({ text: `${Math.min(a, b)}-${Math.max(a, b)}`, values: range(Math.min(a, b), Math.max(a, b), 1) })),
    fc.tuple(fc.integer({ min, max }), fc.integer({ min, max }), fc.integer({ min: 1, max: 12 })).map(([a, b, step]) => ({ text: `${Math.min(a, b)}-${Math.max(a, b)}/${step}`, values: range(Math.min(a, b), Math.max(a, b), step) })),
    fc.tuple(fc.integer({ min, max }), fc.integer({ min: 1, max: 12 })).map(([a, step]) => ({ text: `${a}/${step}`, values: range(a, max, step) })),
  );
  const list = fc.array(item, { minLength: 1, maxLength: 3 }).map((items) => ({ text: items.map((i) => i.text).join(","), values: new Set(items.flatMap((i) => i.values)), star: false }));
  return fc.oneof({ weight: 3, arbitrary: star }, { weight: 2, arbitrary: starStep }, { weight: 4, arbitrary: list });
}

/** Any expression the parser should accept. `busy` leans towards ones that run often, so a short walk of the clock finds a run. */
function specArb(busy: boolean, everyHour = false): fc.Arbitrary<Spec> {
  const anyHour = fc.constant({ text: "*", values: new Set(Array.from({ length: 24 }, (_v, i) => i)), star: true });
  const anyDay = fc.constant({ text: "*", values: new Set(Array.from({ length: 31 }, (_v, i) => i + 1)), star: true });
  const anyMonth = fc.constant({ text: "*", values: new Set(Array.from({ length: 12 }, (_v, i) => i + 1)), star: true });
  return fc
    .tuple(fieldArb(0, 59), everyHour ? anyHour : fieldArb(0, 23), busy ? fc.oneof({ weight: 4, arbitrary: anyDay }, { weight: 1, arbitrary: fieldArb(1, 31) }) : fieldArb(1, 31), busy ? anyMonth : fieldArb(1, 12), fieldArb(0, 7, true))
    .map(([mi, h, d, mo, w]) => ({ expr: [mi, h, d, mo, w].map((f) => f.text).join(" "), minutes: mi.values, hours: h.values, days: d.values, months: mo.values, weekdays: w.values, domStar: d.star, dowStar: w.star }));
}

/** Every moment in 2026 at which the zone's offset changes. */
function changes(zone: string): number[] {
  const out: number[] = [];
  const offset = (t: number): number => naiveOf(clock(t, zone)) - t;
  for (let t = utc("2026-01-01T00:00"); t < utc("2027-01-01T00:00"); t += HOUR) {
    if (offset(t) === offset(t + HOUR)) continue;
    let at = t;
    while (offset(at) === offset(t)) at += MINUTE;
    out.push(at);
  }
  return out;
}

const ZONES = ["America/New_York", "Europe/Berlin", "Australia/Lord_Howe", "America/Havana", "Asia/Kolkata"];

// ---- reading an expression --------------------------------------------------------------

describe("reading a cron expression", () => {
  it("reads lists, ranges, steps and names", () => {
    expect(parseCron("*/15 9-17 1,15 jan-mar mon-fri")).toMatchObject({ minutes: [0, 15, 30, 45], hours: [9, 10, 11, 12, 13, 14, 15, 16, 17], days: [1, 15], months: [1, 2, 3], weekdays: [1, 2, 3, 4, 5], domStar: false, dowStar: false });
    expect(parseCron("5/20 0-23/6 * DEC Sunday").minutes).toEqual([5, 25, 45]);
    expect(parseCron("5/20 0-23/6 * DEC Sunday")).toMatchObject({ hours: [0, 6, 12, 18], months: [12], weekdays: [0], domStar: true });
    // 7 is Sunday as well, alone or at the end of a range.
    expect(parseCron("0 0 * * 7").weekdays).toEqual([0]);
    expect(parseCron("0 0 * * 5-7").weekdays).toEqual([0, 5, 6]);
    expect(parseCron("0 0 * * 0-7").weekdays).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(parseCron("  0   9  *  *  *  ").expr).toBe("0 9 * * *");
    expect(parseCron("@daily").expr).toBe("0 0 * * *");
    expect(parseCron("@HOURLY").expr).toBe("0 * * * *");
  });

  it("says what is wrong in plain words", () => {
    const why = (text: string): string => {
      const r = checkCron(text);
      return r.ok ? "accepted" : r.error;
    };
    expect(why("")).toBe("A schedule is needed.");
    expect(why("0 9 * *")).toMatch(/5 parts.*This has 4/);
    expect(why("0 9 * * * *")).toMatch(/This has 6/);
    expect(why("60 9 * * *")).toBe("The minute must be 0 to 59, not 60.");
    expect(why("0 24 * * *")).toBe("The hour must be 0 to 23, not 24.");
    expect(why("0 0 0 * *")).toBe("The day of the month must be 1 to 31, not 0.");
    expect(why("0 0 * 13 *")).toMatch(/month must be 1 to 12/);
    expect(why("0 0 * * 8")).toMatch(/day of the week must be 0 to 7/);
    expect(why("0 0 * foo *")).toBe("“foo” is not a month.");
    expect(why("0 0 * mon *")).toBe("“mon” is not a month.");
    expect(why("*/0 * * * *")).toMatch(/step.*above 0/);
    expect(why("*/x * * * *")).toMatch(/step/);
    expect(why("10-5 * * * *")).toMatch(/runs backwards/);
    expect(why("0 0 * * fri-mon")).toMatch(/runs backwards/);
    expect(why("1,,2 * * * *")).toMatch(/empty entry/);
    expect(why("0 0 ? * *")).toMatch(/not supported/);
    expect(why("0 0 L * *")).toMatch(/not supported/);
    expect(why("0 0 31 2 *")).toMatch(/never comes/);
    expect(why("0 0 30,31 feb *")).toMatch(/never comes/);
    expect(why("@reboot")).toMatch(/not known/);
    expect(why("a".repeat(500))).toMatch(/too long/);
    // A 29 February does come.
    expect(why("0 0 29 2 *")).toBe("accepted");
    for (const junk of [null, undefined, 5, {}, []]) expect(checkCron(junk as unknown as string).ok).toBe(false);
  });

  it("accepts whatever the generator writes, and reads it as the generator meant it", () => {
    fc.assert(
      fc.property(specArb(false), (s) => {
        const r = checkCron(s.expr);
        if (!r.ok) {
          // The only thing wrong with a generated expression is naming a date that does not exist.
          expect(r.error).toMatch(/never comes/);
          return;
        }
        expect(new Set(r.cron.minutes)).toEqual(s.minutes);
        expect(new Set(r.cron.hours)).toEqual(s.hours);
        expect(new Set(r.cron.days)).toEqual(s.days);
        expect(new Set(r.cron.months)).toEqual(s.months);
        expect(new Set(r.cron.weekdays)).toEqual(s.weekdays);
        expect(r.cron.domStar).toBe(s.domStar);
        expect(r.cron.dowStar).toBe(s.dowStar);
      }),
      { numRuns: 500 },
    );
  });

  it("never throws anything but its own refusal, whatever is typed", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string({ maxLength: 40 }), fc.array(fc.constantFrom("*", "/", "-", ",", "0", "7", "59", "mon", "jan", " ", "@", "x", "1e3", "-1", "٣"), { maxLength: 14 }).map((a) => a.join(""))), (text) => {
        const r = checkCron(text);
        if (!r.ok) expect(r.error.length).toBeGreaterThan(5);
        else expect(nextCron(r.cron, utc("2026-06-01T00:00"), "UTC")).not.toBeNull();
      }),
      { numRuns: 1500 },
    );
  });
});

// ---- the next run -----------------------------------------------------------------------

describe("the next run", () => {
  it("is right for simple cases in UTC", () => {
    const next = (expr: string, after: string): string => iso(nextCron(parseCron(expr), utc(after), "UTC"));
    expect(next("0 9 * * *", "2026-12-10T08:59")).toBe("2026-12-10T09:00");
    // Strictly after: at 09:00 the next one is tomorrow's.
    expect(next("0 9 * * *", "2026-12-10T09:00")).toBe("2026-12-11T09:00");
    expect(next("0 9 * * 1-5", "2026-12-11T09:00")).toBe("2026-12-14T09:00");
    expect(next("*/15 * * * *", "2026-12-10T08:46")).toBe("2026-12-10T09:00");
    expect(next("0 0 1 * *", "2026-12-10T00:00")).toBe("2027-01-01T00:00");
    expect(next("0 0 29 2 *", "2026-12-10T00:00")).toBe("2028-02-29T00:00");
    expect(next("0 0 31 * *", "2026-01-31T00:00")).toBe("2026-03-31T00:00");
    expect(next("59 23 31 12 *", "2026-12-31T23:59")).toBe("2027-12-31T23:59");
    // Seconds inside the minute do not matter.
    expect(iso(nextCron(parseCron("0 9 * * *"), utc("2026-12-10T08:59") + 59_999, "UTC"))).toBe("2026-12-10T09:00");
  });

  it("follows the usual rule when both the day of the month and the day of the week are given", () => {
    const next = (expr: string, after: string): string => iso(nextCron(parseCron(expr), utc(after), "UTC"));
    // Either: the 13th, or any Friday. 11 December 2026 is a Friday.
    expect(next("0 0 13 * 5", "2026-12-10T00:00")).toBe("2026-12-11T00:00");
    expect(next("0 0 13 * 5", "2026-12-11T00:00")).toBe("2026-12-13T00:00");
    // A star (even with a step) on one side means both must hold: odd days that are Mondays.
    expect(next("0 0 */2 * 1", "2026-12-10T00:00")).toBe("2026-12-21T00:00");
    expect(next("0 0 1 * *", "2026-12-10T00:00")).toBe("2027-01-01T00:00");
  });

  it("agrees with a minute-by-minute walk in UTC", () => {
    fc.assert(
      fc.property(specArb(false), fc.integer({ min: utc("2024-01-01T00:00") / MINUTE, max: utc("2032-01-01T00:00") / MINUTE }), fc.integer({ min: 0, max: 59_999 }), (s, minute, ms) => {
        const r = checkCron(s.expr);
        fc.pre(r.ok);
        if (!r.ok) return;
        const after = minute * MINUTE + ms;
        const got = nextCron(r.cron, after, "UTC");
        const horizon = 45 * 24 * 60;
        // In UTC the calendar is plain arithmetic, so the walk can be long.
        let want: number | null = null;
        for (let t = Math.floor(after / MINUTE) * MINUTE + MINUTE, i = 0; i < horizon; i++, t += MINUTE) {
          if (matches(s, clockOfNaive(t))) {
            want = t;
            break;
          }
        }
        if (want !== null) expect(iso(got)).toBe(iso(want));
        else expect(got === null || got >= after + horizon * MINUTE).toBe(true);
      }),
      { numRuns: 600 },
    );
  });

  for (const zone of ZONES) {
    it(`agrees with a minute-by-minute walk in ${zone}, around the days the clocks change`, () => {
      const turning = changes(zone);
      const near = turning.length ? fc.tuple(fc.constantFrom(...turning), fc.integer({ min: -36 * 60, max: 6 * 60 })).map(([t, d]) => t + d * MINUTE) : fc.integer({ min: utc("2026-01-01T00:00") / MINUTE, max: utc("2027-01-01T00:00") / MINUTE }).map((m) => m * MINUTE);
      const anywhere = fc.integer({ min: utc("2026-01-01T00:00") / MINUTE, max: utc("2027-01-01T00:00") / MINUTE }).map((m) => m * MINUTE);
      // Right at the change: inside the hour that repeats or goes missing, and just before it.
      const close = turning.length ? fc.tuple(fc.constantFrom(...turning), fc.integer({ min: -150, max: 90 })).map(([t, d]) => t + d * MINUTE) : anywhere;
      fc.assert(
        fc.property(fc.oneof(specArb(true), specArb(true, true)), fc.oneof({ weight: 2, arbitrary: near }, { weight: 5, arbitrary: close }, { weight: 1, arbitrary: anywhere }), fc.integer({ min: 0, max: 59_999 }), (s, minute, ms) => {
          const r = checkCron(s.expr);
          fc.pre(r.ok);
          if (!r.ok) return;
          const after = minute + ms;
          const horizon = 2 * 24 * 60;
          const want = reference(s, after, zone, horizon);
          const got = nextCron(r.cron, after, zone);
          if (want !== null) expect(`${s.expr} after ${iso(after)}: ${iso(got)}`).toBe(`${s.expr} after ${iso(after)}: ${iso(want)}`);
          else expect(got === null || got >= Math.floor(after / MINUTE) * MINUTE + MINUTE + horizon * MINUTE).toBe(true);
        }),
        { numRuns: 160 },
      );
    });
  }

  it("always moves forward, and gives the same answer from anywhere before it", () => {
    fc.assert(
      fc.property(specArb(true), fc.constantFrom(...ZONES, "UTC"), fc.integer({ min: utc("2026-01-01T00:00") / MINUTE, max: utc("2027-01-01T00:00") / MINUTE }), fc.double({ min: 0, max: 1, noNaN: true }), (s, zone, minute, where) => {
        const r = checkCron(s.expr);
        fc.pre(r.ok);
        if (!r.ok) return;
        const after = minute * MINUTE;
        let t = after;
        for (let i = 0; i < 6; i++) {
          const next = nextCron(r.cron, t, zone);
          if (next === null) return;
          expect(next).toBeGreaterThan(t);
          expect(next % MINUTE).toBe(0);
          // From any moment in between, the next run is the same one.
          const between = t + Math.floor((next - 1 - t) * where);
          expect(iso(nextCron(r.cron, between, zone))).toBe(iso(next));
          t = next;
        }
      }),
      { numRuns: 300 },
    );
  });

  it("answers for this computer's own zone without being told which", () => {
    const next = nextCron(parseCron("0 9 * * *"), utc("2026-12-10T12:00"));
    expect(next).not.toBeNull();
    const d = new Date(next!);
    expect([d.getHours(), d.getMinutes()]).toEqual([9, 0]);
    expect(offsetAt(next!)).toBe(-d.getTimezoneOffset() * MINUTE);
  });

  it("finds a far-off run quickly, and gives up on nonsense", () => {
    const started = performance.now();
    for (let i = 0; i < 200; i++) nextCron(parseCron("0 0 29 2 1"), utc("2026-03-01T00:00") + i * DAY, "America/New_York");
    expect(performance.now() - started).toBeLessThan(1500);
    for (const bad of [NaN, Infinity, -Infinity]) expect(nextCron(parseCron("* * * * *"), bad, "UTC")).toBeNull();
  });
});

// ---- daylight saving --------------------------------------------------------------------

describe("when the clocks change", () => {
  const NY = "America/New_York";
  /** Every run between two moments. */
  const runs = (expr: string, from: string, to: string, zone: string): string[] => {
    const cron = parseCron(expr);
    const out: string[] = [];
    for (let t = nextCron(cron, utc(from) - 1, zone); t !== null && t < utc(to); t = nextCron(cron, t, zone)) out.push(iso(t));
    return out;
  };

  it("spring forward: a time that does not exist runs once, when the clocks jump", () => {
    // 8 March 2026 in New York: 02:00 becomes 03:00 at 07:00 UTC.
    expect(runs("30 2 * * *", "2026-03-07T00:00", "2026-03-10T00:00", NY)).toEqual(["2026-03-07T07:30", "2026-03-08T07:00", "2026-03-09T06:30"]);
    // Two skipped times and the hour they land on: still one run at that moment.
    expect(runs("0,30 2-3 * * *", "2026-03-08T05:00", "2026-03-08T09:00", NY)).toEqual(["2026-03-08T07:00", "2026-03-08T07:30"]);
    // An every-hour schedule just carries on an hour later.
    expect(runs("0 * * * *", "2026-03-08T05:00", "2026-03-08T09:00", NY)).toEqual(["2026-03-08T05:00", "2026-03-08T06:00", "2026-03-08T07:00", "2026-03-08T08:00"]);
    expect(runs("*/20 * * * *", "2026-03-08T06:30", "2026-03-08T07:30", NY)).toEqual(["2026-03-08T06:40", "2026-03-08T07:00", "2026-03-08T07:20"]);
  });

  it("fall back: a time that comes twice runs the first time only", () => {
    // 1 November 2026 in New York: 02:00 becomes 01:00 at 06:00 UTC.
    expect(runs("30 1 * * *", "2026-10-31T00:00", "2026-11-03T00:00", NY)).toEqual(["2026-10-31T05:30", "2026-11-01T05:30", "2026-11-02T06:30"]);
    // Asked from inside the repeated hour, it does not come round again.
    expect(iso(nextCron(parseCron("30 1 * * *"), utc("2026-11-01T06:10"), NY))).toBe("2026-11-02T06:30");
    expect(iso(nextCron(parseCron("30 1 * * *"), utc("2026-11-01T05:30"), NY))).toBe("2026-11-02T06:30");
    // "Every 2 hours" names its hours, so it does not double either.
    expect(runs("0 */2 * * *", "2026-11-01T03:00", "2026-11-01T10:00", "Europe/Berlin").length).toBe(runs("0 */2 * * *", "2026-11-02T03:00", "2026-11-02T10:00", "Europe/Berlin").length);
  });

  it("fall back: an every-hour schedule keeps its rhythm through the repeated hour", () => {
    expect(runs("*/15 * * * *", "2026-11-01T05:00", "2026-11-01T07:01", NY)).toEqual(["2026-11-01T05:00", "2026-11-01T05:15", "2026-11-01T05:30", "2026-11-01T05:45", "2026-11-01T06:00", "2026-11-01T06:15", "2026-11-01T06:30", "2026-11-01T06:45", "2026-11-01T07:00"]);
    expect(runs("0 * * * *", "2026-11-01T04:00", "2026-11-01T08:00", NY)).toEqual(["2026-11-01T04:00", "2026-11-01T05:00", "2026-11-01T06:00", "2026-11-01T07:00"]);
  });

  it("a daily schedule runs exactly once on every date of the year, in every zone", () => {
    for (const zone of ZONES) {
      for (const expr of ["30 2 * * *", "0 0 * * *", "30 1 * * *", "15 3 * * *", "59 23 * * *"]) {
        const cron = parseCron(expr);
        const dates: string[] = [];
        for (let t = nextCron(cron, utc("2026-01-01T12:00"), zone); t !== null && t < utc("2027-01-01T12:00"); t = nextCron(cron, t, zone)) {
          const w = wallAt(t, zone);
          dates.push(`${w.year}-${w.month}-${w.day}`);
        }
        expect(`${zone} ${expr}: ${dates.length} runs on ${new Set(dates).size} dates`).toBe(`${zone} ${expr}: 365 runs on 365 dates`);
      }
    }
  });

  it("midnight that does not exist (Havana) runs at one o'clock", () => {
    const turn = changes("America/Havana")[0]!;
    const before = clock(turn - MINUTE, "America/Havana");
    const after = clock(turn, "America/Havana");
    expect([before.hour, before.minute, after.hour, after.minute]).toEqual([23, 59, 1, 0]);
    expect(nextCron(parseCron("0 0 * * *"), turn - HOUR, "America/Havana")).toBe(turn);
    expect(nextCron(parseCron("30 0 * * *"), turn - HOUR, "America/Havana")).toBe(turn);
  });

  it("a half-hour change (Lord Howe) is handled like any other", () => {
    const zone = "Australia/Lord_Howe";
    const [back, forward] = changes(zone);
    // Going back half an hour in April: 01:45 comes twice, and runs once.
    const w = clock(back! - 15 * MINUTE, zone);
    const expr = `${w.minute} ${w.hour} * * *`;
    const first = nextCron(parseCron(expr), back! - HOUR, zone)!;
    expect(first).toBe(back! - 15 * MINUTE);
    expect(nextCron(parseCron(expr), first, zone)! - first).toBeGreaterThan(23 * HOUR);
    // Going forward half an hour in October: 02:15 does not exist.
    expect(nextCron(parseCron("15 2 * * *"), forward! - HOUR, zone)).toBe(forward);
  });

  it("turns a wall-clock time into a moment, and back", () => {
    expect(momentOf("2026-12-11T08:00", "UTC")).toBe(utc("2026-12-11T08:00"));
    expect(momentOf("2026-07-01T09:00", NY)).toBe(utc("2026-07-01T13:00"));
    // Skipped: the moment the clocks jump. Repeated: the first time.
    expect(momentOf("2026-03-08T02:30", NY)).toBe(utc("2026-03-08T07:00"));
    expect(momentOf("2026-11-01T01:30", NY)).toBe(utc("2026-11-01T05:30"));
    expect(localText(utc("2026-07-01T13:00"), NY)).toBe("2026-07-01T09:00");
    for (const bad of ["", "2026-02-31T08:00", "2026-12-11T25:00", "2026-12-11 08:00", "1999-01-01T00:00", "2026-13-01T00:00", "tomorrow"]) expect(momentOf(bad, "UTC")).toBeNull();
    fc.assert(
      fc.property(fc.constantFrom(...ZONES, "UTC"), fc.integer({ min: utc("2026-01-01T00:00") / MINUTE, max: utc("2027-01-01T00:00") / MINUTE }), (zone, minute) => {
        const t = minute * MINUTE;
        const back = momentOf(localText(t, zone), zone)!;
        // The same moment, or the earlier showing of a time that comes twice.
        expect(localText(back, zone)).toBe(localText(t, zone));
        expect(back).toBeLessThanOrEqual(t);
      }),
      { numRuns: 300 },
    );
  });

  it("knows a time zone name from a made-up one", () => {
    expect(validZone("Europe/Berlin")).toBe(true);
    expect(validZone("UTC")).toBe(true);
    for (const bad of ["Mars/Olympus", "", null, 5, "x".repeat(100)]) expect(validZone(bad)).toBe(false);
  });
});

// ---- friendly forms ---------------------------------------------------------------------

describe("friendly schedules", () => {
  const cases: [Schedule, string, string][] = [
    [{ kind: "minutes", every: 15 }, "*/15 * * * *", "Every 15 minutes"],
    [{ kind: "minutes", every: 1 }, "* * * * *", "Every minute"],
    [{ kind: "hours", every: 1, minute: 0 }, "0 * * * *", "Every hour"],
    [{ kind: "hours", every: 2, minute: 30 }, "30 */2 * * *", "Every 2 hours at 30 past"],
    [{ kind: "daily", time: "09:00" }, "0 9 * * *", "Every day at 09:00"],
    [{ kind: "weekdays", time: "09:05" }, "5 9 * * 1-5", "Weekdays at 09:05"],
    [{ kind: "weekly", days: [1, 4], time: "18:30" }, "30 18 * * 1,4", "Every Monday and Thursday at 18:30"],
    [{ kind: "monthly", day: 1, time: "00:00" }, "0 0 1 * *", "On the 1st of each month at 00:00"],
    [{ kind: "monthly", day: 31, time: "08:00" }, "0 8 31 * *", "On the 31st of each month at 08:00 (months without that day are skipped)"],
    [{ kind: "cron", expr: "0 9 * * 1-5" }, "0 9 * * 1-5", "At 09:00 on weekdays"],
  ];

  it("compile to cron, and say what they mean", () => {
    for (const [schedule, cron, words] of cases) {
      expect(toCron(schedule)).toBe(cron);
      expect(checkCron(cron).ok).toBe(true);
      expect(describeSchedule(schedule)).toBe(words);
      const clean = cleanSchedule(JSON.parse(JSON.stringify(schedule)));
      expect(clean).toEqual({ ok: true, schedule });
    }
    for (const every of EVERY_MINUTES) expect(60 % every).toBe(0);
    for (const every of EVERY_HOURS) expect(24 % every).toBe(0);
  });

  it("run when their words say", () => {
    const next = (s: Schedule, after: string, zone = "UTC"): string => iso(nextRun(s, utc(after), zone));
    // Thursday 10 December 2026.
    expect(next({ kind: "minutes", every: 15 }, "2026-12-10T08:07")).toBe("2026-12-10T08:15");
    expect(next({ kind: "hours", every: 2, minute: 30 }, "2026-12-10T08:07")).toBe("2026-12-10T08:30");
    expect(next({ kind: "hours", every: 2, minute: 30 }, "2026-12-10T08:30")).toBe("2026-12-10T10:30");
    expect(next({ kind: "daily", time: "09:00" }, "2026-12-10T09:00")).toBe("2026-12-11T09:00");
    expect(next({ kind: "weekdays", time: "09:00" }, "2026-12-11T09:00")).toBe("2026-12-14T09:00");
    expect(next({ kind: "weekly", days: [0], time: "10:00" }, "2026-12-10T00:00")).toBe("2026-12-13T10:00");
    expect(next({ kind: "monthly", day: 31, time: "08:00" }, "2027-01-31T08:00")).toBe("2027-03-31T08:00");
    expect(next({ kind: "daily", time: "09:00" }, "2026-07-01T00:00", "America/New_York")).toBe("2026-07-01T13:00");
  });

  it("a single run happens once and never again", () => {
    const once: Schedule = { kind: "once", at: "2026-12-11T08:00" };
    expect(toCron(once)).toBeNull();
    expect(iso(nextRun(once, utc("2026-12-10T12:00"), "UTC"))).toBe("2026-12-11T08:00");
    expect(iso(nextRun(once, utc("2026-12-10T12:00"), "America/New_York"))).toBe("2026-12-11T13:00");
    expect(nextRun(once, utc("2026-12-11T08:00"), "UTC")).toBeNull();
    expect(nextRun(once, utc("2027-01-01T00:00"), "UTC")).toBeNull();
    expect(describeSchedule(once, "UTC")).toBe("Once, on Fri 11 Dec 2026 at 08:00");
  });

  it("refuses what is not a schedule", () => {
    const why = (raw: unknown): string => {
      const r = cleanSchedule(raw);
      return r.ok ? "accepted" : r.error;
    };
    expect(why(null)).toBe("A schedule is needed.");
    expect(why({ kind: "nope" })).toBe("A schedule is needed.");
    expect(why({ kind: "minutes", every: 7 })).toMatch(/minutes apart/);
    expect(why({ kind: "minutes", every: "15" })).toMatch(/minutes apart/);
    expect(why({ kind: "hours", every: 5 })).toMatch(/hours apart/);
    expect(why({ kind: "daily", time: "9:00" })).toMatch(/time of day/);
    expect(why({ kind: "daily", time: "24:00" })).toMatch(/time of day/);
    expect(why({ kind: "weekly", days: [], time: "09:00" })).toMatch(/at least one day/);
    expect(why({ kind: "weekly", days: [9, "x"], time: "09:00" })).toMatch(/at least one day/);
    expect(why({ kind: "monthly", day: 32, time: "09:00" })).toMatch(/day of the month/);
    expect(why({ kind: "once", at: "2026-02-30T08:00" })).toMatch(/date and a time/);
    expect(why({ kind: "cron", expr: "nope" })).toMatch(/5 parts/);
    // Extra keys are dropped, repeated days folded, a missing minute is zero.
    expect(cleanSchedule({ kind: "weekly", days: [4, 1, 4], time: "09:00", junk: true })).toEqual({ ok: true, schedule: { kind: "weekly", days: [1, 4], time: "09:00" } });
    expect(cleanSchedule({ kind: "hours", every: 2 })).toEqual({ ok: true, schedule: { kind: "hours", every: 2, minute: 0 } });
    expect(cleanSchedule({ kind: "cron", expr: " @daily " })).toEqual({ ok: true, schedule: { kind: "cron", expr: "0 0 * * *" } });
    fc.assert(
      fc.property(fc.jsonValue(), (raw) => {
        const r = cleanSchedule(raw);
        if (r.ok) expect(() => describeSchedule(r.schedule)).not.toThrow();
      }),
      { numRuns: 500 },
    );
  });
});

// ---- plain words ------------------------------------------------------------------------

describe("in plain words", () => {
  it("describes a cron expression", () => {
    const say = (expr: string): string => describeCron(parseCron(expr));
    expect(say("* * * * *")).toBe("Every minute");
    expect(say("*/5 * * * *")).toBe("Every 5 minutes");
    expect(say("0,30 * * * *")).toBe("Every 30 minutes");
    expect(say("0 * * * *")).toBe("Every hour");
    expect(say("45 * * * *")).toBe("Every hour at 45 past");
    expect(say("0 */6 * * *")).toBe("Every 6 hours");
    expect(say("0 9 * * *")).toBe("Every day at 09:00");
    expect(say("0 9,17 * * *")).toBe("Every day at 09:00 and 17:00");
    expect(say("0 9 * * 1-5")).toBe("At 09:00 on weekdays");
    expect(say("0 9 * * 6,0")).toBe("At 09:00 on weekends");
    expect(say("30 8 * * mon")).toBe("At 08:30 every Monday");
    expect(say("0 9 * * 1,3,5")).toBe("At 09:00 on Mondays, Wednesdays and Fridays");
    expect(say("0 0 1 * *")).toBe("At 00:00 on the 1st of each month");
    expect(say("0 0 1,15 * *")).toBe("At 00:00 on the 1st and 15th of each month");
    expect(say("0 0 1 1 *")).toBe("At 00:00 on the 1st in January");
    expect(say("0 12 * 6-8 *")).toBe("At 12:00 in June to August");
    expect(say("0 0 13 * 5")).toBe("At 00:00 on the 13th and on Fridays");
    expect(say("*/15 * * * 1-5")).toBe("Every 15 minutes on weekdays");
    expect(say("*/10 9-17 * * 1-5")).toBe("Every 10 minutes, during the hours 09 to 17 on weekdays");
    expect(say("5,25,50 * * * *")).toBe("At 5, 25 and 50 past the hour");
  });

  it("describes any expression without falling over", () => {
    fc.assert(
      fc.property(specArb(false), (s) => {
        const r = checkCron(s.expr);
        if (r.ok) expect(describeCron(r.cron)).toMatch(/^(Every|At) /);
      }),
      { numRuns: 500 },
    );
  });

  it("says when the next run is the way a person would", () => {
    // Thursday 10 December 2026, 12:00 UTC.
    const now = utc("2026-12-10T12:00");
    const say = (at: string, zone = "UTC"): string => describeWhen(utc(at), now, zone);
    expect(describeWhen(now + 20_000, now, "UTC")).toBe("in less than a minute");
    expect(say("2026-12-10T12:01")).toBe("in 1 minute, at 12:01");
    expect(say("2026-12-10T12:45")).toBe("in 45 minutes, at 12:45");
    expect(say("2026-12-10T18:00")).toBe("today at 18:00");
    expect(say("2026-12-11T09:00")).toBe("tomorrow at 09:00");
    expect(say("2026-12-14T09:00")).toBe("Monday at 09:00");
    expect(say("2026-12-17T09:00")).toBe("Thu 17 Dec at 09:00");
    expect(say("2027-01-04T09:00")).toBe("Mon 4 Jan 2027 at 09:00");
    expect(say("2026-12-09T09:00")).toBe("yesterday at 09:00");
    expect(say("2026-12-01T09:00")).toBe("Tue 1 Dec at 09:00");
    // The day is the zone's day: 03:00 UTC tomorrow is still today in New York.
    expect(say("2026-12-11T03:00", "America/New_York")).toBe("today at 22:00");
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 31].map(ordinal)).toEqual(["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd", "23rd", "31st"]);
  });
});
