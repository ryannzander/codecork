# CodeCork

Describe an app, watch Claude build it beside a live preview, and select anything in the preview to change it. Code stays out of the way until you want it.

A personal VS Code extension for Next.js (App Router) with Tailwind. It opens as a chat, not an editor. It drives the Claude Code CLI you are already logged in to; it needs no API key.

Design: [PRD and technical design](https://claude.ai/artifact/2V7v9Rg4KqepgkUXxMy5iL).

## Requirements

- VS Code 1.96 or later, on macOS or Windows (Linux works too)
- Node 20 or later, with npm, pnpm, yarn or bun
- The Claude Code CLI on your `PATH`, logged in (`claude` then `/login`)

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

**Start from an idea.** Open VS Code with no folder. CodeCork opens on a single box: describe the app and press Enter. It creates a Next.js project in `~/CodeCork/<name>`, installs it, starts the dev server and builds what you described while you watch the preview.

**Or open an existing Next.js project.** CodeCork opens with the chat on the left and your running app on the right. It starts `next dev` itself on a free port.

Then:

| You want to | Do this |
| --- | --- |
| Ask for a feature or a change | Type in the chat |
| Change one thing you can see | Hold Alt (Option on macOS), drag a box around it in the preview (or Alt-click it), type the change, Enter |
| See or hand-edit code | Click a file in the thread, or the `</>` button, or ask Claude to pull a file up |
| Take a change back | **Undo** under that turn, or Cmd/Ctrl+Alt+Z for the latest |
| Stop a turn | The stop button in the composer |

Selected changes are fast (a second or two for a style tweak) and appear in the same thread. In the popup, Enter sends a quick tweak and Cmd/Ctrl+Enter sends a full task.

The first time the home screen opens in a window with no folder, it asks once whether to hide VS Code's own chrome (activity bar, status bar, tabs) everywhere. Inside a project that quiet layout is applied as workspace settings. **CodeCork: Restore VS Code Layout** undoes it.

## Commands

| Command | Keys |
| --- | --- |
| CodeCork: Open | Cmd/Ctrl+Alt+P |
| CodeCork: New Chat | Cmd/Ctrl+Alt+N |
| CodeCork: Show or Hide Code | Cmd/Ctrl+Alt+C |
| CodeCork: Undo Last Claude Change | Cmd/Ctrl+Alt+Z |
| CodeCork: Restart Preview | |
| CodeCork: Restart Claude Processes | |
| CodeCork: Apply Quiet Layout / Restore VS Code Layout | |
| CodeCork: Show Log | |

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `codecork.models.chat` | `sonnet` | Model for the chat |
| `codecork.models.quick` | `haiku` | Model for a selected quick tweak |
| `codecork.models.full` | `sonnet` | Model for a selected full task |
| `codecork.openOnStartup` | `true` | Open CodeCork when a Next.js project, an empty folder or an empty window opens |
| `codecork.projectsFolder` | `~/CodeCork` | Where "Start from scratch" creates projects |
| `codecork.devServerUrl` | empty | Empty: CodeCork runs `next dev` itself. A URL: use a dev server you run |
| `codecork.leanLayout` | `workspace` | Where the quiet layout is written: `workspace`, `user` or `off` |
| `codecork.lassoModifier` | `alt` | Key held while dragging the selection box: `alt`, `ctrl`, `meta` or `shift` |
| `codecork.claudePath` | `claude` | Path to the CLI |
| `codecork.quick.screenshot` | `false` | Attach the screenshot crop to quick tweaks |
| `codecork.stamping.enabled` | `true` | Stamp JSX with its source position in dev |

## How it works

```
shell webview: rail │ chat │ preview iframe
        │ messages          │ box select, prompt   ▲ Fast Refresh
        ▼                   ▼                      │
   extension host ◄── websocket ── overlay.js      │
        │   ▲                                      │
        │   └── loopback proxy ──► next dev (managed, stamped JSX)
        │ stream-json    ▲ MCP editor tools
        ▼                │
   claude -p (one long-lived process per chat, warm pool for selected edits)
```

- **Shell.** One webview holds the rail, the chat and the preview. VS Code's editor appears beside it only when a file is pulled up.
- **Chat.** Each chat is a long-lived headless `claude -p` process with streaming output. Built-in Edit, Write and Bash are off; changes go through the extension's own MCP tools (`edit`, `create_file`, `open_file`, `highlight`, `show_diff`), so every change is checked and undoable per turn. Chats are kept per project.
- **Dev server.** CodeCork runs `next dev` on a free port, installs dependencies when they are missing, and stops it with the window.
- **Stamping.** A preload hook, active in `next dev` only, adds a loader that writes `data-src="file:line:col"` on every JSX element. `next.config` is not touched. Works with Turbopack and webpack.
- **Proxy and overlay.** A loopback proxy injects the overlay into the preview and tunnels the HMR websocket. The overlay (selection box, popup, badges) lives in a closed shadow root.
- **Edits.** A file is saved only if the result parses. Class-only changes are applied to the live DOM first.

## Develop

```bash
npm run watch
```

Press F5 in VS Code to launch an Extension Development Host. Open `examples/next-app` in it, or no folder to get the home screen.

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
| `src/shell` | The chat, rail and preview webview |
| `src/overlay` | Script injected into the preview |
| `src/core` | Proxy, dev server, scaffold, chat model, task manager, Claude processes, MCP server, edit logic. No VS Code imports |
| `src/vscode` | Shell panel, chat store, editor port, cursor animation, quiet layout |
| `src/headless.ts` | The loop without VS Code |
| `examples/next-app` | Test app |
| `test` | Unit tests, fake CLI, end-to-end run |

## Limits

- Not yet run on macOS or Windows; built and tested on Linux, in code-server and headless.
- Next.js with Tailwind only. Elements rendered by third-party components resolve to their nearest stamped parent.
- The agent cannot run commands or install packages; it says which command to run when a new package is needed.
- The agent cannot see the preview. Tell it, or select, what looks wrong.
