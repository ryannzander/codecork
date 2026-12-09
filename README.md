# CodeCork

Circle something in a live preview of your Next.js app, say what to change, and watch Claude type the edit in VS Code while the preview updates.

A personal VS Code extension for Next.js (App Router) with Tailwind. It drives the Claude Code CLI you are already logged in to; it needs no API key.

Design: [PRD and technical design](https://claude.ai/artifact/2V7v9Rg4KqepgkUXxMy5iL).

## Requirements

- VS Code 1.96 or later, on macOS or Windows (Linux works too)
- Node 20 or later
- The Claude Code CLI on your `PATH`, logged in (`claude` then `/login`)
- A Next.js project with a `next.config.*` at the root or up to two folders down

## Install

```bash
npm install
```

```bash
npm run package
```

```bash
code --install-extension codecork-0.1.0.vsix
```

## Use

1. Open your Next.js project in VS Code.
2. Run **CodeCork: Open Preview** (Cmd/Ctrl+Alt+P). It starts `next dev` in a terminal if nothing is listening, and opens the preview beside the editor.
3. Hold Alt (Option on macOS) and drag a circle round something, or Alt-click one element.
4. Type the change. **Enter** sends a quick tweak; **Cmd/Ctrl+Enter** sends a full task.
5. **Cmd/Ctrl+Z** in the preview, or **Cmd/Ctrl+Alt+Z** anywhere, undoes the last finished task.

A dev server that was already running before the extension loaded has no source stamps. The status bar says so; click it, or run **CodeCork: Restart Dev Server**.

| | Quick tweak (Enter) | Full task (Cmd/Ctrl+Enter) |
| --- | --- | --- |
| Model | Haiku | Sonnet |
| Sees | The circled element's code | The project, through Read, Grep, Glob |
| Edits | One search-and-replace reply | Editor tools, any number of files |
| Typical time to visible | 1–2 s | 2–10 s |

A quick tweak that cannot be done from the snippet escalates to a full task by itself.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `codecork.devServerUrl` | `http://localhost:3000` | Where `next dev` listens |
| `codecork.lassoModifier` | `alt` | Key held while circling: `alt`, `ctrl`, `meta` or `shift` |
| `codecork.models.quick` | `haiku` | Model for Enter |
| `codecork.models.full` | `sonnet` | Model for Cmd/Ctrl+Enter |
| `codecork.claudePath` | `claude` | Path to the CLI |
| `codecork.quick.screenshot` | `false` | Attach the screenshot crop to quick tweaks |
| `codecork.stamping.enabled` | `true` | Add the stamping hook to VS Code terminals |
| `codecork.leanLayout` | `workspace` | Where the lean layout is written: `workspace`, `user` or `off` |
| `codecork.preview.openOnStartup` | `false` | Open the preview when the project opens |

## How it works

```
preview (webview iframe)
   │  lasso, prompt                         ▲ Fast Refresh
   ▼                                        │
overlay.js ── websocket ──► extension host ─┴─► next dev (stamped JSX)
                               │    ▲
                 stream-json   ▼    │  MCP editor tools
                          claude -p (warm pool)
```

- **Stamping.** VS Code terminals get `NODE_OPTIONS=--require …/stamp/preload.cjs`. In `next dev` only, the hook adds a loader that writes `data-src="file:line:col"` on every JSX element. `next.config` is not touched. Works with Turbopack and webpack.
- **Proxy.** A loopback proxy in front of the dev server injects the overlay script into HTML and tunnels the HMR websocket.
- **Overlay.** Lasso, element selection, popup and badges, inside a closed shadow root so the page's layout and styles are unaffected.
- **Claude.** Headless `claude -p` processes are started ahead of time, one per task. Built-in Edit, Write and Bash are off; edits go through the extension's own MCP tools, so every change is typed into the editor, checked, and undoable.
- **Edits.** A file is saved only if the result parses. Class-only changes are applied to the live DOM first. One edit is one undo step.

## Develop

```bash
npm run watch
```

Press F5 in VS Code to launch an Extension Development Host, then open `examples/next-app` in it.

```bash
npm run typecheck
```

```bash
npm test
```

```bash
npm run test:e2e
```

`npm test` runs the unit tests against a fake CLI. `npm run test:e2e` starts the example app, the headless host and Chromium, and drives real edits through the logged-in Claude CLI; add `-- --webpack` to test without Turbopack.

The loop also runs without VS Code, writing straight to disk:

```bash
node dist/headless.js --root examples/next-app --target http://localhost:3000
```

## Layout

| Path | What |
| --- | --- |
| `src/stamp` | Preload hook and JSX stamping loader |
| `src/overlay` | Script injected into the preview |
| `src/core` | Proxy, task manager, Claude processes, MCP server, edit logic. No VS Code imports |
| `src/vscode` | Editor port, cursor animation, preview panel, dev server, lean layout |
| `src/headless.ts` | The loop without VS Code |
| `examples/next-app` | Test app |
| `test` | Unit tests, fake CLI, end-to-end run |

## Limits

- Not yet run on macOS or Windows; built and tested on Linux.
- Next.js with Tailwind only. Elements rendered by third-party components resolve to their nearest stamped parent.
- Edits made by a full task with its own tools are undoable as a task; changes Claude makes outside the workspace are not possible, by design.
