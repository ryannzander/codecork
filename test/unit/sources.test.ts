/**
 * What the overlay reads from a page's framework about where an element was written. The page objects here are
 * stand-ins with the same shape the frameworks leave behind in a dev build (the shapes were read from real
 * pages; see the README for which). The map lookup uses a real map made by Vite for a small React component.
 */
import { afterEach, describe, expect, it } from "vitest";
import { findSource, isStamp, keepAstroMarks, lookup, original, userFrame } from "../../src/overlay/sources";
import { fc } from "../fixtures/prop";

/** As much of an element as the lookups use. */
class El {
  parentElement: El | null;
  constructor(
    readonly attrs: Record<string, string> = {},
    parent: El | null = null,
    extra: Record<string, unknown> = {},
  ) {
    this.parentElement = parent;
    Object.assign(this, extra);
  }
  get parentNode(): El | null {
    return this.parentElement;
  }
  hasAttribute(name: string): boolean {
    return name in this.attrs;
  }
  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null;
  }
  closest(selector: string): El | null {
    const attr = /^\[([\w-]+)\]$/.exec(selector)?.[1];
    for (let n: El | null = this; n && attr; n = n.parentElement) if (n.hasAttribute(attr)) return n;
    return null;
  }
}
const find = (el: El): ReturnType<typeof findSource> => findSource(el as unknown as Element);

const globals = globalThis as Record<string, unknown>;
afterEach(() => {
  delete globals.window;
  delete globals.location;
  delete globals.fetch_;
});

describe("isStamp", () => {
  it("knows a CodeCork stamp from the other things pages keep in data-src", () => {
    expect(isStamp("app/page.tsx:12:5")).toBe(true);
    expect(isStamp("index.html:1:1")).toBe(true);
    expect(isStamp("src/a b/C.jsx:3:14")).toBe(true);
    // Lazy image loaders use the same attribute for addresses.
    for (const not of ["https://cdn.example/a.png", "//cdn.example/a.png:1:2", "/img/hero.jpg", "hero.jpg", "data:image/png;base64,AAAA", "a.tsx:1", "a.tsx:x:1", ":1:1", "a.tsx:1:1:1", "http://x/y.js:1:2", "", null, undefined, `${"a".repeat(600)}:1:1`]) {
      expect(isStamp(not), String(not)).toBe(false);
    }
  });
});

describe("userFrame", () => {
  it("skips React's own frames and takes the one where the JSX was written", () => {
    // The shape of the stack React 19 keeps on a dev fiber (`_debugStack`), as Chrome prints it.
    const chrome = [
      "Error: react-stack-top-frame",
      "    at exports.jsxDEV (http://localhost:5173/node_modules/.vite/deps/react_jsx-dev-runtime.js?v=1a2b3c4d:247:22)",
      "    at App (http://localhost:5173/src/App.jsx:20:21)",
      "    at react_stack_bottom_frame (http://localhost:5173/node_modules/.vite/deps/react-dom_client.js?v=1a2b3c4d:18509:20)",
      "    at renderWithHooks (http://localhost:5173/node_modules/.vite/deps/react-dom_client.js?v=1a2b3c4d:5654:24)",
    ].join("\n");
    expect(userFrame(chrome)).toEqual({ url: "http://localhost:5173/src/App.jsx", line: 20, col: 21 });
    expect(userFrame({ stack: chrome })).toEqual({ url: "http://localhost:5173/src/App.jsx", line: 20, col: 21 });
    // Firefox and Safari write frames the other way round.
    const firefox = ["jsxDEV@http://localhost:5173/node_modules/.vite/deps/react_jsx-dev-runtime.js?v=1:247:22", "App@http://localhost:5173/src/App.jsx?t=17:20:21", "react_stack_bottom_frame@http://localhost:5173/node_modules/.vite/deps/react-dom_client.js:18509:20"].join("\n");
    expect(userFrame(firefox)).toEqual({ url: "http://localhost:5173/src/App.jsx?t=17", line: 20, col: 21 });
    // A file whose name ends in "jsx" is still the user's.
    expect(userFrame("Error\n    at Card (http://localhost:3000/src/jsx/Card.jsx:9:3)")).toEqual({ url: "http://localhost:3000/src/jsx/Card.jsx", line: 9, col: 3 });
    expect(userFrame("Error\n    at Page (webpack-internal:///./app/page.tsx:14:88)")).toEqual({ url: "webpack-internal:///./app/page.tsx", line: 14, col: 88 });
  });

  it("answers null for anything that is not such a stack, without throwing", () => {
    for (const not of [undefined, null, 5, {}, { stack: 5 }, "", "Error: x", "    at <anonymous>:1:1", "    at App (javascript:alert(1):1:1)", "    at eval (eval at <anonymous> (http://localhost/a.js:1:1), <anonymous>:1:1)"]) {
      expect(userFrame(not), String(not)).toBeNull();
    }
    fc.assert(fc.property(fc.anything(), (x) => (userFrame(x), true)));
  });
});

// Made by Vite 6 with @vitejs/plugin-react for this component (the h1 is on line 6, column 7):
//   1 import { useState } from "react";
//   3 export default function App() {
//   6       <h1 className="title">Hello React</h1>
//   7       <Card title="Shared card" />
// In the code as served, the h1 is created on line 20, column 21 and the Card on line 28, column 5 (counted from 1).
const MAPPINGS =
  "AAKM;;;;;;;;;;;;;;;;AALN,SAASA,YAAY;AAEd,gBAASC,MAAM;AACpB,SACE,uBAAC,UACC;AAAA,2BAAC,QAAG,WAAU,YAAW,8BAAzB;AAAA;AAAA;AAAA;AAAA,WAAuC;AAAA,IACvC,uBAAC,QAAK,OAAM,gBAAZ;AAAA;AAAA;AAAA;AAAA,WAAyB;AAAA,OAF3B;AAAA;AAAA;AAAA;AAAA,SAGA;AAEJ;AAACC,KAPeD;AAAG,IAAAC;AAAA,aAAAA,IAAA";

describe("lookup", () => {
  it("turns a place in the served code back into the place it was written", () => {
    expect(lookup(MAPPINGS, 19, 20)).toEqual({ source: 0, line: 5, col: 6 });
    // Anywhere before the first mapping of a line, or after its last, still answers with the nearest one.
    expect(lookup(MAPPINGS, 0, 0)).toEqual({ source: 0, line: 5, col: 6 });
    expect(lookup(MAPPINGS, 19, 0)?.line).toBe(5);
    expect(lookup(MAPPINGS, 19, 9999)?.source).toBe(0);
  });

  it("answers null for a line that maps to nothing, a line past the end, and text that is not a map", () => {
    expect(lookup(MAPPINGS, 5, 0)).toBeNull();
    expect(lookup(MAPPINGS, 4000, 0)).toBeNull();
    expect(lookup("", 0, 0)).toBeNull();
    expect(lookup("!!!", 0, 0)).toBeNull();
    expect(lookup("AAAA,é", 0, 9)).toBeNull();
  });

  it("never throws or hangs, whatever the map says", () => {
    const chars = fc.constantFrom(..."ABCDgkqz0189+/;,;,;, =é".split(""));
    fc.assert(
      fc.property(fc.array(chars, { maxLength: 200 }), fc.integer({ min: -5, max: 50 }), fc.integer({ min: -5, max: 500 }), (parts, line, col) => {
        const hit = lookup(parts.join(""), line, col);
        return hit === null || (Number.isInteger(hit.line) && Number.isInteger(hit.col) && Number.isInteger(hit.source));
      }),
      { numRuns: 500 },
    );
  });
});

/** A dev server for `original` to fetch from: address → body. */
function serve(pages: Record<string, string>, origin = "http://localhost:5173"): string[] {
  const asked: string[] = [];
  globals.location = { href: `${origin}/`, origin };
  const real = globalThis.fetch;
  globals.fetch_ = real;
  globalThis.fetch = (async (input: string | URL) => {
    const url = String(input);
    asked.push(url);
    const body = pages[url];
    if (body === undefined) throw new Error("not found");
    return { text: async () => body, json: async () => JSON.parse(body) as unknown };
  }) as typeof fetch;
  return asked;
}
afterEach(() => {
  if (globals.fetch_) globalThis.fetch = globals.fetch_ as typeof fetch;
});

describe("original", () => {
  const map = (extra: Record<string, unknown> = {}): string => JSON.stringify({ version: 3, sources: ["App.jsx"], mappings: MAPPINGS, ...extra });
  const inline = (json: string): string => `//# sourceMappingURL=data:application/json;base64,${Buffer.from(json).toString("base64")}`;

  it("reads the map a served module carries, even with more code after it", async () => {
    // Vite appends its hot-reload lines after the map comment.
    serve({ "http://localhost:5173/src/App.jsx": `code();\n${inline(map())}\nimport.meta.hot.accept();\n` });
    expect(await original("http://localhost:5173/src/App.jsx", 20, 21)).toEqual({ file: "/src/App.jsx", line: 6, col: 7 });
  });

  it("reads a map kept beside the script, and resolves its sources against the script", async () => {
    const asked = serve({
      "http://localhost:5173/assets/app.js": `code();\n//# sourceMappingURL=app.js.map`,
      "http://localhost:5173/assets/app.js.map": map({ sources: ["../src/App.jsx"] }),
    });
    expect(await original("http://localhost:5173/assets/app.js", 20, 21)).toEqual({ file: "/src/App.jsx", line: 6, col: 7 });
    // Asked for once: a second lookup in the same script reuses it.
    await original("http://localhost:5173/assets/app.js", 28, 5);
    expect(asked.filter((u) => u.endsWith(".map"))).toHaveLength(1);
  });

  it("keeps a source the map names in full, and honours sourceRoot and sections", async () => {
    serve({
      "http://localhost:5173/a.js": inline(map({ sources: ["webpack://app/./src/App.jsx"] })),
      "http://localhost:5173/b.js": inline(map({ sourceRoot: "/project/src" })),
      "http://localhost:5173/c.js": inline(JSON.stringify({ version: 3, sections: [{ offset: { line: 0, column: 0 }, map: { sources: ["first.js"], mappings: "AAAA" } }, { offset: { line: 100, column: 0 }, map: JSON.parse(map()) as unknown }] })),
    });
    expect((await original("http://localhost:5173/a.js", 20, 21))?.file).toBe("webpack://app/./src/App.jsx");
    expect((await original("http://localhost:5173/b.js", 20, 21))?.file).toBe("/project/src/App.jsx");
    expect(await original("http://localhost:5173/c.js", 120, 21)).toEqual({ file: "/App.jsx", line: 6, col: 7 });
  });

  it("asks nothing of another site, and answers null when there is no map to read", async () => {
    const asked = serve({ "http://localhost:5173/plain.js": "code();", "http://localhost:5173/far.js": "//# sourceMappingURL=https://evil.example/far.js.map", "http://localhost:5173/bad.js": "//# sourceMappingURL=data:application/json;base64,!!!" });
    expect(await original("https://evil.example/x.js", 1, 1)).toBeNull();
    expect(await original("http://localhost:5173/plain.js", 1, 1)).toBeNull();
    expect(await original("http://localhost:5173/far.js", 1, 1)).toBeNull();
    expect(await original("http://localhost:5173/bad.js", 1, 1)).toBeNull();
    expect(await original("http://localhost:5173/missing.js", 1, 1)).toBeNull();
    expect(asked.some((u) => u.includes("evil.example"))).toBe(false);
  });
});

describe("findSource", () => {
  it("says nothing about an element no framework marked", () => {
    const el = new El({ class: "plain" }, new El());
    expect(find(el).hints).toEqual([]);
  });

  it("reads Astro's marks, from the element or the nearest marked one around it", () => {
    const section = new El({ "data-astro-source-file": "/home/me/site/src/pages/index.astro", "data-astro-source-loc": "9:28" });
    expect(find(section).hints).toEqual([{ by: "astro", file: "/home/me/site/src/pages/index.astro", line: 9, col: 28 }]);
    // An element a client-side component made, inside a marked one.
    expect(find(new El({}, section)).hints).toEqual([{ by: "astro", file: "/home/me/site/src/pages/index.astro", line: 9, col: 28, outer: true }]);
  });

  it("still knows Astro's marks after Astro's own toolbar has taken them off the page", () => {
    // Seen on a real Astro 5 page: the marks are in the HTML, and gone from the elements a moment after load.
    let heard: (records: unknown[]) => void = () => {};
    let asked: unknown;
    globals.MutationObserver = class {
      constructor(fn: (records: unknown[]) => void) {
        heard = fn;
      }
      observe(_root: unknown, options: unknown): void {
        asked = options;
      }
    };
    try {
      keepAstroMarks({} as Node);
      // Only these two attributes wake it: any other page pays nothing.
      expect(asked).toMatchObject({ attributeFilter: ["data-astro-source-file", "data-astro-source-loc"], attributeOldValue: true, subtree: true });
      const card = new El({ class: "card" });
      const title = new El({ class: "card-title" }, card);
      heard([
        { target: card, attributeName: "data-astro-source-file", oldValue: "/home/me/site/src/components/Card.astro" },
        { target: card, attributeName: "data-astro-source-loc", oldValue: "4:23" },
        { target: title, attributeName: "data-astro-source-file", oldValue: "/home/me/site/src/components/Card.astro" },
        { target: title, attributeName: "data-astro-source-loc", oldValue: "5:25" },
      ]);
      expect(find(title).hints).toEqual([{ by: "astro", file: "/home/me/site/src/components/Card.astro", line: 5, col: 25 }]);
      expect(find(new El({}, card)).hints).toEqual([{ by: "astro", file: "/home/me/site/src/components/Card.astro", line: 4, col: 23, outer: true }]);
      // A mark that only changed is read from the element itself, and an over-long one is not kept.
      const page = new El({ "data-astro-source-file": "/home/me/site/src/pages/b.astro", "data-astro-source-loc": "2:3" });
      heard([{ target: page, attributeName: "data-astro-source-file", oldValue: "/home/me/site/src/pages/a.astro" }]);
      expect(find(page).hints).toEqual([{ by: "astro", file: "/home/me/site/src/pages/b.astro", line: 2, col: 3 }]);
      const long = new El();
      heard([{ target: long, attributeName: "data-astro-source-file", oldValue: "x".repeat(700) }, { target: long, attributeName: null, oldValue: "y" }]);
      expect(find(long).hints).toEqual([]);
    } finally {
      delete globals.MutationObserver;
    }
  });

  it("reads the attributes that inspector plugins add", () => {
    expect(find(new El({ "data-v-inspector": "src/components/Card.vue:12:5" })).hints).toEqual([{ by: "vue", file: "src/components/Card.vue", line: 12, col: 5 }]);
    expect(find(new El({ "data-qwik-inspector": "routes/index.tsx:8:7" })).hints).toEqual([{ by: "qwik", file: "routes/index.tsx", line: 8, col: 7 }]);
    expect(find(new El({ "data-source-loc": "src/App.tsx:4:10" })).hints).toEqual([{ by: "solid", file: "src/App.tsx", line: 4, col: 10 }]);
    // A drive letter is part of the file, not a line number.
    expect(find(new El({ "data-insp-path": "C:\\work\\app\\src\\App.tsx:14:9:div" })).hints).toEqual([{ by: "inspector", file: "C:\\work\\app\\src\\App.tsx", line: 14, col: 9 }]);
    expect(find(new El({ "data-inspector-relative-path": "src/App.tsx", "data-inspector-line": "7", "data-inspector-column": "4" })).hints).toEqual([{ by: "inspector", file: "src/App.tsx", line: 7, col: 4 }]);
    expect(find(new El({ "data-component-path": "src/Hero.tsx", "data-component-line": "22" })).hints).toEqual([{ by: "inspector", file: "src/Hero.tsx", line: 22, col: undefined }]);
    expect(find(new El({ "data-v-inspector": "not a location" })).hints).toEqual([]);
  });

  it("reads Svelte's record of each element, counting lines the way each version does", () => {
    // Svelte 5: lines from 1, columns from 0.
    expect(find(new El({}, null, { __svelte_meta: { loc: { file: "src/App.svelte", line: 6, column: 2 } } })).hints).toEqual([{ by: "svelte", file: "src/App.svelte", line: 6, col: 3 }]);
    // Svelte 4 also gives `char`, and counts lines from 0.
    expect(find(new El({}, null, { __svelte_meta: { loc: { file: "src/App.svelte", line: 5, column: 2, char: 80 } } })).hints).toEqual([{ by: "svelte", file: "src/App.svelte", line: 6, col: 3 }]);
    const parent = new El({}, null, { __svelte_meta: { loc: { file: "src/Card.svelte", line: 2, column: 0 } } });
    expect(find(new El({}, parent)).hints).toEqual([{ by: "svelte", file: "src/Card.svelte", line: 2, col: 1, outer: true }]);
  });

  it("reads where React 18 recorded the JSX, and where the component around it is used", () => {
    const app = { type: { name: "App" }, _debugSource: { fileName: "/home/me/app/src/main.jsx", lineNumber: 5, columnNumber: 3 }, _debugOwner: null };
    const card = { type: { name: "Card" }, _debugSource: { fileName: "/home/me/app/src/App.jsx", lineNumber: 7, columnNumber: 7 }, _debugOwner: app };
    const fiber = { type: "h2", _debugSource: { fileName: "/home/me/app/src/Card.jsx", lineNumber: 4, columnNumber: 5 }, _debugOwner: card };
    const el = new El({}, null, { __reactFiber$abc123: fiber });
    expect(find(el).hints).toEqual([
      { by: "react", file: "/home/me/app/src/Card.jsx", line: 4, col: 5, names: ["Card", "App"] },
      { by: "react", file: "/home/me/app/src/App.jsx", line: 7, col: 7, usage: true, names: ["Card"] },
    ]);
    // Text typed into an element React made lands in a node of its own: the nearest element with a fiber speaks for it.
    expect(find(new El({}, el)).hints[0]).toMatchObject({ file: "/home/me/app/src/Card.jsx", outer: true });
  });

  it("gives the component names alone when React 19.0 kept nothing else", () => {
    const app = { type: { name: "App" }, _debugOwner: null };
    const card = { type: { displayName: "Fancy(Card)", render: { name: "Card" } }, _debugOwner: app };
    const memo = { type: { type: { name: "Inner" } }, _debugOwner: card };
    const el = new El({}, null, { __reactFiber$x: { type: "h2", _debugOwner: memo } });
    // "Fancy(Card)" is not a plain name, so it is left out; a memo's wrapped function gives its name.
    expect(find(el).hints).toEqual([{ by: "react", names: ["Inner", "App"], outer: true }]);
  });

  it("follows React 19's creation stack through the source map", async () => {
    const mapped = `//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify({ version: 3, sources: ["App.jsx"], mappings: MAPPINGS })).toString("base64")}`;
    serve({ "http://localhost:5173/src/App.jsx": mapped });
    const stack = (line: number, col: number): Error => Object.assign(new Error("react-stack-top-frame"), { stack: `Error: react-stack-top-frame\n    at exports.jsxDEV (http://localhost:5173/node_modules/.vite/deps/react_jsx-dev-runtime.js?v=1:247:22)\n    at App (http://localhost:5173/src/App.jsx:${line}:${col})\n    at react_stack_bottom_frame (http://localhost:5173/node_modules/.vite/deps/react-dom_client.js?v=1:18509:20)` });
    const app = { type: { name: "App" }, _debugStack: new Error("no frames of the user's"), _debugOwner: null };
    const el = new El({}, null, { __reactFiber$x: { type: "h1", _debugStack: stack(20, 21), _debugOwner: app } });
    const found = find(el);
    // Before the map is read there is only the name.
    expect(found.hints).toEqual([{ by: "react", names: ["App"] }]);
    await found.settled;
    expect(found.hints).toEqual([{ by: "react", names: ["App"], file: "/src/App.jsx", line: 6, col: 7 }]);

    // A stack whose script has no map keeps the names and drops the rest.
    serve({ "http://localhost:5173/src/Bare.jsx": "code();" });
    const bare = Object.assign(new Error("x"), { stack: "Error: react-stack-top-frame\n    at Bare (http://localhost:5173/src/Bare.jsx:3:9)" });
    const other = find(new El({}, null, { __reactFiber$y: { type: "h1", _debugStack: bare, _debugOwner: null } }));
    await other.settled;
    expect(other.hints.filter((h) => h.file)).toEqual([]);
  });

  it("finds a Preact element's node in the tree kept on the container", () => {
    const h2 = new El();
    const root = new El();
    h2.parentElement = root;
    function Card(): void {}
    function App(): void {}
    const vH2 = { type: "h2", __e: h2, __k: [], __source: { fileName: "/home/me/app/src/Card.jsx", lineNumber: 4, columnNumber: 7 } };
    const vCard = { type: Card, __e: h2, __k: [vH2] };
    const vApp = { type: App, __e: h2, __k: [null, vCard] };
    Object.assign(root, { __k: { type: function Fragment() {}, __e: h2, __k: [vApp] } });
    expect(find(h2).hints).toEqual([{ by: "preact", file: "/home/me/app/src/Card.jsx", line: 4, col: 7, names: ["Card", "App", "Fragment"] }]);
    // An element Preact did not make, in the same container.
    const stray = new El();
    stray.parentElement = root;
    expect(find(stray).hints).toEqual([]);
  });

  it("reads the component file Vue 3 keeps, and a Vue 2 component's too", () => {
    const app = { type: { __file: "/home/me/app/src/App.vue", __name: "App" }, parent: null };
    const card = { type: { __file: "/home/me/app/src/components/Card.vue", __name: "Card" }, parent: app };
    expect(find(new El({}, null, { __vueParentComponent: card })).hints).toEqual([{ by: "vue", file: "/home/me/app/src/components/Card.vue", names: ["Card", "App"], outer: true }]);
    const rootEl = new El({}, null, { __vue__: { $options: { name: "OldCard", __file: "src/components/OldCard.vue" } } });
    expect(find(new El({}, rootEl)).hints).toEqual([{ by: "vue", file: "src/components/OldCard.vue", names: ["OldCard"], outer: true }]);
  });

  it("asks Angular's dev helpers which components are around the element", () => {
    class _CardComponent {}
    class App {}
    const card = new _CardComponent();
    const app = new App();
    const el = new El();
    globals.window = {
      ng: {
        getComponent: (x: unknown) => (x === el ? null : undefined),
        getOwningComponent: (x: unknown) => (x === el ? card : x === card ? app : null),
      },
    };
    expect(find(el).hints).toEqual([{ by: "angular", names: ["CardComponent", "App"], outer: true }]);
    // A production build has no helpers: nothing is said, and nothing breaks.
    globals.window = {};
    expect(find(el).hints).toEqual([]);
  });

  it("puts up with a page that makes any of this misbehave", async () => {
    const trap = new Proxy(
      {},
      {
        get() {
          throw new Error("hostile getter");
        },
        has() {
          throw new Error("hostile has");
        },
      },
    );
    const loop: Record<string, unknown> = { type: { name: "Loop" } };
    loop._debugOwner = loop;
    globals.window = { ng: { getOwningComponent: () => trap } };
    const cases: Record<string, unknown>[] = [
      { __svelte_meta: trap },
      { __reactFiber$x: trap },
      { __reactFiber$x: { _debugOwner: loop, _debugSource: { fileName: "a".repeat(5000), lineNumber: -4, columnNumber: Number.NaN } } },
      { __reactFiber$x: { _debugSource: { fileName: 7, lineNumber: "1" }, _debugStack: { stack: "x".repeat(1_000_000) } } },
      { __vueParentComponent: trap },
      { __vueParentComponent: { type: { __file: {}, name: "<script>alert(1)</script>" }, parent: 5 } },
      { __vue__: trap },
      { __k: trap },
      { __svelte_meta: { loc: { file: "ok.svelte", line: 1e99, column: -1 } } },
    ];
    for (const extra of cases) {
      const found = find(new El({}, null, extra));
      await found.settled;
      for (const hint of found.hints) {
        expect(typeof hint.by).toBe("string");
        if (hint.file !== undefined) expect(hint.file.length).toBeLessThan(600);
        for (const n of [hint.line, hint.col]) if (n !== undefined) expect(Number.isInteger(n) && n >= 0).toBe(true);
        for (const name of hint.names ?? []) expect(name).toMatch(/^[A-Za-z_$][\w$.]+$/);
        expect((hint.names ?? []).length).toBeLessThanOrEqual(6);
      }
    }
    // A component that names itself as its own owner is walked a bounded number of times.
    expect(find(new El({}, null, { __reactFiber$x: { type: "p", _debugOwner: loop } })).hints).toEqual([{ by: "react", names: ["Loop"], outer: true }]);
  });
});
