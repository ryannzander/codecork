/** Opening the window: the first frame is the real interface, it is fast, nothing moves afterwards, and a reload brings everything back. */
import { expect, test, type AppPage } from "./harness";

const SIZES = [
  { width: 1024, height: 640 },
  { width: 1440, height: 900 },
  { width: 2560, height: 1440 },
];

// With animations on: the budget and the "nothing shifts" rule are about what a person sees, entrances included.
test.use({ contextOptions: { reducedMotion: "no-preference" } });

/** The budget for the first frame, in milliseconds. */
const READY_BUDGET = 50;

test.describe("boot", () => {
  test("the first frame is the real interface, not a loading screen", async ({ app }) => {
    const page = app.page;
    // What the server sent, before any script ran: state is in the page, and so are the styles.
    const html = await (await page.request.get(`${app.server.origin}/`)).text();
    expect(html).toContain("window.__BOOT__=");
    expect(html).toContain("<style>");
    expect(html).not.toMatch(/<link[^>]+stylesheet/);

    await expect(page.locator(".titlebar")).toBeVisible();
    await expect(page.locator(".rail")).toBeVisible();
    await expect(page.locator(".titlebar .project")).toHaveText("demo");
    await expect(page).toHaveTitle("demo · CodeCork");
    const s = await app.layout();
    expect(s.groups.map((g) => g.tabs.map((t) => t.pane.split(":")[0]))).toEqual([["chat"], ["preview"]]);
    // The keyboard starts in the message box.
    expect(s.focus.tag).toBe("TEXTAREA");
    expect(s.focus.pane).toBe(s.groups[0]!.active);
  });

  test(`the first frame takes under ${READY_BUDGET} ms`, async ({ app }, info) => {
    const samples: number[] = [];
    for (let i = 0; i < 7; i++) {
      await app.reload();
      samples.push(await app.readyMs());
    }
    samples.sort((a, b) => a - b);
    const median = samples[Math.floor(samples.length / 2)]!;
    info.annotations.push({ type: "__READY_MS__", description: `median ${median.toFixed(1)} ms, all ${samples.map((n) => n.toFixed(1)).join(" ")}` });
    console.log(`__READY_MS__ at 1440x900: median ${median.toFixed(1)} ms (min ${samples[0]!.toFixed(1)}, max ${samples[samples.length - 1]!.toFixed(1)})`);
    expect(typeof median).toBe("number");
    expect(median).toBeLessThan(READY_BUDGET);
  });

  test("nothing shifts after the first frame", async ({ app }) => {
    const page = app.page;
    // Watch for layout shifts from the very start of a fresh load.
    await page.addInitScript(() => {
      const w = window as unknown as { __shifts: { value: number; sources: string[] }[] };
      w.__shifts = [];
      new PerformanceObserver((list) => {
        for (const e of list.getEntries() as unknown as { value: number; hadRecentInput: boolean; sources?: { node?: Node }[] }[]) {
          if (e.hadRecentInput) continue;
          w.__shifts.push({ value: e.value, sources: (e.sources ?? []).map((s) => (s.node instanceof Element ? `${s.node.tagName}.${s.node.className}` : String(s.node?.nodeName))) });
        }
      }).observe({ type: "layout-shift", buffered: true });
    });
    await app.reload();
    const boxes = (): Promise<Record<string, string>> =>
      page.evaluate(() => {
        const out: Record<string, string> = {};
        for (const sel of [".titlebar", ".rail", ".main", ".dock", ".group", ".pane.active", ".composer", ".tabs", ".pbar"]) {
          document.querySelectorAll(sel).forEach((el, i) => {
            const b = el.getBoundingClientRect();
            out[`${sel}#${i}`] = [b.x, b.y, b.width, b.height].map((n) => Math.round(n)).join(",");
          });
        }
        return out;
      });
    const first = await boxes();
    await page.waitForTimeout(1200);
    expect(await boxes()).toEqual(first);
    const shifts = await page.evaluate(() => (window as unknown as { __shifts: { value: number; sources: string[] }[] }).__shifts);
    const total = shifts.reduce((a, s) => a + s.value, 0);
    expect(total, `layout shifts: ${JSON.stringify(shifts)}`).toBeLessThan(0.01);
  });

  for (const size of SIZES) {
    test(`works at ${size.width}×${size.height}`, async ({ app }) => {
      const page = app.page;
      await page.setViewportSize(size);
      await app.reload();
      const ms = await app.readyMs();
      console.log(`__READY_MS__ at ${size.width}x${size.height}: ${ms.toFixed(1)} ms`);
      const s = await app.layout();
      // The window is filled exactly: no scrollbars on the page itself, nothing cut off.
      const doc = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, sh: document.documentElement.scrollHeight, w: window.innerWidth, h: window.innerHeight }));
      expect(doc.sw).toBeLessThanOrEqual(doc.w);
      expect(doc.sh).toBeLessThanOrEqual(doc.h);
      expect(s.dock.x + s.dock.w).toBeCloseTo(size.width, 0);
      expect(s.dock.y + s.dock.h).toBeCloseTo(size.height, 0);
      // Everything in the title bar and the composer is on screen and not squeezed to nothing.
      for (const sel of [".titlebar .rail-toggle", ".titlebar .project", ".titlebar .command-pill", ".titlebar .toggles button >> nth=0", ".composer textarea", ".composer .send", ".composer .chip >> nth=0"]) {
        const b = await page.locator(sel).first().boundingBox();
        expect(b, sel).not.toBeNull();
        expect(b!.width, sel).toBeGreaterThan(12);
        expect(b!.x, sel).toBeGreaterThanOrEqual(0);
        expect(b!.x + b!.width, sel).toBeLessThanOrEqual(size.width + 0.5);
        expect(b!.y + b!.height, sel).toBeLessThanOrEqual(size.height + 0.5);
      }
      // A message can be typed and sent at this size.
      const chat = await app.send("FAKE:chat-plain");
      await app.idle(chat);
      await expect(app.chat(chat).locator(".agent .md")).toHaveText("Hello. turn=1");
      await app.layout();
    });
  }

  test("the title bar's buttons never overlap, at any width", async ({ app }) => {
    const page = app.page;
    for (const width of [820, 1024, 1280, 1920]) {
      await page.setViewportSize({ width, height: 700 });
      await app.settled();
      const boxes = await page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>(".titlebar button")].filter((b) => b.offsetParent !== null && getComputedStyle(b).visibility !== "hidden").map((b) => {
          const r = b.getBoundingClientRect();
          return { label: b.title || b.textContent || "", x: r.x, right: r.right, y: r.y, bottom: r.bottom };
        }),
      );
      for (let i = 0; i < boxes.length; i++) {
        for (let j = i + 1; j < boxes.length; j++) {
          const a = boxes[i]!;
          const b = boxes[j]!;
          const apart = a.right <= b.x + 0.5 || b.right <= a.x + 0.5 || a.bottom <= b.y + 0.5 || b.bottom <= a.y + 0.5;
          expect(apart, `at ${width}px "${a.label}" and "${b.label}" overlap`).toBe(true);
        }
      }
    }
  });

  test("the sidebar's view switcher shows every view's name without cutting it off", async ({ app }) => {
    const page = app.page;
    const cut = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>(".rail-switch button span")].filter((s) => s.offsetParent !== null && s.scrollWidth > s.clientWidth + 1).map((s) => s.textContent),
    );
    expect(cut, "names cut off in the sidebar switcher").toEqual([]);
  });

  test("light and dark themes both apply, from the command palette", async ({ app }) => {
    const page = app.page;
    const look = (): Promise<{ theme: string | undefined; bg: string; text: string }> =>
      page.evaluate(() => ({ theme: document.documentElement.dataset.theme, bg: getComputedStyle(document.body).backgroundColor, text: getComputedStyle(document.querySelector(".titlebar .project")!).color }));
    const dark = await look();
    expect(dark.theme).toBe("dark");
    await app.run("Switch between light and dark");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    const light = await look();
    expect(light.bg).not.toBe(dark.bg);
    expect(light.text).not.toBe(dark.text);
    // Readable in both: text and background are far apart.
    const lum = (rgb: string): number => {
      const [r, g, b] = rgb.match(/[\d.]+/g)!.map(Number) as [number, number, number];
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    expect(Math.abs(lum(light.bg) - lum(light.text))).toBeGreaterThan(120);
    expect(Math.abs(lum(dark.bg) - lum(dark.text))).toBeGreaterThan(120);
    await app.layout();
    // The choice is the app's, not the page's: a reload is born light, with no dark flash.
    await app.reload();
    const html = await (await page.request.get(`${app.server.origin}/`)).text();
    expect(html).toContain('data-theme="light"');
    expect((await look()).theme).toBe("light");
    await app.run("Switch between light and dark");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    expect(await look()).toEqual(dark);
  });

  test("a reload keeps the chat, the layout, the draft and the focus", async ({ app }) => {
    const page = app.page;
    const chat = await app.send("FAKE:chat-plain remember me");
    await app.idle(chat);
    await app.press("mod+j");
    await expect(app.tab("term:1")).toBeVisible();
    // The terminal takes the keyboard a moment after its tab appears; go back to the chat once it has.
    await expect.poll(async () => (await app.snap()).focus.pane).toBe("term:1");
    await app.composer(chat).click();
    await app.composer(chat).fill("half a thought");
    const before = await app.layout();
    // Drafts are saved a moment after typing stops.
    await page.waitForTimeout(700);
    await app.reload();
    const after = await app.layout();
    expect(after.groups.map((g) => ({ id: g.id, tabs: g.tabs.map((t) => t.pane), active: g.active, focused: g.focused }))).toEqual(before.groups.map((g) => ({ id: g.id, tabs: g.tabs.map((t) => t.pane), active: g.active, focused: g.focused })));
    for (const g of after.groups) {
      const was = before.groups.find((x) => x.id === g.id)!;
      expect(Math.abs(g.rect.w - was.rect.w)).toBeLessThan(1.5);
      expect(Math.abs(g.rect.h - was.rect.h)).toBeLessThan(1.5);
    }
    await expect(app.chat(chat).locator(".user")).toHaveText("FAKE:chat-plain remember me");
    await expect(app.chat(chat).locator(".agent .md")).toHaveText("Hello. turn=1");
    await expect(app.composer(chat)).toHaveValue("half a thought");
    await expect(app.composer(chat)).toBeFocused();
  });

  test("opening the address without the token is refused", async ({ app, browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const res = await page.goto(`${app.server.origin}/`);
    expect(res?.status()).toBe(403);
    const bad = await page.goto(`${app.server.origin}/?t=wrong`);
    expect(bad?.status()).toBe(403);
    await context.close();
  });
});

export type { AppPage };
