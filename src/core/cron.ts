/**
 * When a scheduled task runs: a five-field cron expression, the friendlier
 * forms that compile to one ("weekdays at 9"), and the answer to "when is the
 * next run after this moment, in this time zone?".
 *
 * Shared by the host (the scheduler) and the shell (the editor checks an
 * expression as it is typed and says when it would run), so nothing here
 * touches Node or the DOM.
 *
 * Daylight saving time, stated once:
 * - A schedule that names its hours ("30 2 * * *", "0 9 * * 1-5") runs once for each wall-clock
 *   time it names. When the clocks go forward and that time does not exist, it runs at the moment
 *   the clocks jump. When they go back and it comes twice, it runs the first time only.
 * - A schedule for every hour (the hour field is `*`: "every 15 minutes", "0 * * * *") keeps its
 *   rhythm in real time: it runs through the repeated hour, and has nothing to make up for in the
 *   missing one.
 */

// ---- the expression ---------------------------------------------------------------------

export interface Cron {
  /** The expression as written, with single spaces. */
  expr: string;
  /** Sorted values each field allows. */
  minutes: number[];
  hours: number[];
  days: number[];
  months: number[];
  /** 0 is Sunday. */
  weekdays: number[];
  /** The day-of-month or day-of-week field began with `*`: then a day has to satisfy both fields instead of either. */
  domStar: boolean;
  dowStar: boolean;
}

export class CronError extends Error {}

interface FieldSpec {
  name: string;
  min: number;
  max: number;
  names?: string[];
}

const MONTH_NAMES = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const DAY_NAMES = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

const FIELDS: FieldSpec[] = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of the month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12, names: MONTH_NAMES },
  // 7 is Sunday too, as in every cron.
  { name: "day of the week", min: 0, max: 7, names: DAY_NAMES },
];

const MACROS: Record<string, string> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
};

function value(token: string, spec: FieldSpec): number {
  if (/^\d{1,4}$/.test(token)) {
    const n = Number(token);
    if (n < spec.min || n > spec.max) throw new CronError(`The ${spec.name} must be ${spec.min} to ${spec.max}, not ${n}.`);
    return n;
  }
  if (spec.names && /^[a-z]{3,}$/i.test(token)) {
    const word = token.toLowerCase();
    const at = spec.names.findIndex((name) => name === word || name.slice(0, 3) === word);
    if (at >= 0) return at + (spec.min === 1 ? 1 : 0);
  }
  if (token === "?" || /[LW#]/.test(token)) throw new CronError(`“${token}” is not supported. Use numbers, lists (1,15), ranges (1-5) and steps (*/10).`);
  throw new CronError(`“${token}” is not a ${spec.name}.`);
}

function field(text: string, spec: FieldSpec): number[] {
  const on = new Set<number>();
  for (const item of text.split(",")) {
    if (!item) throw new CronError(`There is an empty entry in the ${spec.name} list.`);
    const [range, stepText, extra] = item.split("/");
    if (extra !== undefined || range === undefined || range === "") throw new CronError(`“${item}” is not a ${spec.name}.`);
    let step = 1;
    if (stepText !== undefined) {
      if (!/^\d{1,4}$/.test(stepText) || Number(stepText) < 1) throw new CronError(`The step in “${item}” must be a whole number above 0.`);
      step = Number(stepText);
    }
    let from: number;
    let to: number;
    if (range === "*") {
      from = spec.min;
      to = spec.name === "day of the week" ? 6 : spec.max;
    } else {
      const ends = range.split("-");
      if (ends.length > 2 || ends.some((e) => e === "")) throw new CronError(`“${item}” is not a ${spec.name}.`);
      from = value(ends[0]!, spec);
      // "5/15" reads as "from 5, every 15".
      to = ends.length === 2 ? value(ends[1]!, spec) : stepText !== undefined ? spec.max : from;
      if (to < from) throw new CronError(`The range ${range} runs backwards. Write it as two ranges, for example ${ends[0]}-${spec.max},${spec.min}-${ends[1]}.`);
    }
    for (let v = from; v <= to; v += step) on.add(spec.name === "day of the week" ? v % 7 : v);
  }
  return [...on].sort((a, b) => a - b);
}

/** Reads a five-field cron expression. Throws a CronError that says, in plain words, what is wrong. */
export function parseCron(text: string): Cron {
  if (typeof text !== "string") throw new CronError("A schedule is needed.");
  let expr = text.trim().replace(/\s+/g, " ");
  if (!expr) throw new CronError("A schedule is needed.");
  if (expr.length > 200) throw new CronError("That is too long to be a schedule.");
  if (expr.startsWith("@")) {
    const macro = MACROS[expr.toLowerCase()];
    if (!macro) throw new CronError(`“${expr}” is not known. Try @hourly, @daily, @weekly, @monthly or @yearly.`);
    expr = macro;
  }
  const parts = expr.split(" ");
  if (parts.length !== 5) throw new CronError(`A schedule has 5 parts: minute, hour, day of the month, month, day of the week. This has ${parts.length}.`);
  const [minutes, hours, days, months, weekdays] = parts.map((p, i) => field(p, FIELDS[i]!)) as [number[], number[], number[], number[], number[]];
  const cron: Cron = { expr, minutes, hours, days, months, weekdays, domStar: parts[2]!.startsWith("*"), dowStar: parts[4]!.startsWith("*") };
  // 2000 to 2010 holds every kind of year there is, a 29 February included.
  if (nextNaive(cron, Date.UTC(2000, 0, 1)) === null) throw new CronError("That date never comes (for example 31 February).");
  return cron;
}

export function checkCron(text: string): { ok: true; cron: Cron } | { ok: false; error: string } {
  try {
    return { ok: true, cron: parseCron(text) };
  } catch (err) {
    return { ok: false, error: err instanceof CronError ? err.message : "That is not a schedule." };
  }
}

const parsed = new Map<string, Cron>();
/** `parseCron` for expressions that are asked about again and again. */
function cronOf(expr: string): Cron {
  let cron = parsed.get(expr);
  if (!cron) {
    cron = parseCron(expr);
    if (parsed.size > 500) parsed.clear();
    parsed.set(expr, cron);
  }
  return cron;
}

// ---- wall clocks ------------------------------------------------------------------------
//
// A "naive" time is a wall-clock reading (year, month, day, hour, minute) kept as the
// milliseconds `Date.UTC` would give for it: easy to do arithmetic on, and not yet a moment.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const formats = new Map<string, Intl.DateTimeFormat>();
function formatFor(zone: string): Intl.DateTimeFormat {
  let f = formats.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
    formats.set(zone, f);
  }
  return f;
}

/** True for a time zone name this machine knows ("Europe/Berlin"). */
export function validZone(zone: unknown): zone is string {
  if (typeof zone !== "string" || !zone || zone.length > 64) return false;
  try {
    formatFor(zone);
    return true;
  } catch {
    return false;
  }
}

/** How far the zone's clocks are ahead of UTC at that moment, in milliseconds. No zone means this computer's. */
export function offsetAt(t: number, zone?: string): number {
  if (!zone) return -new Date(t).getTimezoneOffset() * MINUTE;
  if (zone === "UTC") return 0;
  const parts: Record<string, number> = {};
  for (const p of formatFor(zone).formatToParts(t)) if (p.type !== "literal") parts[p.type] = Number(p.value);
  const wall = Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!);
  return wall - Math.floor(t / 1000) * 1000;
}

const floorMinute = (t: number): number => Math.floor(t / MINUTE) * MINUTE;

/** The first minute after `lo`, up to `hi`, at which the zone's offset is no longer what it is at `lo`. */
function changeBetween(lo: number, hi: number, zone: string | undefined): number {
  const before = offsetAt(lo, zone);
  let a = lo;
  let b = hi;
  while (b - a > MINUTE) {
    const mid = floorMinute(a + (b - a) / 2);
    if (offsetAt(mid, zone) === before) a = mid;
    else b = mid;
  }
  return b;
}

/**
 * The moments at which the zone's clocks show a naive time: one normally, two when the clocks went
 * back over it, none when they jumped past it (then `gapEnd` is the moment they jumped).
 */
function momentsOf(naive: number, zone: string | undefined): { at: number[]; gapEnd?: number } {
  // A day either side is clear of any change near this time.
  const before = offsetAt(naive - DAY, zone);
  const after = offsetAt(naive + DAY, zone);
  const a = naive - before;
  if (before === after) return offsetAt(a, zone) === before ? { at: [a] } : momentsNear(naive, zone);
  const b = naive - after;
  const at = [a, b].filter((t, i) => offsetAt(t, zone) === (i === 0 ? before : after)).sort((x, y) => x - y);
  if (at.length) return { at };
  // Neither reading holds: the clocks skipped this time. `b` is before the jump and `a` after it.
  return { at: [], gapEnd: changeBetween(floorMinute(Math.min(a, b)) - MINUTE, floorMinute(Math.max(a, b)) + MINUTE, zone) };
}

/** The rare zone that changes twice within two days: look at every offset seen around the time. */
function momentsNear(naive: number, zone: string | undefined): { at: number[]; gapEnd?: number } {
  const offsets = new Set<number>();
  for (let t = naive - DAY; t <= naive + DAY; t += HOUR) offsets.add(offsetAt(t, zone));
  const at = [...offsets].map((o) => naive - o).filter((t) => offsetAt(t, zone) === naive - t).sort((x, y) => x - y);
  if (at.length) return { at };
  const all = [...offsets].sort((x, y) => x - y);
  return { at: [], gapEnd: changeBetween(floorMinute(naive - all[all.length - 1]!) - MINUTE, floorMinute(naive - all[0]!) + MINUTE, zone) };
}

export interface Wall {
  year: number;
  /** 1 to 12. */
  month: number;
  day: number;
  hour: number;
  minute: number;
  /** 0 is Sunday. */
  weekday: number;
}

/** What the zone's clocks and calendars show at a moment. */
export function wallAt(t: number, zone?: string): Wall {
  const d = new Date(floorMinute(t) + offsetAt(t, zone));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: d.getUTCHours(), minute: d.getUTCMinutes(), weekday: d.getUTCDay() };
}

/**
 * The moment a wall-clock time ("2026-12-11T08:00") comes in a zone, or null when the text is not a
 * time. A time the clocks skip gives the moment they jump; one that comes twice gives the first.
 */
export function momentOf(local: string, zone?: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(typeof local === "string" ? local : "");
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number) as [number, number, number, number, number];
  const naive = Date.UTC(y, mo - 1, d, h, mi);
  const back = new Date(naive);
  // 31 February and 25:00 are not times.
  if (back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d || h > 23 || mi > 59 || y < 2000 || y > 2200) return null;
  const moments = momentsOf(naive, zone);
  return moments.at[0] ?? moments.gapEnd ?? null;
}

/** A moment as the wall-clock text `momentOf` reads. */
export function localText(t: number, zone?: string): string {
  const w = wallAt(t, zone);
  return `${w.year}-${two(w.month)}-${two(w.day)}T${two(w.hour)}:${two(w.minute)}`;
}

// ---- the next run -----------------------------------------------------------------------

function dayMatches(c: Cron, date: Date): boolean {
  const dom = c.days.includes(date.getUTCDate());
  const dow = c.weekdays.includes(date.getUTCDay());
  // The usual rule: with both fields narrowed, a day needs to satisfy only one of them.
  return c.domStar || c.dowStar ? dom && dow : dom || dow;
}

/** The first naive time at or after `floor` (a whole minute) that the expression names, or null when none comes within ten years. */
function nextNaive(c: Cron, floor: number): number | null {
  const start = new Date(floor);
  let year = start.getUTCFullYear();
  let month = start.getUTCMonth();
  let day = start.getUTCDate();
  let minuteOfDay = start.getUTCHours() * 60 + start.getUTCMinutes();
  const lastYear = year + 10;
  while (year <= lastYear) {
    const date = new Date(Date.UTC(year, month, day));
    year = date.getUTCFullYear();
    month = date.getUTCMonth();
    day = date.getUTCDate();
    if (!c.months.includes(month + 1)) {
      month++;
      day = 1;
      minuteOfDay = 0;
      continue;
    }
    if (dayMatches(c, date)) {
      const hour0 = Math.floor(minuteOfDay / 60);
      for (const hour of c.hours) {
        if (hour < hour0) continue;
        const minute = hour === hour0 ? c.minutes.find((m) => m >= minuteOfDay % 60) : c.minutes[0];
        if (minute !== undefined) return Date.UTC(year, month, day, hour, minute);
      }
    }
    day++;
    minuteOfDay = 0;
  }
  return null;
}

/** For a schedule that names its hours: each wall-clock time once. */
function nextByWallClock(c: Cron, after: number, zone: string | undefined): number | null {
  let floor = floorMinute(after) + offsetAt(after, zone) + MINUTE;
  for (let tries = 0; tries < 5000; tries++) {
    const naive = nextNaive(c, floor);
    if (naive === null) return null;
    const moments = momentsOf(naive, zone);
    const t = moments.at[0] ?? moments.gapEnd!;
    // Not later than `after`: this is the second coming of a time that already had its run.
    if (t > after) return t;
    floor = naive + MINUTE;
  }
  return null;
}

/** For an every-hour schedule: whenever the clocks show a matching time, in the order the moments come. */
function nextByMoment(c: Cron, after: number, zone: string | undefined): number | null {
  let from = floorMinute(after) + MINUTE;
  let floor: number | null = null;
  for (let tries = 0; tries < 5000; tries++) {
    const offset = offsetAt(from, zone);
    const soon = offsetAt(from + 3 * HOUR, zone);
    if (soon < offset) {
      // The clocks go back within hours: what is left before the change comes first, then the repeated stretch.
      const change = changeBetween(from, from + 3 * HOUR, zone);
      const naive = nextNaive(c, from + offset);
      if (naive !== null && naive - offset < change) return naive - offset;
      from = change;
      floor = null;
      continue;
    }
    const naive = nextNaive(c, floor ?? from + offset);
    if (naive === null) return null;
    const t = momentsOf(naive, zone).at.find((m) => m >= from);
    if (t !== undefined) return t;
    // The clocks jumped over this one.
    floor = naive + MINUTE;
  }
  return null;
}

/** The first moment after `after` at which the expression runs in the zone (this computer's when none is given), or null when it never does again. */
export function nextCron(cron: Cron, after: number, zone?: string): number | null {
  if (!Number.isFinite(after)) return null;
  return cron.hours.length === 24 ? nextByMoment(cron, after, zone) : nextByWallClock(cron, after, zone);
}

// ---- friendly forms ---------------------------------------------------------------------

/** Minute counts that divide an hour evenly, so "every N minutes" means what it says across the hour mark. */
export const EVERY_MINUTES = [1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30];
/** Hour counts that divide a day evenly. */
export const EVERY_HOURS = [1, 2, 3, 4, 6, 8, 12];

export type Schedule =
  | { kind: "minutes"; every: number }
  /** Every N hours, at `minute` past the hour. */
  | { kind: "hours"; every: number; minute: number }
  /** `time` is "HH:MM" on a 24-hour clock. */
  | { kind: "daily"; time: string }
  | { kind: "weekdays"; time: string }
  /** `days`: 0 is Sunday. */
  | { kind: "weekly"; days: number[]; time: string }
  | { kind: "monthly"; day: number; time: string }
  /** One run, at a wall-clock time like "2026-12-11T08:00". */
  | { kind: "once"; at: string }
  | { kind: "cron"; expr: string };

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const int = (v: unknown, min: number, max: number): v is number => typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;

/** A schedule as stored, checked field by field: either a clean copy or what is wrong with it. */
export function cleanSchedule(raw: unknown): { ok: true; schedule: Schedule } | { ok: false; error: string } {
  const bad = (error: string): { ok: false; error: string } => ({ ok: false, error });
  if (!raw || typeof raw !== "object") return bad("A schedule is needed.");
  const s = raw as Record<string, unknown>;
  const time = typeof s.time === "string" && TIME.test(s.time) ? s.time : null;
  switch (s.kind) {
    case "minutes":
      return int(s.every, 1, 59) && EVERY_MINUTES.includes(s.every) ? { ok: true, schedule: { kind: "minutes", every: s.every } } : bad("Choose how many minutes apart.");
    case "hours":
      return int(s.every, 1, 23) && EVERY_HOURS.includes(s.every) ? { ok: true, schedule: { kind: "hours", every: s.every, minute: int(s.minute, 0, 59) ? s.minute : 0 } } : bad("Choose how many hours apart.");
    case "daily":
      return time ? { ok: true, schedule: { kind: "daily", time } } : bad("Choose a time of day.");
    case "weekdays":
      return time ? { ok: true, schedule: { kind: "weekdays", time } } : bad("Choose a time of day.");
    case "weekly": {
      const days = Array.isArray(s.days) ? [...new Set(s.days.filter((d): d is number => int(d, 0, 6)))].sort((a, b) => a - b) : [];
      if (!days.length) return bad("Choose at least one day of the week.");
      return time ? { ok: true, schedule: { kind: "weekly", days, time } } : bad("Choose a time of day.");
    }
    case "monthly":
      if (!int(s.day, 1, 31)) return bad("Choose a day of the month.");
      return time ? { ok: true, schedule: { kind: "monthly", day: s.day, time } } : bad("Choose a time of day.");
    case "once":
      return typeof s.at === "string" && momentOf(s.at, "UTC") !== null ? { ok: true, schedule: { kind: "once", at: s.at } } : bad("Choose a date and a time.");
    case "cron": {
      const check = checkCron(typeof s.expr === "string" ? s.expr : "");
      return check.ok ? { ok: true, schedule: { kind: "cron", expr: check.cron.expr } } : bad(check.error);
    }
    default:
      return bad("A schedule is needed.");
  }
}

/** The cron expression a friendly schedule stands for; null for a single run, which is a date and not a pattern. */
export function toCron(s: Schedule): string | null {
  const at = (time: string): string => {
    const [h, m] = time.split(":").map(Number) as [number, number];
    return `${m} ${h}`;
  };
  switch (s.kind) {
    case "minutes":
      return s.every === 1 ? "* * * * *" : `*/${s.every} * * * *`;
    case "hours":
      return s.every === 1 ? `${s.minute} * * * *` : `${s.minute} */${s.every} * * *`;
    case "daily":
      return `${at(s.time)} * * *`;
    case "weekdays":
      return `${at(s.time)} * * 1-5`;
    case "weekly":
      return `${at(s.time)} * * ${s.days.join(",")}`;
    case "monthly":
      return `${at(s.time)} ${s.day} * *`;
    case "cron":
      return s.expr;
    case "once":
      return null;
  }
}

/** The first run after `after`, or null when there is none left (a single run whose time has passed). */
export function nextRun(s: Schedule, after: number, zone?: string): number | null {
  if (s.kind === "once") {
    const t = momentOf(s.at, zone);
    return t !== null && t > after ? t : null;
  }
  try {
    return nextCron(cronOf(toCron(s)!), after, zone);
  } catch {
    return null;
  }
}

// ---- in plain words ---------------------------------------------------------------------

const two = (n: number): string => String(n).padStart(2, "0");
const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
const DAYS = DAY_NAMES.map(cap);
const MONTHS = MONTH_NAMES.map(cap);

function join(items: string[]): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

export function ordinal(n: number): string {
  const tens = n % 100;
  const suffix = tens >= 11 && tens <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
  return `${n}${suffix}`;
}

/** Runs of consecutive numbers as "1-5", the rest one by one. */
function compact(values: number[], label: (n: number) => string): string {
  const out: string[] = [];
  for (let i = 0; i < values.length; i++) {
    let j = i;
    while (j + 1 < values.length && values[j + 1] === values[j]! + 1) j++;
    if (j - i >= 2) out.push(`${label(values[i]!)} to ${label(values[j]!)}`);
    else for (let k = i; k <= j; k++) out.push(label(values[k]!));
    i = j;
  }
  return join(out);
}

/** The gap between values when they are evenly spaced from the field's lowest value up to its highest, else 0. */
function stride(values: number[], min: number, size: number): number {
  if (values.length < 2 || values[0] !== min) return 0;
  const step = values[1]! - values[0]!;
  if (values.some((v, i) => v !== min + i * step)) return 0;
  // "Every 7" is only a rhythm if another step would leave the field.
  return values[values.length - 1]! + step >= min + size ? step : 0;
}

function whichDays(c: Cron): string {
  const everyDom = c.days.length === 31;
  const everyDow = c.weekdays.length === 7;
  const week = c.weekdays.join(",") === "1,2,3,4,5" ? "weekdays" : c.weekdays.join(",") === "0,6" ? "weekends" : join(c.weekdays.map((d) => `${DAYS[d]}s`));
  const dates = `the ${compact(c.days, ordinal)}`;
  let days = "";
  if (!everyDom && !everyDow) days = c.domStar || c.dowStar ? `on ${week} that fall on ${dates}` : `on ${dates} and on ${week}`;
  else if (!everyDow) days = c.weekdays.length === 1 ? `every ${DAYS[c.weekdays[0]!]}` : `on ${week}`;
  else if (!everyDom) days = `on ${dates}${c.months.length === 12 ? " of each month" : ""}`;
  const months = c.months.length === 12 ? "" : `in ${compact(c.months, (m) => MONTHS[m - 1]!)}`;
  return [days, months].filter(Boolean).join(" ");
}

/** A cron expression as a sentence: "At 09:00 on weekdays", "Every 15 minutes". */
export function describeCron(c: Cron): string {
  const days = whichDays(c);
  const allHours = c.hours.length === 24;
  const minuteStep = stride(c.minutes, 0, 60);
  const hourStep = stride(c.hours, 0, 24);
  let when: string;
  if (c.minutes.length === 60 && allHours) when = "Every minute";
  else if (minuteStep && allHours) when = `Every ${minuteStep} minutes`;
  else if (c.minutes.length === 1 && allHours) when = c.minutes[0] === 0 ? "Every hour" : `Every hour at ${c.minutes[0]} past`;
  else if (c.minutes.length === 1 && hourStep) when = `Every ${hourStep} hours${c.minutes[0] === 0 ? "" : ` at ${c.minutes[0]} past`}`;
  else if (c.minutes.length * c.hours.length <= 6) {
    const times = c.hours.flatMap((h) => c.minutes.map((m) => `${two(h)}:${two(m)}`));
    // "Every day at 09:00" reads better than "At 09:00" with nothing after it.
    return days ? `At ${join(times)} ${days}` : `Every day at ${join(times)}`;
  } else {
    const minutes = c.minutes.length === 60 ? "Every minute" : minuteStep ? `Every ${minuteStep} minutes` : `At ${compact(c.minutes, String)} past the hour`;
    const hours = allHours ? "" : hourStep ? `, every ${hourStep} hours` : `, during the hours ${compact(c.hours, two)}`;
    when = `${minutes}${hours}`;
  }
  return days ? `${when} ${days}` : when;
}

/** A schedule as a sentence. */
export function describeSchedule(s: Schedule, zone?: string): string {
  switch (s.kind) {
    case "minutes":
      return s.every === 1 ? "Every minute" : `Every ${s.every} minutes`;
    case "hours":
      return `${s.every === 1 ? "Every hour" : `Every ${s.every} hours`}${s.minute ? ` at ${s.minute} past` : ""}`;
    case "daily":
      return `Every day at ${s.time}`;
    case "weekdays":
      return `Weekdays at ${s.time}`;
    case "weekly":
      return s.days.length === 7 ? `Every day at ${s.time}` : `Every ${join(s.days.map((d) => DAYS[d]!))} at ${s.time}`;
    case "monthly":
      return `On the ${ordinal(s.day)} of each month at ${s.time}${s.day > 28 ? " (months without that day are skipped)" : ""}`;
    case "once": {
      const t = momentOf(s.at, zone);
      return t === null ? "Once" : `Once, on ${dateText(wallAt(t, zone), true)} at ${s.at.slice(11)}`;
    }
    case "cron": {
      const check = checkCron(s.expr);
      return check.ok ? describeCron(check.cron) : "Not a valid schedule";
    }
  }
}

function dateText(w: Wall, year: boolean): string {
  return `${DAYS[w.weekday]!.slice(0, 3)} ${w.day} ${MONTHS[w.month - 1]!.slice(0, 3)}${year ? ` ${w.year}` : ""}`;
}

/** A coming moment the way a person would say it: "in 12 minutes", "tomorrow at 09:00", "Monday at 09:00", "Mon 4 Jan at 09:00". */
export function describeWhen(at: number, now: number, zone?: string): string {
  const then = wallAt(at, zone);
  const today = wallAt(now, zone);
  const clock = `${two(then.hour)}:${two(then.minute)}`;
  const wait = at - now;
  if (wait >= 0 && wait < MINUTE) return "in less than a minute";
  if (wait >= 0 && wait < HOUR) {
    const minutes = Math.ceil(wait / MINUTE);
    return `in ${minutes} minute${minutes === 1 ? "" : "s"}, at ${clock}`;
  }
  const dayOf = (w: Wall): number => Math.floor(Date.UTC(w.year, w.month - 1, w.day) / DAY);
  const days = dayOf(then) - dayOf(today);
  if (days === 0) return `today at ${clock}`;
  if (days === 1) return `tomorrow at ${clock}`;
  if (days === -1) return `yesterday at ${clock}`;
  if (days > 1 && days < 7) return `${DAYS[then.weekday]} at ${clock}`;
  return `${dateText(then, then.year !== today.year)} at ${clock}`;
}
