/** Just enough Markdown for an agent's replies. Everything is escaped first; no raw HTML passes through. */

const COPY = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.5"/><path d="M10.5 5.5V4.25A1.25 1.25 0 0 0 9.25 3h-5A1.25 1.25 0 0 0 3 4.25v5A1.25 1.25 0 0 0 4.25 10.5H5.5"/></svg>`;

const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** No text can contain this once NULs are dropped from the input, so it can mark where a finished piece goes. */
const MARK = String.fromCharCode(0);
const MARKED = new RegExp(`${MARK}(\\d+)${MARK}`, "g");
// The lengths are capped so a long line of brackets cannot make the search crawl.
const LINK = new RegExp(`\\[([^\\]\\n]{1,400})\\]\\((https?:\\/\\/[^\\s)${MARK}]{1,2000})\\)`, "g");

function emphasis(text: string): string {
  // A star with a space inside it is arithmetic ("2 * 3 * 4"), not emphasis.
  return text.replace(/\*\*(?!\s)([^*\n]+?)(?<!\s)\*\*/g, "<strong>$1</strong>").replace(/(^|[\s(])\*(?!\s)([^*\n]+?)(?<!\s)\*(?=[\s).,;:!?]|$)/g, "$1<em>$2</em>");
}

function inline(text: string): string {
  // Code spans and links are set aside as they are found, so a later rule cannot reach into one (bold inside an address, say).
  const kept: string[] = [];
  const keep = (html: string): string => `${MARK}${kept.push(html) - 1}${MARK}`;
  let out = esc(text.split(MARK).join(""));
  out = out.replace(/`([^`\n]+)`/g, (_m, code: string) => keep(`<code>${code}</code>`));
  out = out.replace(LINK, (_m, label: string, href: string) => keep(`<a href="${href}">${emphasis(label)}</a>`));
  const restore = (s: string): string => s.replace(MARKED, (_m, i: string) => restore(kept[Number(i)] ?? ""));
  return restore(emphasis(out));
}

export function markdown(source: string): string {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const html: string[] = [];
  let para: string[] = [];
  let list: { tag: "ul" | "ol"; items: string[] } | null = null;

  const flushPara = (): void => {
    if (para.length) html.push(`<p>${para.map(inline).join("<br>")}</p>`);
    para = [];
  };
  const flushList = (): void => {
    if (list) html.push(`<${list.tag}>${list.items.map((i) => `<li>${inline(i)}</li>`).join("")}</${list.tag}>`);
    list = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^```/.test(line.trim())) {
      flushPara();
      flushList();
      const code: string[] = [];
      for (i++; i < lines.length && !/^```/.test(lines[i]!.trim()); i++) code.push(lines[i]!);
      html.push(`<pre><code>${esc(code.join("\n"))}</code><button class="copy-code" type="button" title="Copy" aria-label="Copy code">${COPY}</button></pre>`);
      continue;
    }
    // A table: a row of cells, then a row of dashes.
    if (line.includes("|") && i + 1 < lines.length && /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?$/.test(lines[i + 1]!.trim())) {
      flushPara();
      flushList();
      const cells = (row: string): string[] => row.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
      const head = cells(line);
      const rows: string[][] = [];
      for (i += 2; i < lines.length && lines[i]!.includes("|") && lines[i]!.trim() !== ""; i++) rows.push(cells(lines[i]!));
      i--;
      html.push(`<table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${head.map((_h, j) => `<td>${inline(r[j] ?? "")}</td>`).join("")}</tr>`).join("")}</tbody></table>`);
      continue;
    }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flushPara();
      flushList();
      html.push("<hr>");
      continue;
    }
    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (quote) {
      flushPara();
      flushList();
      const body: string[] = [quote[1]!];
      for (; i + 1 < lines.length && /^\s*>/.test(lines[i + 1]!); i++) body.push(lines[i + 1]!.replace(/^\s*>\s?/, ""));
      html.push(`<blockquote>${body.map(inline).join("<br>")}</blockquote>`);
      continue;
    }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    const bullet = /^\s*[-*•]\s+(.*)$/.exec(line);
    const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (heading) {
      flushPara();
      flushList();
      html.push(`<h4>${inline(heading[2]!)}</h4>`);
    } else if (bullet || numbered) {
      flushPara();
      const tag = bullet ? "ul" : "ol";
      if (list && list.tag !== tag) flushList();
      list ??= { tag, items: [] };
      list.items.push((bullet ?? numbered)![1]!);
    } else if (line.trim() === "") {
      flushPara();
      flushList();
    } else if (list && /^\s{2,}\S/.test(line)) {
      // A wrapped line of the item above.
      list.items[list.items.length - 1] += ` ${line.trim()}`;
    } else {
      flushList();
      para.push(line);
    }
  }
  flushPara();
  flushList();
  return html.join("");
}

export { esc };
