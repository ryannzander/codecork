/**
 * Webpack-compatible loader (also run by Turbopack) around `stamp`.
 * Bundled to dist/stamp/loader.cjs so it has no runtime dependencies.
 */
import * as path from "node:path";
import { stamp } from "./transform";

interface LoaderContext {
  resourcePath: string;
  rootContext?: string;
  getOptions?: () => { root?: string; components?: boolean };
  callback: (err: Error | null, code?: string, map?: unknown) => void;
  cacheable?: (flag: boolean) => void;
}

export default function codecorkStampLoader(this: LoaderContext, source: string, inputMap?: unknown): void {
  this.cacheable?.(true);
  const file = this.resourcePath;
  if (file.includes("node_modules") || file.includes(`${path.sep}.next${path.sep}`)) {
    this.callback(null, source, inputMap);
    return;
  }
  const options = this.getOptions?.() ?? {};
  const root = options.root ?? this.rootContext ?? process.cwd();
  const rel = path.relative(root, file).split(path.sep).join("/");
  if (rel.startsWith("..")) {
    this.callback(null, source, inputMap);
    return;
  }
  const result = stamp(source, { file: rel, sourcePath: file, components: options.components });
  if (!result) {
    this.callback(null, source, inputMap);
    return;
  }
  // An earlier loader's map is rare for first-party source; keep ours simple.
  this.callback(null, result.code, inputMap ? inputMap : result.map);
}
