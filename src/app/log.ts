/**
 * The main process's log file. Lines are appended synchronously: there are few
 * of them, and the ones that matter most are written just before a crash.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const MAX_BYTES = 1024 * 1024;

export interface Log {
  (line: string): void;
  readonly file: string;
}

/** Opens `file` for appending. Once it passes 1 MB it becomes `<file>.1` (replacing the previous one) and a new file starts. */
export function openLog(file: string, echo = false): Log {
  let size = 0;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    size = fs.statSync(file).size;
  } catch {
    // No log yet.
  }
  const write = (line: string): void => {
    const text = `${new Date().toISOString()} ${line}\n`;
    if (echo) process.stdout.write(text);
    try {
      if (size + text.length > MAX_BYTES) {
        fs.renameSync(file, `${file}.1`);
        size = 0;
      }
      fs.appendFileSync(file, text);
      size += Buffer.byteLength(text);
    } catch {
      // A full or read-only disk must not take the app down with it.
    }
  };
  return Object.assign(write, { file });
}

/** An error as one log entry, stack included. */
export function describe(err: unknown): string {
  return err instanceof Error ? (err.stack ?? `${err.name}: ${err.message}`) : String(err);
}
