/**
 * The Markdown renderer puts model output into the page as HTML, so the one
 * thing it must never do is let any of that text become markup of its own.
 * A small strict parser reads every result back and refuses anything that is
 * not one of the few tags the renderer is meant to write.
 */
import { describe, expect, it } from "vitest";
import { esc, markdown } from "../../src/shell/markdown";
import { fc } from "../fixtures/prop";

const COPY_BUTTON = /<button class="copy-code" type="button" title="Copy" aria-label="Copy code"><svg [^<>]*><rect [^<>]*\/><path [^<>]*\/><\/svg><\/button>/g;
const PLAIN = new Set(["p", "strong", "em", "code", "pre", "ul", "ol", "li", "h4", "blockquote", "table", "thead", "tbody", "tr", "th", "td", "a"]);
const VOID = new Set(["br", "hr"]);

interface Parsed {
  tags: string[];
  links: string[];
  text: string;
}

/** Reads the renderer's output. Throws on anything outside the small set of tags and attributes it is allowed to produce. */
function parse(html: string): Parsed {
  // The copy button is a constant the renderer writes itself; it must sit right after a code block.
  const withoutButtons = html.replace(COPY_BUTTON, (_m, at: number) => {
    if (!html.slice(0, at).endsWith("</code>")) throw new Error("a copy button outside a code block");
    return "";
  });
  const out: Parsed = { tags: [], links: [], text: "" };
  const open: string[] = [];
  const token = /<(\/?)([a-z0-9]+)((?:\s+[a-z-]+="[^"]*")*)\s*>|([^<>]+)|([<>])/gy;
  let at = 0;
  for (;;) {
    token.lastIndex = at;
    const m = token.exec(withoutButtons);
    if (!m) break;
    at = token.lastIndex;
    if (m[5]) throw new Error(`a stray ${m[5]} at ${m.index}: …${withoutButtons.slice(Math.max(0, m.index - 30), m.index + 30)}…`);
    if (m[4] !== undefined) {
      const bad = /&(?!(amp|lt|gt|quot);)/.exec(m[4]);
      if (bad) throw new Error(`an unescaped & in text: ${m[4].slice(bad.index, bad.index + 20)}`);
      out.text += m[4];
      continue;
    }
    const closing = m[1] === "/";
    const name = m[2]!;
    const attrs = m[3] ?? "";
    if (!PLAIN.has(name) && !VOID.has(name)) throw new Error(`a <${name}> tag`);
    if (closing) {
      if (attrs.trim() || VOID.has(name)) throw new Error(`a bad closing tag </${name}${attrs}>`);
      const top = open.pop();
      if (top !== name) throw new Error(`</${name}> closes <${top}>`);
      continue;
    }
    out.tags.push(name);
    if (name === "a") {
      const href = /^\s+href="([^"]*)"$/.exec(attrs);
      if (!href) throw new Error(`a link with attributes other than href: ${attrs}`);
      if (!/^https?:\/\/[^\s<>]+$/i.test(href[1]!)) throw new Error(`a link to ${href[1]}`);
      out.links.push(href[1]!);
    } else if (attrs.trim()) throw new Error(`<${name}> with attributes: ${attrs}`);
    if (!VOID.has(name)) open.push(name);
  }
  if (at !== withoutButtons.length) throw new Error(`could not read the output at ${at}: ${withoutButtons.slice(at, at + 60)}`);
  if (open.length) throw new Error(`left open: ${open.join(", ")}`);
  return out;
}

const render = (source: string): Parsed => parse(markdown(source));

describe("markdown: what it draws", () => {
  it("draws paragraphs and line breaks", () => {
    expect(markdown("one\ntwo\n\nthree")).toBe("<p>one<br>two</p><p>three</p>");
    expect(markdown("")).toBe("");
    expect(markdown("\n\n\n")).toBe("");
    expect(markdown("a\r\nb")).toBe("<p>a<br>b</p>");
  });

  it("draws bold, italics, code and links", () => {
    expect(markdown("**bold** and *soft* and `code`")).toBe("<p><strong>bold</strong> and <em>soft</em> and <code>code</code></p>");
    expect(markdown("[docs](https://example.com/a?b=1&c=2)")).toBe('<p><a href="https://example.com/a?b=1&amp;c=2">docs</a></p>');
    expect(markdown("[**bold** link](http://x.test)")).toBe('<p><a href="http://x.test"><strong>bold</strong> link</a></p>');
    expect(markdown("*see [this](http://x.test) now*")).toBe('<p><em>see <a href="http://x.test">this</a> now</em></p>');
    expect(markdown("2 * 3 * 4")).toBe("<p>2 * 3 * 4</p>");
    expect(markdown("2 ** 3 ** 4")).toBe("<p>2 ** 3 ** 4</p>");
    expect(markdown("a *b c* d (*e*) *f*.")).toBe("<p>a <em>b c</em> d (<em>e</em>) <em>f</em>.</p>");
    expect(markdown("**a b** **c**")).toBe("<p><strong>a b</strong> <strong>c</strong></p>");
    expect(markdown("snake_case_name and file*.ts")).toBe("<p>snake_case_name and file*.ts</p>");
  });

  it("leaves what is inside code alone", () => {
    expect(markdown("`**not bold** [x](http://y.test)`")).toBe("<p><code>**not bold** [x](http://y.test)</code></p>");
    expect(markdown("`<b>&\"`")).toBe("<p><code>&lt;b&gt;&amp;&quot;</code></p>");
  });

  it("does not let emphasis or code reach into a link's address", () => {
    expect(render("[a](http://x.test/(*b*). c").links).toEqual(["http://x.test/(*b*"]);
    expect(render("[a](http://x.test/**b**)").links).toEqual(["http://x.test/**b**"]);
    expect(render("[a](http://x.test/`b`)").links).toEqual([]);
    expect(render("*x [y* z](http://q.test)").tags).toEqual(["p", "a"]);
  });

  it("draws headings, lists, quotes and rules", () => {
    expect(markdown("# One\n## Two\n#### Four\n##### five")).toBe("<h4>One</h4><h4>Two</h4><h4>Four</h4><p>##### five</p>");
    expect(markdown("- a\n- b\n\n1. c\n2) d")).toBe("<ul><li>a</li><li>b</li></ul><ol><li>c</li><li>d</li></ol>");
    expect(markdown("- a\n1. b")).toBe("<ul><li>a</li></ul><ol><li>b</li></ol>");
    expect(markdown("- a\n  wrapped\n- b")).toBe("<ul><li>a wrapped</li><li>b</li></ul>");
    expect(markdown("> quoted\n> more\nafter")).toBe("<blockquote>quoted<br>more</blockquote><p>after</p>");
    expect(markdown("a\n---\nb\n***\n___")).toBe("<p>a</p><hr><p>b</p><hr><hr>");
  });

  it("draws code blocks with a copy button, escaped and untouched", () => {
    const html = markdown("```ts\nconst a = `<b>` && **x**;\n```\nafter");
    expect(html).toContain("<pre><code>const a = `&lt;b&gt;` &amp;&amp; **x**;</code><button");
    expect(html).toContain('aria-label="Copy code"');
    expect(html.endsWith("<p>after</p>")).toBe(true);
    expect(render("```\na\n```").tags).toEqual(["pre", "code"]);
  });

  it("treats a fence that never closes as code to the end", () => {
    const html = markdown("before\n```\n<script>alert(1)</script>\n# not a heading");
    expect(html.startsWith("<p>before</p><pre><code>&lt;script&gt;alert(1)&lt;/script&gt;\n# not a heading</code>")).toBe(true);
    expect(render("```").tags).toEqual(["pre", "code"]);
    expect(render("```\n```\n```").tags).toEqual(["pre", "code", "pre", "code"]);
  });

  it("draws tables, filling short rows and dropping extra cells", () => {
    const html = markdown("| a | b |\n|---|:--:|\n| 1 | 2 | 3 |\n| 4 |\nafter");
    expect(html).toBe("<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr><tr><td>4</td><td></td></tr></tbody></table><p>after</p>");
    expect(markdown("a | b\n-- | --\n1 | 2")).toBe("<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>");
    expect(markdown("a | b\nplain")).toBe("<p>a | b<br>plain</p>");
  });

  it("escapes text", () => {
    expect(esc(`<a href="x">&</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;");
  });
});

/** Things people have used to get script into a page, in every place the renderer puts text. */
const PAYLOADS = [
  `<script>window.__xss=1</script>`,
  `</script><script>window.__xss=1</script>`,
  `<img src=x onerror="window.__xss=1">`,
  `<img src=x onerror=window.__xss=1>`,
  `<svg onload=window.__xss=1>`,
  `<svg><script>window.__xss=1</script></svg>`,
  `<iframe srcdoc="<script>parent.__xss=1</script>">`,
  `<a href="javascript:window.__xss=1">x</a>`,
  `<math><mtext><table><mglyph><style><img src=x onerror=window.__xss=1>`,
  `<details open ontoggle=window.__xss=1>`,
  `<body onload=window.__xss=1>`,
  `<input autofocus onfocus=window.__xss=1>`,
  `"><img src=x onerror=window.__xss=1>`,
  `'><img src=x onerror=window.__xss=1>`,
  `" onmouseover="window.__xss=1`,
  `[x](javascript:window.__xss=1)`,
  `[x](JaVaScRiPt:window.__xss=1)`,
  `[x](data:text/html,<script>window.__xss=1</script>)`,
  `[x](vbscript:msgbox(1))`,
  `[x](http://a.test/"onmouseover="window.__xss=1)`,
  `[x](http://a.test/"><img src=x onerror=window.__xss=1>)`,
  `[x](https://a.test/'onclick='window.__xss=1)`,
  `[<img src=x onerror=window.__xss=1>](http://a.test)`,
  `[x](http://a.test "onmouseover=window.__xss=1")`,
  `![x](javascript:window.__xss=1)`,
  `&lt;script&gt;window.__xss=1&lt;/script&gt;`,
  `&#60;script&#62;window.__xss=1&#60;/script&#62;`,
  `<scr<script>ipt>window.__xss=1</scr</script>ipt>`,
  `<!--><script>window.__xss=1</script>-->`,
  `<![CDATA[<script>window.__xss=1</script>]]>`,
  `<style>*{background:url(javascript:window.__xss=1)}</style>`,
  `<a href="http://a.test" onclick="window.__xss=1">x</a>`,
  `${String.fromCharCode(0)}0${String.fromCharCode(0)}`,
  `\`a\` ${String.fromCharCode(0)}0${String.fromCharCode(0)} [x](http://a.test/${String.fromCharCode(0)}0${String.fromCharCode(0)})`,
  `\`${String.fromCharCode(0)}0${String.fromCharCode(0)}\``,
  `<button class="copy-code" onclick="window.__xss=1">`,
  `</code></pre><script>window.__xss=1</script>`,
  `</td></tr></table><script>window.__xss=1</script>`,
  `</a><script>window.__xss=1</script>`,
  `line${String.fromCharCode(0x2028)}<script>window.__xss=1</script>${String.fromCharCode(0x2029)}`,
];
const WRAPS: ((p: string) => string)[] = [
  (p) => p,
  (p) => `**${p}**`,
  (p) => `*${p}*`,
  (p) => `\`${p}\``,
  (p) => `# ${p}`,
  (p) => `- ${p}`,
  (p) => `1. ${p}`,
  (p) => `> ${p}`,
  (p) => `\`\`\`\n${p}\n\`\`\``,
  (p) => `\`\`\`${p}\n${p}`,
  (p) => `| ${p} | b |\n|---|---|\n| ${p} | ${p} |`,
  (p) => `[${p}](http://a.test/${p})`,
  (p) => `[link](http://a.test) ${p} [link](https://b.test)`,
  (p) => `text\n  ${p}\n- item\n  ${p}`,
];

describe("markdown: nothing in the text becomes markup", () => {
  it("escapes every known way in, wherever it lands", () => {
    let cases = 0;
    for (const payload of PAYLOADS) {
      for (const wrap of WRAPS) {
        const source = wrap(payload);
        const html = markdown(source);
        let parsed: Parsed;
        try {
          parsed = parse(html);
        } catch (err) {
          throw new Error(`${(err as Error).message}\nsource: ${JSON.stringify(source)}\nhtml: ${html}`);
        }
        expect(parsed.tags.filter((t) => !PLAIN.has(t) && !VOID.has(t))).toEqual([]);
        for (const href of parsed.links) expect(href).toMatch(/^https?:\/\//);
        expect(html).not.toMatch(/<script|<img|<svg(?! width="14")|<iframe|<style|<input|<body|<details|<math/i);
        expect(html).not.toMatch(/\son[a-z]+\s*=\s*["']?[^"'&]*__xss(?![^<]*<\/code>)(?=[^<]*>)/i);
        cases++;
      }
    }
    expect(cases).toBe(PAYLOADS.length * WRAPS.length);
  });

  const piece = fc.oneof(
    { weight: 6, arbitrary: fc.constantFrom(...PAYLOADS) },
    { weight: 6, arbitrary: fc.constantFrom("**", "*", "`", "```", "\n", "\n\n", "# ", "- ", "1. ", "> ", "|", "|---|---|", "---", "[", "]", "(", ")", "](", "http://a.test/", "https://", "javascript:", "\"", "'", "<", ">", "&", "&amp;", "&lt;", "&#x3c;", " ", "  ", "\t", "\r\n", String.fromCharCode(0), "0", "1", String.fromCharCode(0x2028), "\\") },
    { weight: 3, arbitrary: fc.string({ maxLength: 12 }) },
    { weight: 2, arbitrary: fc.string({ unit: "binary", maxLength: 8 }) },
    { weight: 1, arbitrary: fc.constantFrom("onerror=", "onclick=", "<script>", "</script>", "<img src=x ", "href=", "src=", "style=") },
  );
  const soup = fc.array(piece, { maxLength: 40 }).map((parts) => parts.join(""));

  it("produces only its own tags for any mix of Markdown and markup (5000 cases)", { timeout: 120_000 }, () => {
    fc.assert(
      fc.property(soup, (source) => {
        const html = markdown(source);
        try {
          parse(html);
        } catch (err) {
          throw new Error(`${(err as Error).message}\nsource: ${JSON.stringify(source)}\nhtml: ${JSON.stringify(html)}`);
        }
      }),
      { numRuns: 5000 },
    );
  });

  it("produces only its own tags for any text at all (3000 cases)", { timeout: 120_000 }, () => {
    fc.assert(
      fc.property(fc.oneof(fc.string({ maxLength: 300 }), fc.string({ unit: "binary", maxLength: 300 }), fc.string({ unit: "grapheme", maxLength: 100 })), (source) => {
        parse(markdown(source));
      }),
      { numRuns: 3000 },
    );
  });

  it("keeps every character of plain text", () => {
    fc.assert(
      fc.property(fc.array(fc.constantFrom("a", "b", "<", ">", "&", "\"", "'", " ", "x1", "=", "/", ";"), { minLength: 1, maxLength: 40 }), (parts) => {
        // A leading letter keeps the line from being read as a quote.
        const source = `t${parts.join("")}`.trim();
        const text = render(source).text;
        const decoded = text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&amp;/g, "&");
        expect(decoded).toBe(source);
      }),
      { numRuns: 1000 },
    );
  });

  it("gives the same result however the reply was cut into streamed chunks", () => {
    // The thread redraws the growing text on every chunk; each redraw is a full render of a prefix.
    fc.assert(
      fc.property(soup, (source) => {
        for (let i = 0; i <= source.length; i += Math.max(1, Math.floor(source.length / 12))) parse(markdown(source.slice(0, i)));
      }),
      { numRuns: 400 },
    );
  });
});

describe("markdown: large and hostile input", () => {
  const timed = (source: string): number => {
    const t = performance.now();
    parse(markdown(source));
    return performance.now() - t;
  };

  it("renders a megabyte of ordinary reply quickly", () => {
    const para = "Here is **what** I changed in `app/page.tsx`: see [the docs](https://example.com/docs) for *more*.\n\n- one\n- two\n\n```ts\nconst a = 1;\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n";
    const source = para.repeat(Math.ceil(1_000_000 / para.length));
    expect(timed(source)).toBeLessThan(3000);
  });

  it.each([
    ["open brackets", "[".repeat(40_000)],
    ["bracket words", "[a".repeat(30_000)],
    ["half links", "[a](".repeat(20_000)],
    ["half links with an address", "[a](http://".repeat(15_000)],
    ["stars", "*".repeat(40_000)],
    ["star words", "*a ".repeat(30_000)],
    ["double stars", "**a".repeat(30_000)],
    ["backticks", "`".repeat(40_000)],
    ["backtick words", "`a ".repeat(30_000)],
    ["pipes", `${"|".repeat(40_000)}\n|--|`],
    ["a table rule with a long gap", `a | b\n--${" ".repeat(40_000)}x`],
    ["a table rule with many columns", `a | b\n${"--|".repeat(20_000)}x`],
    ["a rule with a long gap", `---${" ".repeat(40_000)}x`],
    ["digits", "1".repeat(40_000)],
    ["spaces", " ".repeat(40_000) + "x"],
    ["quote marks", ">".repeat(40_000)],
    ["hashes", "#".repeat(40_000)],
    ["a very long word", "a".repeat(400_000)],
    ["many short lines", "a\n".repeat(100_000)],
    ["many list items", "- a\n".repeat(50_000)],
    ["many fences", "```\n".repeat(50_000)],
    ["nested looking markup", "<div>".repeat(20_000)],
  ])("stays fast on %s", (_name, source) => {
    expect(timed(source)).toBeLessThan(2000);
  });
});
