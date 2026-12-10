/** A blank Next.js + Tailwind project, written from memory so "start from scratch" needs no generator. */
import * as fs from "node:fs";
import * as path from "node:path";

const FILES: Record<string, (name: string, title: string) => string> = {
  "package.json": (name) =>
    `${JSON.stringify(
      {
        name,
        version: "0.1.0",
        private: true,
        scripts: { dev: "next dev", build: "next build", start: "next start" },
        dependencies: { "lucide-react": "^0.468.0", next: "^16.0.0", react: "^19.0.0", "react-dom": "^19.0.0" },
        devDependencies: {
          "@tailwindcss/postcss": "^4",
          "@types/node": "^22",
          "@types/react": "^19",
          "@types/react-dom": "^19",
          tailwindcss: "^4",
          typescript: "^5",
        },
      },
      null,
      2,
    )}\n`,
  "tsconfig.json": () =>
    `${JSON.stringify(
      {
        compilerOptions: {
          target: "ES2017",
          lib: ["dom", "dom.iterable", "esnext"],
          allowJs: true,
          skipLibCheck: true,
          strict: true,
          noEmit: true,
          esModuleInterop: true,
          module: "esnext",
          moduleResolution: "bundler",
          resolveJsonModule: true,
          isolatedModules: true,
          jsx: "react-jsx",
          incremental: true,
          plugins: [{ name: "next" }],
          paths: { "@/*": ["./*"] },
        },
        include: ["next-env.d.ts", "**/*.ts", "**/*.tsx", ".next/types/**/*.ts", ".next/dev/types/**/*.ts"],
        exclude: ["node_modules"],
      },
      null,
      2,
    )}\n`,
  "next.config.ts": () => `import type { NextConfig } from "next";\n\nconst nextConfig: NextConfig = {};\n\nexport default nextConfig;\n`,
  "postcss.config.mjs": () => `const config = { plugins: { "@tailwindcss/postcss": {} } };\nexport default config;\n`,
  ".gitignore": () => `node_modules\n.next\nnext-env.d.ts\n.env*.local\n`,
  "app/globals.css": () => `@import "tailwindcss";\n`,
  "app/layout.tsx": (_name, title) => `import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = { title: ${JSON.stringify(title)} };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-white text-neutral-900 antialiased">{children}</body>
    </html>
  );
}
`,
  "app/page.tsx": () => `export default function Home() {
  return (
    <main className="grid min-h-screen place-items-center">
      <p className="text-sm text-neutral-400">Your app will appear here.</p>
    </main>
  );
}
`,
};

/** Folder-safe name from free text: "A habit tracker for runners!" -> "habit-tracker-for-runners". */
export function slug(text: string): string {
  const words = text
    .toLowerCase()
    .normalize("NFKD")
    // The accents NFKD split off are dropped, not turned into word breaks: "café" is "cafe", not "cafe" cut in two.
    .replace(/\p{M}/gu, "")
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/[\s-]+/)
    .filter(Boolean);
  const filler = new Set(["a", "an", "the", "me", "my", "i", "please", "build", "make", "create", "want", "need", "app", "that", "to", "of", "and"]);
  const kept = words.filter((w) => !filler.has(w));
  const out = (kept.length ? kept : words).slice(0, 4).join("-").slice(0, 40).replace(/-+$/, "");
  return out || "new-app";
}

/** `base/name`, or `base/name-2` and so on when taken. */
export function uniqueDir(base: string, name: string): string {
  let dir = path.join(base, name);
  for (let n = 2; fs.existsSync(dir); n++) dir = path.join(base, `${name}-${n}`);
  return dir;
}

/** True for a folder with nothing in it but dotfiles. */
export function isEmptyDir(dir: string): boolean {
  try {
    return fs.readdirSync(dir).every((f) => f.startsWith("."));
  } catch {
    return false;
  }
}

/** Writes the starter project into `dir` (created if missing). Existing files are left alone. */
export function scaffold(dir: string, title: string): string[] {
  const name = slug(path.basename(dir));
  const written: string[] = [];
  for (const [rel, make] of Object.entries(FILES)) {
    const file = path.join(dir, rel);
    if (fs.existsSync(file)) continue;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, make(name, title));
    written.push(rel);
  }
  return written;
}
