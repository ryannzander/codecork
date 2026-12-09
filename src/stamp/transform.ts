/**
 * Stamps JSX elements with their source location so the overlay can map a
 * DOM node back to code. Pure: no Node or bundler APIs, so it runs in the
 * loader and in tests alike.
 *
 *   <h1 className="x">      ->  <h1 data-src="app/page.tsx:12:7" className="x">
 *   <Button>Go</Button>     ->  <Button data-src-use="app/page.tsx:14:9">Go</Button>
 *
 * Host elements get `data-src` (where the tag is written). Components get
 * `data-src-use` (where the component is used); it reaches the DOM only when
 * the component spreads its props onto a host element, which is what makes
 * "change this button's text" resolvable to the page instead of button.tsx.
 */
import { parse, type ParserPlugin } from "@babel/parser";
import MagicString from "magic-string";

export const SRC_ATTR = "data-src";
export const USE_ATTR = "data-src-use";

/** Tags that never render a box, or that React treats specially in <head>. */
const SKIP_HOST = new Set(["html", "head", "meta", "link", "script", "style", "title", "base", "noscript"]);

/** Components that reject or ignore unknown props. */
const SKIP_COMPONENT = new Set([
  "Fragment",
  "Suspense",
  "StrictMode",
  "Profiler",
  "Activity",
  "ViewTransition",
]);

/** Renderers whose lowercase tags are not DOM elements. */
const NON_DOM_RENDERER = /@react-three\/|@react-pdf\/|react-native|["']ink["']/;

export interface StampResult {
  code: string;
  map: ReturnType<MagicString["generateMap"]> | null;
  count: number;
}

export interface StampOptions {
  /** Path written into the attribute; forward slashes, relative to the project root. */
  file: string;
  /** Absolute path, used only as the source name in the source map. */
  sourcePath?: string;
  /** Stamp component usages with `data-src-use`. Default true. */
  components?: boolean;
  sourceMap?: boolean;
}

interface Node {
  type: string;
  start: number;
  end: number;
  loc: { start: { line: number; column: number } };
  [key: string]: unknown;
}

export function stamp(code: string, opts: StampOptions): StampResult | null {
  // Cheap exits first: this runs on every module the bundler compiles.
  if (!/<[A-Za-z]/.test(code)) return null;
  if (code.includes("codecork-ignore")) return null;
  if (NON_DOM_RENDERER.test(code)) return null;

  const ts = /\.[cm]?tsx?$/.test(opts.file);
  const plugins: ParserPlugin[] = ts ? ["typescript", "jsx"] : ["jsx"];
  let ast: unknown;
  try {
    ast = parse(code, { sourceType: "module", plugins, errorRecovery: true, allowReturnOutsideFunction: true });
  } catch {
    // Not ours to report: the real compiler will raise the syntax error.
    return null;
  }

  const out = new MagicString(code);
  let count = 0;

  visit(ast as Node, (node) => {
    if (node.type !== "JSXOpeningElement") return;
    const name = node.name as Node;
    const attr = attributeFor(name, opts.components !== false);
    if (!attr) return;
    const attrs = (node.attributes as Node[]) ?? [];
    if (attrs.some((a) => a.type === "JSXAttribute" && (a.name as { name?: string }).name === attr)) return;

    // After the tag name and any type arguments: <Select<Option> ...>
    const typeArgs = (node.typeArguments ?? node.typeParameters) as Node | undefined;
    const at = typeArgs ? typeArgs.end : name.end;
    const { line, column } = node.loc.start;
    out.appendLeft(at, ` ${attr}="${opts.file}:${line}:${column + 1}"`);
    count++;
  });

  if (count === 0) return null;
  return {
    code: out.toString(),
    map: opts.sourceMap === false ? null : out.generateMap({ hires: true, source: opts.sourcePath ?? opts.file, includeContent: true }),
    count,
  };
}

function attributeFor(name: Node, components: boolean): string | null {
  if (name.type === "JSXIdentifier") {
    const id = name.name as string;
    if (/^[a-z]/.test(id)) return SKIP_HOST.has(id) ? null : SRC_ATTR;
    if (!components || SKIP_COMPONENT.has(id)) return null;
    return USE_ATTR;
  }
  if (name.type === "JSXMemberExpression") {
    if (!components) return null;
    const prop = (name.property as { name: string }).name;
    // <Ctx.Provider>, <React.Fragment> and friends take no extra props.
    if (prop === "Provider" || prop === "Consumer" || SKIP_COMPONENT.has(prop)) return null;
    return USE_ATTR;
  }
  return null; // JSXNamespacedName (svg:rect)
}

function visit(node: unknown, fn: (n: Node) => void): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) visit(child, fn);
    return;
  }
  const n = node as Node;
  if (typeof n.type === "string") fn(n);
  for (const key in n) {
    if (key === "loc" || key === "start" || key === "end" || key === "extra" || key === "comments" || key === "tokens") continue;
    const v = n[key];
    if (v && typeof v === "object") visit(v, fn);
  }
}

/** Parses a `file:line:col` stamp. Windows drive letters contain a colon, so split from the right. */
export function parseStamp(value: string): { file: string; line: number; col: number } | null {
  const m = /^(.*):(\d+):(\d+)$/.exec(value);
  if (!m) return null;
  return { file: m[1]!, line: Number(m[2]), col: Number(m[3]) };
}
