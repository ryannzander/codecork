/**
 * What a folder holds and how its preview would be started: any web framework,
 * any language, or nothing to show at all.
 *
 * Pure. It looks at marker files through a `Probe` and never runs anything:
 * what it returns is a proposal the user sees before the first run.
 */

/** A read-only look at a project folder. Paths are relative, with forward slashes; ".." reaches the parent. */
export interface Probe {
  /** True when the file or folder exists. */
  has(rel: string): boolean;
  /** The file's text (large files are cut short), or null. */
  read(rel: string): string | null;
  /** The names in a folder; empty when there is none. */
  list(rel: string): string[];
}

export type PlanKind = "command" | "static" | "compose";

export interface Plan {
  /** Which rule found it, e.g. "vite" or "django". */
  id: string;
  /** What to call it in the interface, e.g. "Vite". */
  label: string;
  /** "static": CodeCork serves the folder itself. "compose": offered, never started unasked. */
  kind: PlanKind;
  /** Folder to run in, relative to the project; "" is the project itself. */
  cwd: string;
  /** The command line. `$PORT` stands for the port CodeCork picks. */
  command: string;
  /** How dependencies are installed; "" when there is nothing to install. */
  install: string;
  /** The install is needed while none of these exist (relative to `cwd`). Empty: it is run once. */
  installIf: string[];
  /** The port this kind of server takes when it is not told one. */
  port?: number;
  /** Where the server is expected to answer; `{port}` is the port it ends up on. */
  url: string;
  /** Extra environment for the command; values may use `$PORT`. */
  env: Record<string, string>;
  /** One more line for the first look, e.g. what the package script contains. */
  detail?: string;
  /** Listed as a choice, but never picked or started by default. */
  offered?: boolean;
}

export interface Detection {
  /** Everything that could be run, most likely first. */
  plans: Plan[];
  /** The one to propose, or null when nothing qualifies or the user has to pick. */
  best: Plan | null;
  /** Several apps qualify (a monorepo, or a front end beside a back end): the user picks. */
  pick: boolean;
  /** What the project is, in a few words, for the agent. Set even when there is no preview. */
  stack: string;
}

export type PackageManager = "pnpm" | "yarn" | "bun" | "npm";

interface PackageJson {
  name?: string;
  scripts?: Record<string, unknown>;
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
  workspaces?: unknown;
  packageManager?: unknown;
}

/** One folder being looked at. */
interface Ctx {
  p: Probe;
  /** Relative to the project, "" for the project itself. */
  dir: string;
  win: boolean;
  /** Names at the top of the folder. */
  names: string[];
  pkg: PackageJson | null;
  pm: PackageManager;
  /** Every declared npm dependency. */
  deps: Set<string>;
}

type Found = Partial<Plan> & { command: string };
type Rule = (c: Ctx) => Found | Found[] | null;

const LOCAL = "http://localhost:{port}";

// ---- small readers ------------------------------------------------------------------

function join(dir: string, rel: string): string {
  const parts: string[] = [];
  for (const part of `${dir}/${rel}`.split("/")) {
    if (!part || part === ".") continue;
    if (part === ".." && parts.length && parts[parts.length - 1] !== "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/");
}

function sub(p: Probe, dir: string): Probe {
  if (!dir) return p;
  return { has: (rel) => p.has(join(dir, rel)), read: (rel) => p.read(join(dir, rel)), list: (rel) => p.list(join(dir, rel)) };
}

function json<T>(text: string | null): T | null {
  if (!text) return null;
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as T) : null;
  } catch {
    return null;
  }
}

/** JSON that may hold comments and trailing commas (deno.jsonc, tsconfig-style files). */
function jsonc<T>(text: string | null): T | null {
  if (!text) return null;
  const plain = text.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_m, s: string | undefined) => s ?? "").replace(/,(\s*[}\]])/g, "$1");
  return json<T>(plain);
}

const has = (c: Ctx, rel: string): boolean => c.p.has(rel);
const any = (c: Ctx, ...rels: string[]): string | undefined => rels.find((r) => c.p.has(r));
const text = (c: Ctx, rel: string): string => c.p.read(rel) ?? "";
const dep = (c: Ctx, ...names: string[]): boolean => names.some((n) => c.deps.has(n));
const named = (c: Ctx, re: RegExp): string | undefined => c.names.find((n) => re.test(n));

/** The package manager a folder uses: its `packageManager` field, then its lock file, then the folders above it. */
export function packageManagerOf(p: Probe, dir = ""): PackageManager {
  const ups = [dir];
  for (let at = dir; at; ) {
    at = at.includes("/") ? at.slice(0, at.lastIndexOf("/")) : "";
    ups.push(at);
  }
  // A project opened from inside a workspace keeps its lock file one or two folders up.
  ups.push(join(dir, ".."), join(dir, "../.."));
  for (const at of ups) {
    const here = sub(p, at);
    const field = json<PackageJson>(here.read("package.json"))?.packageManager;
    const m = typeof field === "string" ? /^(pnpm|yarn|bun|npm)@/.exec(field) : null;
    if (m) return m[1] as PackageManager;
    if (here.has("pnpm-lock.yaml")) return "pnpm";
    if (here.has("yarn.lock")) return "yarn";
    if (here.has("bun.lockb") || here.has("bun.lock")) return "bun";
    if (here.has("package-lock.json") || here.has("npm-shrinkwrap.json")) return "npm";
  }
  return "npm";
}

const runScript = (pm: PackageManager, script: string): string => `${pm} run ${script}`;
const runBin = (pm: PackageManager, bin: string): string => (pm === "npm" ? `npx ${bin}` : pm === "pnpm" ? `pnpm exec ${bin}` : pm === "yarn" ? `yarn run ${bin}` : `bunx ${bin}`);

// ---- JavaScript -----------------------------------------------------------------------

interface JsRow {
  id: string;
  label: string;
  /** Any of these packages in the project's dependencies. */
  deps: string[];
  /** Or a file at the top of the folder matching this. */
  file?: RegExp;
  port: number;
  /** How it is started when no package script does it. */
  bin: string;
  /** What a package script that starts it contains. */
  via: RegExp;
  /** Script names tried before the usual ones. */
  scripts?: string[];
  /** Only worth proposing next to something else: never the default. */
  aside?: boolean;
  /** Only a script that names the tool counts; any other script starts something else (Expo: the phone app). */
  strict?: boolean;
  /** A bundler, which libraries use too: with no script that starts it, it is proposed only where there is a page to serve. */
  tool?: boolean;
}

/** Most specific first: a SvelteKit app also has Vite, and must be called SvelteKit. */
const JS: JsRow[] = [
  { id: "next", label: "Next.js", deps: ["next"], file: /^next\.config\.(js|mjs|cjs|ts|mts)$/, port: 3000, bin: "next dev", via: /\bnext(\s+dev)?\b/ },
  { id: "remix", label: "Remix", deps: ["@remix-run/dev", "@remix-run/react", "@react-router/dev"], port: 5173, bin: "remix vite:dev", via: /\b(remix|react-router)\b/ },
  { id: "sveltekit", label: "SvelteKit", deps: ["@sveltejs/kit"], file: /^svelte\.config\.(js|ts|mjs)$/, port: 5173, bin: "vite dev", via: /\bvite\b/ },
  { id: "nuxt", label: "Nuxt", deps: ["nuxt", "nuxt3", "nuxt-edge"], file: /^nuxt\.config\.(js|ts|mjs)$/, port: 3000, bin: "nuxt dev", via: /\bnuxi?\b/ },
  { id: "astro", label: "Astro", deps: ["astro"], file: /^astro\.config\.(js|ts|mjs|cjs)$/, port: 4321, bin: "astro dev", via: /\bastro\b/ },
  { id: "docusaurus", label: "Docusaurus", deps: ["@docusaurus/core"], file: /^docusaurus\.config\.(js|ts|mjs)$/, port: 3000, bin: "docusaurus start --no-open", via: /\bdocusaurus\b/ },
  { id: "gatsby", label: "Gatsby", deps: ["gatsby"], file: /^gatsby-config\.(js|ts|mjs)$/, port: 8000, bin: "gatsby develop", via: /\bgatsby\b/, scripts: ["develop"] },
  { id: "expo", label: "Expo (web)", deps: ["expo"], port: 8081, bin: "expo start --web", via: /\bexpo\b.*--web/, scripts: ["web"], strict: true },
  { id: "angular", label: "Angular", deps: ["@angular/core"], file: /^angular\.json$/, port: 4200, bin: "ng serve", via: /\bng\s+serve\b/, scripts: ["start"] },
  { id: "vue-cli", label: "Vue CLI", deps: ["@vue/cli-service"], port: 8080, bin: "vue-cli-service serve", via: /\bvue-cli-service\b/, scripts: ["serve"] },
  { id: "cra", label: "Create React App", deps: ["react-scripts", "react-app-rewired", "@craco/craco"], port: 3000, bin: "react-scripts start", via: /\b(react-scripts|react-app-rewired|craco)\b/, scripts: ["start"] },
  { id: "eleventy", label: "Eleventy", deps: ["@11ty/eleventy"], file: /^(\.eleventy\.js|eleventy\.config\.(js|cjs|mjs|ts))$/, port: 8080, bin: "eleventy --serve", via: /\beleventy\b/ },
  { id: "vitepress", label: "VitePress", deps: ["vitepress"], port: 5173, bin: "vitepress dev", via: /\bvitepress\b/, scripts: ["docs:dev"] },
  { id: "solid-start", label: "SolidStart", deps: ["@solidjs/start"], port: 3000, bin: "vinxi dev", via: /\bvinxi\b/ },
  { id: "qwik", label: "Qwik", deps: ["@builder.io/qwik-city", "@builder.io/qwik", "@qwik.dev/core"], port: 5173, bin: "vite --mode ssr", via: /\bvite\b/ },
  { id: "vite", label: "Vite", deps: ["vite"], file: /^vite\.config\.(js|ts|mjs|cjs|mts)$/, port: 5173, bin: "vite", via: /\bvite\b/, tool: true },
  { id: "parcel", label: "Parcel", deps: ["parcel", "parcel-bundler"], port: 1234, bin: "parcel", via: /\bparcel\b/, tool: true },
  { id: "webpack", label: "webpack dev server", deps: ["webpack-dev-server"], port: 8080, bin: "webpack serve", via: /\bwebpack(-dev-server|\s+serve)\b/, tool: true },
  { id: "storybook", label: "Storybook", deps: ["storybook", "@storybook/react", "@storybook/vue3", "@storybook/svelte", "@storybook/angular", "@storybook/web-components"], port: 6006, bin: "storybook dev -p 6006 --no-open", via: /\bstorybook\b/, scripts: ["storybook"], aside: true },
];

const USUAL_SCRIPTS = ["dev", "start", "serve", "develop"];
/** A script that starts with one of these builds, tests or opens a desktop window: it is not a page to show. */
const NOT_A_SERVER = /^\s*(?:cross-env\s+(?:\w+=\S*\s+)+)?(?:npx\s+|pnpm\s+exec\s+|yarn\s+)?(electron(-forge|-vite|-builder)?|tauri|react-native|expo\s+start(?!.*--web)|tsc|tsup|tsdown|unbuild|rollup|esbuild|babel|swc|vitest|jest|mocha|ava|tap|uvu|playwright|cypress|eslint|prettier|biome|node\s+--test|microbundle|pkgroll|ncc|changeset|lerna|semantic-release|echo|exit)\b/;

function scriptsOf(pkg: PackageJson | null): Record<string, string> {
  const out: Record<string, string> = {};
  const s = pkg?.scripts;
  if (s && typeof s === "object" && !Array.isArray(s)) for (const [k, v] of Object.entries(s)) if (typeof v === "string" && v.trim()) out[k] = v;
  return out;
}

function portIn(script: string): number | undefined {
  const m = /(?:--port[= ]|\s-p\s+|\bPORT=)(\d{2,5})\b/.exec(script);
  return m ? Number(m[1]) : undefined;
}

function nodeInstall(c: Ctx, need?: string): Pick<Plan, "install" | "installIf"> {
  // Nothing declared, nothing to install: `npm install` would only make an empty lock file.
  if (c.deps.size === 0) return { install: "", installIf: [] };
  const leaf = need ? `node_modules/${need}` : "node_modules";
  // In a workspace the packages are lifted to the top; either place counts as installed.
  const ups = c.dir ? c.dir.split("/").map((_, i) => `${"../".repeat(i + 1)}${leaf}`) : [];
  return { install: `${c.pm} install`, installIf: [leaf, ...ups] };
}

const javascript: Rule = (c) => {
  if (!c.pkg) return null;
  const scripts = scriptsOf(c.pkg);
  const out: Found[] = [];
  for (const row of JS) {
    const byDep = row.deps.find((d) => c.deps.has(d));
    if (!byDep && !(row.file && named(c, row.file))) continue;
    const order = [...(row.scripts ?? []), ...USUAL_SCRIPTS];
    // A script that names the tool beats one that merely has the usual name.
    const name = order.find((n) => scripts[n] && row.via.test(scripts[n]!)) ?? (row.aside || row.strict ? undefined : order.find((n) => scripts[n] && !NOT_A_SERVER.test(scripts[n]!)));
    if (row.id === "expo" && !name && !dep(c, "react-native-web")) continue;
    const body = name ? scripts[name]! : "";
    out.push({
      id: row.id,
      label: row.label,
      command: name ? runScript(c.pm, name) : runBin(c.pm, row.bin),
      ...nodeInstall(c, byDep),
      port: portIn(body) ?? row.port,
      detail: name ? `package.json script "${name}": ${body.slice(0, 200)}` : `No package script starts it, so ${row.label} is started directly`,
      offered: row.aside || (!name && row.tool && !has(c, "index.html")) || undefined,
    });
  }
  const usual = USUAL_SCRIPTS.find((n) => scripts[n]);
  if (usual) {
    const body = scripts[usual]!;
    const label = /\bturbo\b/.test(body) ? "Turborepo" : /\bnx\b/.test(body) ? "Nx" : "Node.js";
    out.push({ id: "node", label, command: runScript(c.pm, usual), ...nodeInstall(c), port: portIn(body), detail: `package.json script "${usual}": ${body.slice(0, 200)}`, offered: NOT_A_SERVER.test(body) || undefined });
  }
  return out;
};

const deno: Rule = (c) => {
  const file = any(c, "deno.json", "deno.jsonc");
  if (!file) return null;
  const tasks = jsonc<{ tasks?: Record<string, unknown> }>(text(c, file))?.tasks ?? {};
  const task = ["dev", "start", "serve"].find((t) => typeof tasks[t] === "string" || (tasks[t] && typeof tasks[t] === "object"));
  if (task) return { id: "deno", label: has(c, "fresh.gen.ts") ? "Fresh (Deno)" : "Deno", command: `deno task ${task}`, port: 8000, detail: typeof tasks[task] === "string" ? `${file} task "${task}": ${(tasks[task] as string).slice(0, 200)}` : undefined };
  const entry = ["main.ts", "main.tsx", "server.ts", "main.js", "server.js"].find((f) => /Deno\.serve|std\/http|jsr:@std\/http|\bhono\b|\boak\b/.test(text(c, f)));
  return entry ? { id: "deno", label: "Deno", command: `deno run --allow-net --allow-read --allow-env --watch ${entry}`, port: 8000 } : null;
};

// ---- Python ---------------------------------------------------------------------------

interface Py {
  /** How Python is started here, e.g. "uv run python" or ".venv/bin/python". */
  run: string;
  install: string;
  installIf: string[];
  /** For the label, e.g. "uv". */
  tool: string;
}

function python(c: Ctx): Py {
  const pyproject = text(c, "pyproject.toml");
  if (has(c, "uv.lock") || /^\[tool\.uv\b/m.test(pyproject)) return { run: "uv run python", install: "uv sync", installIf: [".venv"], tool: "uv" };
  if (has(c, "poetry.lock") || /^\[tool\.poetry\b/m.test(pyproject)) return { run: "poetry run python", install: "poetry install", installIf: [], tool: "Poetry" };
  if (has(c, "Pipfile")) return { run: "pipenv run python", install: "pipenv install", installIf: [], tool: "Pipenv" };
  const reqs = any(c, "requirements.txt", "requirements-dev.txt", "requirements/dev.txt", "requirements/base.txt");
  for (const venv of [".venv", "venv", "env"]) {
    const bin = c.win ? `${venv}/Scripts/python.exe` : `${venv}/bin/python`;
    if (has(c, bin)) return { run: bin, install: reqs ? `${bin} -m pip install -r ${reqs}` : "", installIf: [], tool: "venv" };
  }
  // No environment of its own: what it needs is installed by the user (or the agent), not unasked into the system Python.
  return { run: c.win ? "python" : "python3", install: "", installIf: [], tool: "" };
}

function pyDeps(c: Ctx): string {
  return ["requirements.txt", "requirements-dev.txt", "requirements/base.txt", "pyproject.toml", "Pipfile", "setup.py", "setup.cfg"].map((f) => text(c, f)).join("\n").toLowerCase();
}

function pyPlan(c: Ctx, id: string, label: string, args: string, port: number, env: Record<string, string> = {}): Found {
  const py = python(c);
  return { id, label: py.tool ? `${label} (${py.tool})` : label, command: `${py.run} ${args}`, install: py.install, installIf: py.installIf, port, env };
}

/** "app/main.py" as Python names it: "app.main". */
const moduleOf = (file: string): string => file.replace(/\.py$/, "").replace(/\/__init__$/, "").replace(/\//g, ".");

const django: Rule = (c) => (has(c, "manage.py") && /django/i.test(text(c, "manage.py")) ? pyPlan(c, "django", "Django", "manage.py runserver 127.0.0.1:$PORT", 8000) : null);

const streamlit: Rule = (c) => {
  const entry = ["streamlit_app.py", "app.py", "main.py", "Home.py", "src/app.py"].find((f) => /^\s*(import streamlit|from streamlit\b)/m.test(text(c, f)));
  return entry ? pyPlan(c, "streamlit", "Streamlit", `-m streamlit run ${entry} --server.port $PORT --server.headless true`, 8501) : null;
};

const fastapi: Rule = (c) => {
  for (const f of ["main.py", "app.py", "app/main.py", "src/main.py", "api/main.py", "server.py", "asgi.py", "app/__init__.py"]) {
    const m = /^(\w+)\s*(?::[^=\n]+)?=\s*(FastAPI|Starlette|Litestar)\(/m.exec(text(c, f));
    if (m) return pyPlan(c, "fastapi", m[2] === "FastAPI" ? "FastAPI" : m[2]!, `-m uvicorn ${moduleOf(f)}:${m[1]} --reload --port $PORT`, 8000);
  }
  return null;
};

const flask: Rule = (c) => {
  const entry = ["app.py", "wsgi.py", "main.py", "application.py", "run.py", "server.py", "src/app.py", "app/__init__.py"].find((f) => /^\s*(from flask\b|import flask\b)/m.test(text(c, f)));
  return entry ? pyPlan(c, "flask", "Flask", `-m flask --app ${moduleOf(entry)} run --debug --port $PORT`, 5000) : null;
};

const mkdocs: Rule = (c) => (any(c, "mkdocs.yml", "mkdocs.yaml") ? pyPlan(c, "mkdocs", "MkDocs", "-m mkdocs serve -a 127.0.0.1:$PORT", 8000) : null);

// ---- Ruby, PHP ------------------------------------------------------------------------

const bundled = (c: Ctx, cmd: string): string => (has(c, "Gemfile") ? `bundle exec ${cmd}` : cmd);
const gems = (c: Ctx): Pick<Plan, "install" | "installIf"> => (has(c, "Gemfile") ? { install: "bundle install", installIf: [] } : { install: "", installIf: [] });
const gem = (c: Ctx, name: string): boolean => new RegExp(`^\\s*gem\\s+["']${name}["']`, "m").test(text(c, "Gemfile"));

const rails: Rule = (c) => ((has(c, "bin/rails") || has(c, "config/application.rb")) && (gem(c, "rails") || /rails/i.test(text(c, "config/application.rb"))) ? { id: "rails", label: "Rails", command: bundled(c, "rails server -p $PORT"), ...gems(c), port: 3000 } : null);

const jekyll: Rule = (c) => {
  if (!any(c, "_config.yml", "_config.yaml", "_config.toml")) return null;
  if (!gem(c, "jekyll") && !gem(c, "github-pages") && !any(c, "_posts", "_layouts", "_includes")) return null;
  return { id: "jekyll", label: "Jekyll", command: bundled(c, "jekyll serve --port $PORT --livereload"), ...gems(c), port: 4000 };
};

const sinatra: Rule = (c) => {
  const app = ["app.rb", "main.rb", "server.rb"].find((f) => /require\s+["']sinatra/.test(text(c, f)));
  if (!app && !gem(c, "sinatra")) return null;
  if (has(c, "config.ru")) return { id: "sinatra", label: "Sinatra", command: bundled(c, "rackup -p $PORT"), ...gems(c), port: 9292 };
  return app ? { id: "sinatra", label: "Sinatra", command: bundled(c, `ruby ${app} -p $PORT`), ...gems(c), port: 4567 } : null;
};

const rack: Rule = (c) => (has(c, "config.ru") ? { id: "rack", label: "Rack", command: bundled(c, "rackup -p $PORT"), ...gems(c), port: 9292 } : null);

const composer = (c: Ctx): Pick<Plan, "install" | "installIf"> => (has(c, "composer.json") ? { install: "composer install", installIf: ["vendor"] } : { install: "", installIf: [] });

const laravel: Rule = (c) => (has(c, "artisan") ? { id: "laravel", label: "Laravel", command: "php artisan serve --port=$PORT", ...composer(c), port: 8000 } : null);

const php: Rule = (c) => {
  if (has(c, "public/index.php")) return { id: "php", label: has(c, "bin/console") ? "Symfony" : "PHP", command: "php -S 127.0.0.1:$PORT -t public", ...composer(c), port: 8000 };
  return has(c, "index.php") ? { id: "php", label: "PHP", command: "php -S 127.0.0.1:$PORT", ...composer(c), port: 8000 } : null;
};

// ---- Go, Rust, Elixir, JVM, .NET ------------------------------------------------------

const GO_WEB = /"net\/http"|gin-gonic\/gin|labstack\/echo|gofiber\/fiber|go-chi\/chi|gorilla\/mux|valyala\/fasthttp|a-h\/templ/;

const go: Rule = (c) => {
  if (!has(c, "go.mod")) return null;
  if (has(c, ".air.toml")) return { id: "go", label: "Go (air)", command: "air", port: 8080 };
  const mains: { pkg: string; file: string }[] = [];
  if (/^package main\b/m.test(text(c, "main.go"))) mains.push({ pkg: ".", file: "main.go" });
  for (const name of c.p.list("cmd").slice(0, 20)) if (has(c, `cmd/${name}/main.go`)) mains.push({ pkg: `./cmd/${name}`, file: `cmd/${name}/main.go` });
  if (mains.length === 0) return null;
  const rank = (m: { pkg: string }): number => (/(^\.$|server|web|api|app|http)/.test(m.pkg) ? 0 : 1);
  return mains
    .sort((a, b) => rank(a) - rank(b))
    .slice(0, 6)
    .map((m) => {
      const folder = m.pkg === "." ? "" : m.pkg.slice(2);
      const web = [m.file, ...c.p.list(folder).filter((n) => n.endsWith(".go")).slice(0, 12).map((n) => join(folder, n))].some((f) => GO_WEB.test(text(c, f)));
      // A program that serves nothing (a command-line tool) is offered, not proposed.
      return { id: "go", label: "Go", command: `go run ${m.pkg}`, port: 8080, offered: !web || undefined };
    });
};

const RUST_WEB: [RegExp, string, number, Record<string, string>][] = [
  [/^\s*axum\b/m, "axum", 3000, {}],
  [/^\s*actix-web\b/m, "Actix", 8080, {}],
  [/^\s*rocket\b/m, "Rocket", 8000, { ROCKET_PORT: "$PORT" }],
  [/^\s*(warp|tide|poem|salvo|hyper|tiny_http|loco-rs|ntex|xitca-web|dropshot)\b/m, "Rust", 8080, {}],
];

const rust: Rule = (c) => {
  if (!has(c, "Cargo.toml")) return null;
  const cargo = text(c, "Cargo.toml");
  if (has(c, "Trunk.toml") || /data-trunk/.test(text(c, "index.html"))) return { id: "trunk", label: "Trunk (Rust)", command: "trunk serve --port $PORT", port: 8080 };
  if (/\[(package|workspace)\.metadata\.leptos\]|^\s*cargo-leptos\b/m.test(cargo)) return { id: "leptos", label: "Leptos", command: "cargo leptos watch", port: 3000, env: { LEPTOS_SITE_ADDR: "127.0.0.1:$PORT" } };
  if (has(c, "Dioxus.toml")) return { id: "dioxus", label: "Dioxus", command: "dx serve --port $PORT", port: 8080 };
  for (const [re, label, port, env] of RUST_WEB) if (re.test(cargo)) return { id: "cargo", label: label === "Rust" ? "Rust" : `${label} (Rust)`, command: "cargo run", port, env };
  // A binary crate that is not a web server: there to run, but nothing to preview.
  return has(c, "src/main.rs") || /^\[\[bin\]\]/m.test(cargo) ? { id: "cargo", label: "Rust", command: "cargo run", offered: true } : null;
};

const phoenix: Rule = (c) => (/:phoenix\b/.test(text(c, "mix.exs")) ? { id: "phoenix", label: "Phoenix", command: "mix phx.server", install: "mix deps.get", installIf: ["deps"], port: 4000 } : null);

const JVM: [RegExp, string, string, string, number, Record<string, string>][] = [
  // What the build file mentions, the label, the Gradle task, the Maven goal, the port, the environment.
  [/org\.springframework\.boot|spring-boot/, "Spring Boot", "bootRun", "spring-boot:run", 8080, { SERVER_PORT: "$PORT" }],
  [/io\.quarkus|quarkus-/, "Quarkus", "quarkusDev", "quarkus:dev", 8080, { QUARKUS_HTTP_PORT: "$PORT" }],
  [/io\.micronaut/, "Micronaut", "run", "mn:run", 8080, { MICRONAUT_SERVER_PORT: "$PORT" }],
  [/io\.ktor/, "Ktor", "run", "exec:java", 8080, {}],
];

const jvm: Rule = (c) => {
  const gradleFile = any(c, "build.gradle.kts", "build.gradle");
  const build = gradleFile ? text(c, gradleFile) : text(c, "pom.xml");
  if (!build) return null;
  const hit = JVM.find(([re]) => re.test(build));
  if (!hit) return null;
  const [, label, task, goal, port, env] = hit;
  if (gradleFile) {
    const gradle = has(c, c.win ? "gradlew.bat" : "gradlew") ? (c.win ? "gradlew.bat" : "./gradlew") : "gradle";
    return { id: "gradle", label: `${label} (Gradle)`, command: `${gradle} ${task}`, port, env };
  }
  const mvn = has(c, c.win ? "mvnw.cmd" : "mvnw") ? (c.win ? "mvnw.cmd" : "./mvnw") : "mvn";
  return { id: "maven", label: `${label} (Maven)`, command: `${mvn} ${goal}`, port, env };
};

const DOTNET_PROJECT = /\.(cs|fs|vb)proj$/;
const DOTNET_WEB = /Microsoft\.NET\.Sdk\.(Web|BlazorWebAssembly|Razor)|Microsoft\.AspNetCore/;

const dotnet: Rule = (c) => {
  const projects = c.names.filter((n) => DOTNET_PROJECT.test(n));
  // A solution keeps its projects one or two folders down.
  if (projects.length === 0 && (named(c, /\.sln$/) || has(c, "src"))) {
    for (const top of [...c.names.filter((n) => !n.startsWith(".")).slice(0, 40), ...c.p.list("src").slice(0, 40).map((n) => `src/${n}`)]) {
      for (const n of c.p.list(top)) if (DOTNET_PROJECT.test(n)) projects.push(`${top}/${n}`);
      if (projects.length > 30) break;
    }
  }
  if (projects.length === 0) return null;
  const out: Found[] = [];
  for (const proj of projects) {
    const web = DOTNET_WEB.test(text(c, proj));
    const here = !proj.includes("/");
    out.push({
      id: "dotnet",
      label: web ? "ASP.NET" : ".NET",
      command: web ? (here ? "dotnet watch run" : `dotnet watch run --project ${proj}`) : here ? "dotnet run" : `dotnet run --project ${proj}`,
      port: web ? 5000 : undefined,
      env: web ? { ASPNETCORE_URLS: "http://localhost:$PORT", DOTNET_WATCH_SUPPRESS_LAUNCH_BROWSER: "1" } : {},
      offered: !web || undefined,
    });
  }
  return out.sort((a, b) => Number(!!a.offered) - Number(!!b.offered)).slice(0, 6);
};

// ---- site generators ------------------------------------------------------------------

const zola: Rule = (c) => (/^\s*base_url\s*=/m.test(text(c, "config.toml")) && any(c, "templates", "themes", "content") ? { id: "zola", label: "Zola", command: "zola serve --port $PORT", port: 1111 } : null);

const hugo: Rule = (c) => {
  const own = any(c, "hugo.toml", "hugo.yaml", "hugo.yml", "hugo.json", "config/_default");
  const shared = any(c, "config.toml", "config.yaml", "config.yml", "config.json");
  if (!own && !(shared && has(c, "content") && any(c, "themes", "layouts", "archetypes"))) return null;
  return { id: "hugo", label: "Hugo", command: "hugo server --port $PORT", port: 1313 };
};

// ---- whatever the project says about itself -------------------------------------------

const procfile: Rule = (c) => {
  for (const file of ["Procfile.dev", "Procfile"]) {
    const m = /^web:\s*(.+)$/m.exec(text(c, file));
    if (m) return { id: "procfile", label: file, command: m[1]!.trim().slice(0, 500), detail: `The "web" line of ${file}` };
  }
  return null;
};

const TARGETS = ["dev", "serve", "run", "start"];

const make: Rule = (c) => {
  const out: Found[] = [];
  const makefile = any(c, "Makefile", "makefile", "GNUmakefile");
  if (makefile) {
    const body = text(c, makefile);
    const target = TARGETS.find((t) => new RegExp(`^${t}\\s*:(?!=)`, "m").test(body));
    if (target) out.push({ id: "make", label: "Makefile", command: `make ${target}`, detail: `The "${target}" target of ${makefile}` });
  }
  const just = any(c, "justfile", "Justfile", ".justfile");
  if (just) {
    const body = text(c, just);
    const recipe = TARGETS.find((t) => new RegExp(`^${t}\\b[^\\n:]*:`, "m").test(body));
    if (recipe) out.push({ id: "just", label: "justfile", command: `just ${recipe}`, detail: `The "${recipe}" recipe of ${just}` });
  }
  const task = any(c, "Taskfile.yml", "Taskfile.yaml", "taskfile.yml");
  if (task) {
    const body = text(c, task);
    const name = TARGETS.find((t) => new RegExp(`^\\s{2,4}${t}:\\s*$`, "m").test(body));
    if (name) out.push({ id: "task", label: "Taskfile", command: `task ${name}`, detail: `The "${name}" task of ${task}` });
  }
  return out;
};

const compose: Rule = (c) => {
  const file = any(c, "compose.yaml", "compose.yml", "docker-compose.yml", "docker-compose.yaml");
  // Containers are heavy, and what they start is not ours to stop cleanly: offered, never begun unasked.
  return file ? { id: "compose", label: "Docker Compose", kind: "compose", command: "docker compose up", detail: `${file}. Started only when you choose it`, offered: true } : null;
};

const STATIC_DIRS = ["", "public", "site", "www", "docs", "html", "web", "static", "src"];

const staticSite: Rule = (c) => {
  for (const dir of STATIC_DIRS) {
    if (has(c, join(dir, "index.html"))) return { id: "static", label: "Static site", kind: "static", command: "", cwd: dir, detail: `${dir ? `${dir}/index.html` : "index.html"}, served by CodeCork with live reload` };
  }
  const page = c.names.find((n) => /\.html?$/i.test(n));
  return page ? { id: "static", label: "Static site", kind: "static", command: "", detail: `${page} and the files beside it, served by CodeCork with live reload` } : null;
};

/**
 * The table. Order is preference within one folder. Frameworks that render the pages themselves come first: a
 * Rails or Laravel app often has a package.json too, but its `dev` script only builds assets. Then JavaScript,
 * the other languages, what the project says about itself (Procfile, Makefile), and last plain files.
 */
const RULES: Rule[] = [django, rails, laravel, phoenix, jvm, javascript, deno, streamlit, fastapi, flask, jekyll, sinatra, dotnet, zola, hugo, rust, go, mkdocs, rack, php, procfile, make, staticSite, compose];

/** Every rule id there is, for the tests: each one has a fixture. */
export const RULE_IDS = [...JS.map((r) => r.id), "node", "deno", "django", "streamlit", "fastapi", "flask", "mkdocs", "rails", "jekyll", "sinatra", "rack", "laravel", "php", "go", "trunk", "leptos", "dioxus", "cargo", "phoenix", "gradle", "maven", "dotnet", "zola", "hugo", "procfile", "make", "just", "task", "compose", "static", "nx"];

function context(p: Probe, dir: string, win: boolean): Ctx {
  const here = sub(p, dir);
  const pkg = json<PackageJson>(here.read("package.json"));
  const deps = new Set<string>();
  for (const group of [pkg?.dependencies, pkg?.devDependencies]) if (group && typeof group === "object") for (const name of Object.keys(group)) deps.add(name);
  return { p: here, dir, win, names: here.list(""), pkg, pm: packageManagerOf(p, dir), deps };
}

function plansIn(p: Probe, dir: string, win: boolean): Plan[] {
  const c = context(p, dir, win);
  if (c.names.length === 0) return [];
  const out: Plan[] = [];
  for (const rule of RULES) {
    const found = rule(c);
    for (const f of found ? (Array.isArray(found) ? found : [found]) : []) {
      const plan: Plan = {
        id: f.id ?? "custom",
        label: f.label ?? "",
        kind: f.kind ?? "command",
        cwd: join(dir, f.cwd ?? ""),
        command: f.command,
        install: f.install ?? "",
        installIf: f.installIf ?? [],
        port: f.port,
        url: f.kind === "static" ? "" : LOCAL,
        env: f.env ?? {},
        detail: f.detail,
        offered: f.offered || undefined,
      };
      // Two rules that arrive at the same command are one way to run it; the more specific name stays.
      if (!out.some((o) => o.kind === plan.kind && o.cwd === plan.cwd && o.command === plan.command)) out.push(plan);
    }
  }
  // A page to open beside real tooling is somebody's template or build output, not the app.
  const tooled = out.some((o) => o.kind === "command" && !o.offered);
  return tooled ? out.map((o) => (o.kind === "static" ? { ...o, offered: true } : o)) : out;
}

// ---- monorepos ------------------------------------------------------------------------

const APP_GROUPS = ["apps", "packages", "examples", "services", "sites"];
const APP_NAMES = ["web", "app", "frontend", "client", "site", "www", "website", "docs", "ui", "backend", "server", "api"];
const MAX_FOLDERS = 80;

/** A workspace entry as a folder inside the project, or null when it points anywhere else. */
function inside(entry: unknown): string | null {
  if (typeof entry !== "string" || entry.startsWith("!")) return null;
  const clean = entry.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  // The list comes from the repository: it does not get to send the look outside the project.
  if (!clean || clean.startsWith("/") || /^[a-z]:/i.test(clean) || clean.split("/").includes("..")) return null;
  return clean;
}

/** The folders that may each hold an app, from the workspace settings and the usual layouts. */
export function workspaceFolders(p: Probe): string[] {
  const patterns: string[] = [];
  const pkg = json<PackageJson>(p.read("package.json"));
  const ws = pkg?.workspaces;
  const listed = Array.isArray(ws) ? ws : ws && typeof ws === "object" && Array.isArray((ws as { packages?: unknown }).packages) ? (ws as { packages: unknown[] }).packages : [];
  for (const entry of listed) patterns.push(String(entry));
  const pnpm = p.read("pnpm-workspace.yaml") ?? "";
  const block = /^packages:\s*\n((?:[ \t]+-[^\n]*\n?|[ \t]*#[^\n]*\n?|\s*\n)*)/m.exec(pnpm);
  for (const m of (block?.[1] ?? "").matchAll(/^[ \t]+-\s*["']?([^"'\n#]+?)["']?\s*(?:#.*)?$/gm)) patterns.push(m[1]!);
  const lerna = json<{ packages?: unknown }>(p.read("lerna.json"))?.packages;
  if (Array.isArray(lerna)) for (const entry of lerna) patterns.push(String(entry));
  for (const group of APP_GROUPS) patterns.push(`${group}/*`);
  patterns.push(...APP_NAMES);

  const out: string[] = [];
  const add = (dir: string): void => {
    if (out.length < MAX_FOLDERS && !out.includes(dir) && !/(^|\/)(node_modules|\.git|dist|build|out|target|vendor)(\/|$)/.test(dir)) out.push(dir);
  };
  for (const pattern of patterns) {
    const clean = inside(pattern);
    if (!clean) continue;
    const star = clean.indexOf("*");
    if (star < 0) {
      if (p.list(clean).length) add(clean);
      continue;
    }
    // "apps/*" and "apps/**": one level is where apps live; deeper patterns are libraries.
    const base = clean.slice(0, star).replace(/\/+$/, "");
    if (base.includes("*")) continue;
    for (const name of p.list(base)) if (!name.startsWith(".") && p.list(join(base, name)).length) add(join(base, name));
  }
  return out;
}

/** An Nx app that has no package.json of its own: it is started from the top by name. */
function nxPlans(p: Probe, folders: string[]): Plan[] {
  if (!p.has("nx.json")) return [];
  const pm = packageManagerOf(p);
  const out: Plan[] = [];
  for (const dir of folders) {
    if (p.has(join(dir, "package.json"))) continue;
    const project = json<{ name?: unknown; targets?: Record<string, unknown> }>(p.read(join(dir, "project.json")));
    const target = ["dev", "serve", "start"].find((t) => project?.targets && t in project.targets);
    if (!project || !target) continue;
    const name = typeof project.name === "string" && /^[\w@./-]+$/.test(project.name) ? project.name : dir.split("/").pop()!;
    out.push({ id: "nx", label: `Nx: ${name}`, kind: "command", cwd: "", command: runBin(pm, `nx ${target} ${name}`), install: `${pm} install`, installIf: ["node_modules"], url: LOCAL, env: {}, detail: `The "${target}" target in ${dir}/project.json` });
  }
  return out;
}

// ---- what the project is --------------------------------------------------------------

const KINDS: [(p: Probe, names: string[]) => boolean, string][] = [
  [(p) => p.has("pubspec.yaml"), "Flutter/Dart"],
  [(p, n) => n.some((f) => /\.(xcodeproj|xcworkspace)$/.test(f)) || p.has("Package.swift"), "Swift"],
  [(p) => /com\.android\.(application|library)/.test(`${p.read("app/build.gradle") ?? ""}${p.read("app/build.gradle.kts") ?? ""}${p.read("build.gradle") ?? ""}`), "Android"],
  [(p) => p.has("deno.json") || p.has("deno.jsonc"), "Deno"],
  [(p) => p.has("package.json"), "Node.js"],
  [(p, n) => p.has("pyproject.toml") || p.has("setup.py") || p.has("requirements.txt") || p.has("Pipfile") || n.some((f) => f.endsWith(".py")), "Python"],
  [(_p, n) => n.some((f) => f.endsWith(".ipynb")), "Jupyter notebooks"],
  [(p) => p.has("Cargo.toml"), "Rust"],
  [(p) => p.has("go.mod"), "Go"],
  [(p, n) => p.has("Gemfile") || n.some((f) => f.endsWith(".gemspec")), "Ruby"],
  [(p) => p.has("composer.json"), "PHP"],
  [(p) => p.has("mix.exs"), "Elixir"],
  [(p) => p.has("build.gradle.kts"), "Kotlin/JVM (Gradle)"],
  [(p) => p.has("build.gradle"), "JVM (Gradle)"],
  [(p) => p.has("pom.xml"), "Java (Maven)"],
  [(_p, n) => n.some((f) => /\.(sln|csproj|fsproj)$/.test(f)), ".NET"],
  [(p) => p.has("CMakeLists.txt"), "C/C++ (CMake)"],
  [(p) => p.has("Makefile"), "Makefile"],
  [(p) => p.has("Dockerfile"), "Docker"],
];

/** Plans that say how the project is started but not what it is made of. */
const NOT_A_STACK = new Set(["node", "procfile", "make", "just", "task", "compose"]);

function stackOf(p: Probe, plans: Plan[], best: Plan | null, pick: boolean): string {
  const names = p.list("");
  const kinds = KINDS.filter(([test]) => test(p, names)).map(([, label]) => label);
  const pm = p.has("package.json") ? packageManagerOf(p) : null;
  const bits: string[] = [];
  if (pick) {
    // Several apps: each one named with where it lives.
    const seen = new Set<string>();
    for (const x of plans) {
      if (x.offered || seen.has(x.cwd)) continue;
      seen.add(x.cwd);
      bits.push(`${x.label} ${x.cwd ? `in ${x.cwd}` : "at the top"}`);
    }
    return `several apps (${bits.slice(0, 6).join("; ")})`;
  }
  if (best?.kind === "static") bits.push("plain HTML, CSS and JavaScript (no build step)");
  else if (best && !NOT_A_STACK.has(best.id)) bits.push(best.label);
  for (const k of kinds) if (!bits.some((b) => b.includes(k.split(" ")[0]!))) bits.push(k === "Node.js" && pm ? `Node.js (${pm})` : k);
  return bits.slice(0, 4).join(", ");
}

// ---- the whole project ----------------------------------------------------------------

/** Looks a project over and says what could be run. `platform` decides names like `gradlew.bat`. */
export function detect(p: Probe, platform: string = process.platform): Detection {
  const win = platform === "win32";
  const top = plansIn(p, "", win);
  const folders = workspaceFolders(p);
  // A folder the top already runs something out of (`uvicorn app.main:api`, `go run ./cmd/server`), or that is a
  // Python package, is part of that app and not another one.
  const partOfTop = (dir: string): boolean => {
    const asPath = dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const used = new RegExp(`(^|[\\s"'=:])(\\./)?(${asPath}/|${asPath.replace(/\//g, "\\.")}[.:])`);
    return p.has(join(dir, "__init__.py")) || top.some((t) => !t.offered && used.test(t.command));
  };
  const apps = folders.filter((dir) => !partOfTop(dir)).flatMap((dir) => plansIn(p, dir, win));
  const plans: Plan[] = [];
  for (const plan of [...top, ...nxPlans(p, folders), ...apps]) {
    if (plans.some((o) => o.kind === plan.kind && o.cwd === plan.cwd && o.command === plan.command)) continue;
    // Examples are there to be tried one at a time, and a page beside real tooling is build output or a
    // template: both stay choices, neither is a reason to ask which app this is.
    const aside = /^examples\//.test(plan.cwd) || (plan.kind === "static" && plan.cwd !== "" && [...top, ...apps].some((o) => o.kind === "command" && !o.offered));
    plans.push(aside ? { ...plan, offered: true } : plan);
  }

  const real = plans.filter((x) => !x.offered);
  // Each folder with something to run is one app; an Nx app is named in its command instead.
  const places = new Set(real.map((x) => `${x.cwd}\n${x.id === "nx" ? x.command : ""}`));
  const pick = places.size > 1;
  const best = pick ? null : (real[0] ?? null);
  return { plans, best, pick, stack: stackOf(p, plans, best, pick) };
}

/** A sentence for the agent about what it is working in. */
export function stackNote(d: Detection, running: { command: string; cwd: string; kind: PlanKind | "own" | "none" } | null): string {
  const out: string[] = [];
  if (d.stack) out.push(`Detected stack: ${d.stack}. Follow this project's own conventions and tools; do not assume any other framework.`);
  if (!running || running.kind === "none") out.push("This project has no live preview (it is not something a browser can show, or no run command is set). The user follows your work in the chat and the files, so say plainly what you changed and how to try it.");
  else if (running.kind === "static") out.push(`The preview is the folder ${running.cwd || "itself"} served as plain files; it reloads when a file is saved.`);
  else if (running.kind === "own") out.push("The preview shows a server the user runs themselves.");
  else out.push(`The preview is started with \`${running.command}\`${running.cwd ? ` in ${running.cwd}` : ""}; CodeCork runs it.`);
  return out.join("\n");
}
