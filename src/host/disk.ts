/** Small JSON files on disk, written atomically and never more often than they need to be. */
import * as fs from "node:fs";
import * as path from "node:path";

/** Reads a JSON file. A missing or damaged file gives the fallback: a broken store must never stop the app from opening. */
export function readJson<T>(file: string, fallback: T): T {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (value === null || typeof value !== typeof fallback || Array.isArray(value) !== Array.isArray(fallback)) return fallback;
    return value as T;
  } catch {
    return fallback;
  }
}

/** Write to a sibling temp file and rename over the target, so a crash mid-write leaves the old file whole. */
export function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}

/** One JSON file with a value held in memory and saves batched together. */
export class JsonFile<T> {
  value: T;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly file: string,
    fallback: T,
    private readonly delay = 400,
  ) {
    this.value = readJson(file, fallback);
  }

  /** Schedule a save. Streaming text changes a chat many times a second; one write per delay is plenty. */
  save(): void {
    this.timer ??= setTimeout(() => this.flush(), this.delay);
  }

  flush(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    try {
      writeJson(this.file, this.value);
    } catch {
      /* a full disk or a read-only folder: keep running on what is in memory */
    }
  }

  /** Save now, whether or not a save was pending. */
  write(): void {
    this.timer ??= setTimeout(() => undefined, 0);
    this.flush();
  }
}
