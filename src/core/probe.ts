/** The look at a real folder that stack detection works through: read-only, and bounded however odd the project is. */
import * as fs from "node:fs";
import * as path from "node:path";
import type { Probe } from "./stacks";

/** Marker files are small; anything longer is cut, so a huge file with a familiar name costs nothing. */
const MAX_READ = 256 * 1024;
const MAX_NAMES = 2000;

export function folderProbe(root: string): Probe {
  const at = (rel: string): string => path.resolve(root, rel);
  return {
    has: (rel) => {
      try {
        fs.accessSync(at(rel));
        return true;
      } catch {
        return false;
      }
    },
    read: (rel) => {
      let fd: number | undefined;
      try {
        fd = fs.openSync(at(rel), "r");
        // A folder, a pipe or a device with a marker's name is not a marker.
        if (!fs.fstatSync(fd).isFile()) return null;
        const buf = Buffer.alloc(MAX_READ);
        const n = fs.readSync(fd, buf, 0, MAX_READ, 0);
        return buf.subarray(0, n).toString("utf8");
      } catch {
        return null;
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
    },
    list: (rel) => {
      try {
        return fs.readdirSync(at(rel)).slice(0, MAX_NAMES);
      } catch {
        return [];
      }
    },
  };
}

/** A probe over files held in memory, for tests and for looking at a project that is not on disk. */
export function memoryProbe(files: Record<string, string>): Probe {
  const names = Object.keys(files);
  const norm = (rel: string): string => path.posix.normalize(rel || ".").replace(/^\.\/?/, "").replace(/\/$/, "");
  return {
    has: (rel) => {
      const key = norm(rel);
      return key === "" || key in files || names.some((n) => n.startsWith(`${key}/`));
    },
    read: (rel) => files[norm(rel)] ?? null,
    list: (rel) => {
      const key = norm(rel);
      const under = key ? `${key}/` : "";
      return [...new Set(names.filter((n) => n.startsWith(under) && !(under === "" && n.startsWith("../"))).map((n) => n.slice(under.length).split("/")[0]!))];
    },
  };
}
