/** Small facts about the project that the prompts reuse, read once and cached by the caller. */
import * as fs from "node:fs";
import * as path from "node:path";

const CSS_CANDIDATES = ["app/globals.css", "src/app/globals.css", "styles/globals.css", "src/styles/globals.css", "app/global.css"];
const CONFIG_CANDIDATES = ["tailwind.config.ts", "tailwind.config.js", "tailwind.config.mjs", "tailwind.config.cjs"];
const CAP = 2500;

/** The project's Tailwind theme, so "use the brand colour" resolves to a real token. */
export function projectContext(root: string): string {
  const out: string[] = [];
  for (const rel of CSS_CANDIDATES) {
    const css = read(path.join(root, rel));
    if (!css) continue;
    const theme = [...css.matchAll(/@theme[^{]*\{[^}]*\}/g)].map((m) => m[0]).join("\n");
    const vars = /:root\s*\{[^}]*\}/.exec(css)?.[0];
    const text = theme || vars;
    if (text) out.push(`Tailwind theme (${rel}):\n${text.slice(0, CAP)}`);
    break;
  }
  if (out.length === 0) {
    for (const rel of CONFIG_CANDIDATES) {
      const cfg = read(path.join(root, rel));
      if (cfg) {
        out.push(`${rel}:\n${cfg.slice(0, CAP)}`);
        break;
      }
    }
  }
  if (fs.existsSync(path.join(root, "components/ui")) || fs.existsSync(path.join(root, "src/components/ui"))) {
    out.push("Shared UI primitives live in components/ui (shadcn-style). Edit usages, not the primitives, for one-off changes.");
  }
  return out.join("\n\n");
}

function read(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

export type PackageManager = "pnpm" | "yarn" | "bun" | "npm";

export function packageManager(root: string): PackageManager {
  if (fs.existsSync(path.join(root, "pnpm-lock.yaml"))) return "pnpm";
  if (fs.existsSync(path.join(root, "yarn.lock"))) return "yarn";
  if (fs.existsSync(path.join(root, "bun.lockb")) || fs.existsSync(path.join(root, "bun.lock"))) return "bun";
  return "npm";
}

/** Nearest directory at or below `root` that holds a next.config.*, searching one level of common monorepo folders. */
export function findNextRoot(root: string): string | null {
  const has = (dir: string): boolean => {
    try {
      return fs.readdirSync(dir).some((f) => /^next\.config\.(js|mjs|cjs|ts|mts)$/.test(f));
    } catch {
      return false;
    }
  };
  if (has(root)) return root;
  for (const group of ["apps", "packages", "examples"]) {
    const dir = path.join(root, group);
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) if (has(path.join(dir, name))) return path.join(dir, name);
  }
  for (const name of ["web", "app", "frontend", "site"]) if (has(path.join(root, name))) return path.join(root, name);
  return null;
}
