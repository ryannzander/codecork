import { describe, expect, it } from "vitest";
import { parseStamp, stamp } from "../../src/stamp/transform";

const run = (code: string, file = "app/page.tsx", components = true): string => stamp(code, { file, components })?.code ?? code;

describe("stamp", () => {
  it("stamps host elements with file:line:col", () => {
    const out = run(`export default function P() {\n  return <h1 className="x">Hi</h1>;\n}`);
    expect(out).toContain(`<h1 data-src="app/page.tsx:2:10" className="x">`);
  });

  it("stamps component usages with data-src-use", () => {
    const out = run(`const a = <Button variant="ghost">Go</Button>;`);
    expect(out).toContain(`<Button data-src-use="app/page.tsx:1:11" variant="ghost">`);
  });

  it("leaves components alone when asked", () => {
    expect(run(`const a = <Button>Go</Button>;`, "a.tsx", false)).not.toContain("data-src");
  });

  it("skips fragments, providers and head tags", () => {
    const out = run(
      `const a = <><Fragment><React.Fragment><Ctx.Provider value={1}><Suspense><html><head><title>t</title></head><body><p/></body></html></Suspense></Ctx.Provider></React.Fragment></Fragment></>;`,
    );
    expect(out.match(/data-src/g)).toHaveLength(2); // body and p
    expect(out).toContain("<body data-src=");
    expect(out).toContain("<p data-src=");
  });

  it("stamps member-expression components and self-closing tags", () => {
    const out = run(`const a = <motion.div layout />;\nconst b = <img src="x" />;`);
    expect(out).toContain(`<motion.div data-src-use="app/page.tsx:1:11" layout />`);
    expect(out).toContain(`<img data-src="app/page.tsx:2:11" src="x" />`);
  });

  it("inserts after type arguments", () => {
    const out = run(`const a = <Select<Option> items={x} />;`);
    expect(out).toContain(`<Select<Option> data-src-use="app/page.tsx:1:11" items={x} />`);
  });

  it("does not stamp twice", () => {
    const once = run(`const a = <div data-src="already" />;`);
    expect(once.match(/data-src/g)).toHaveLength(1);
  });

  it("keeps line numbers stable", () => {
    const code = `function A() {\n  return (\n    <div>\n      <span>a</span>\n    </div>\n  );\n}`;
    expect(run(code).split("\n")).toHaveLength(code.split("\n").length);
  });

  it("handles plain .jsx and bails on TypeScript-free generics", () => {
    expect(run(`export const A = () => <a href="/">x</a>;`, "a.jsx")).toContain(`data-src="a.jsx:1:24"`);
  });

  it("returns null when there is nothing to do", () => {
    expect(stamp(`export const x = 1 < 2;`, { file: "a.ts" })).toBeNull();
    expect(stamp(`// codecork-ignore\nconst a = <div/>;`, { file: "a.tsx" })).toBeNull();
    expect(stamp(`import { Canvas } from "@react-three/fiber";\nconst a = <mesh/>;`, { file: "a.tsx" })).toBeNull();
    expect(stamp(`const a = <div`, { file: "broken.tsx" })?.code ?? null).toBeNull();
  });

  it("produces a source map", () => {
    const res = stamp(`const a = <div/>;`, { file: "a.tsx", sourcePath: "/abs/a.tsx" });
    expect(res?.map?.sources).toEqual(["/abs/a.tsx"]);
  });
});

describe("parseStamp", () => {
  it("splits from the right so Windows drive letters survive", () => {
    expect(parseStamp("app/page.tsx:12:7")).toEqual({ file: "app/page.tsx", line: 12, col: 7 });
    expect(parseStamp("C:/proj/app/page.tsx:3:1")).toEqual({ file: "C:/proj/app/page.tsx", line: 3, col: 1 });
    expect(parseStamp("nope")).toBeNull();
  });
});
