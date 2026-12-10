/**
 * Loaded into `next dev` through NODE_OPTIONS=--require. Adds the stamp
 * loader to the dev config in memory, so the app's next.config is never
 * edited and production builds are untouched.
 *
 * It does nothing in any other process: the hook only acts when Next's own
 * config loader is required, and only for the development phase.
 */
import Module from "node:module";
import * as path from "node:path";

type LoadConfig = (phase: string, dir: string, opts?: unknown) => Promise<NextConfig>;
interface NextConfig {
  devIndicators?: unknown;
  turbopack?: { rules?: Record<string, unknown> };
  webpack?: ((config: WebpackConfig, ctx: { dev: boolean }) => WebpackConfig) | null;
}
interface WebpackConfig {
  module: { rules: unknown[] };
}

const LOADER = path.join(__dirname, "loader.cjs");
const DEV_PHASE = "phase-development-server";
const done = new WeakSet<object>();
const wrapped = new WeakMap<object, object>();

export function applyStamping(config: NextConfig, dir: string): NextConfig {
  if (done.has(config)) return config;
  done.add(config);
  // Next's floating dev badge has no place in a preview the user draws on.
  if (process.env.CODECORK_DEV_INDICATORS !== "1") config.devIndicators = false;
  const use = { loader: LOADER, options: { root: dir, components: process.env.CODECORK_STAMP_COMPONENTS !== "0" } };

  // Turbopack (default bundler from Next 16).
  const turbopack = (config.turbopack ??= {});
  const rules = (turbopack.rules ??= {});
  for (const glob of ["*.tsx", "*.jsx"]) {
    const existing = rules[glob] as { loaders?: unknown[] } | unknown[] | undefined;
    if (Array.isArray(existing)) rules[glob] = [...existing, use];
    else if (existing && Array.isArray(existing.loaders)) rules[glob] = { ...existing, loaders: [...existing.loaders, use] };
    else rules[glob] = { loaders: [use] };
  }

  // Webpack (`next dev --webpack`).
  const userWebpack = config.webpack;
  config.webpack = (wp, ctx) => {
    const out = typeof userWebpack === "function" ? userWebpack(wp, ctx) : wp;
    if (ctx.dev) {
      out.module.rules.unshift({ test: /\.(tsx|jsx)$/, exclude: /node_modules/, enforce: "pre", use: [use] });
    }
    return out;
  };
  return config;
}

function install(): void {
  if (process.env.CODECORK_STAMP === "0") return;
  const mod = Module as unknown as {
    _load: (request: string, parent: { filename?: string } | undefined, isMain: boolean) => unknown;
    _resolveFilename: (request: string, parent: unknown) => string;
  };
  const load = mod._load;
  mod._load = function (request, parent, isMain) {
    const exports = load.call(this, request, parent, isMain);
    // Fast reject: only `./config`-like requests from inside next/dist.
    if (typeof request !== "string" || !request.endsWith("config") || !exports || typeof exports !== "object") return exports;
    const from = parent?.filename ?? "";
    if (!/[\\/]next[\\/]dist[\\/]/.test(from) && request !== "next/dist/server/config") return exports;
    let file: string;
    try {
      file = mod._resolveFilename(request, parent);
    } catch {
      return exports;
    }
    if (!/[\\/]next[\\/]dist[\\/]server[\\/]config\.js$/.test(file)) return exports;

    let proxy = wrapped.get(exports as object);
    if (!proxy) {
      const original = (exports as { default: LoadConfig }).default;
      const patched: LoadConfig = async (phase, dir, opts) => {
        const config = await original(phase, dir, opts);
        try {
          return phase === DEV_PHASE ? applyStamping(config, dir) : config;
        } catch {
          return config;
        }
      };
      // The module's exports are getter-only, so substitute through a proxy.
      proxy = new Proxy(exports as object, {
        get: (target, prop, receiver) => (prop === "default" ? patched : Reflect.get(target, prop, receiver)),
      });
      wrapped.set(exports as object, proxy);
    }
    return proxy;
  };
}

install();
