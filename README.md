# CodeCork

Describe an app, watch Claude build it beside a live preview, and drag a box around anything in the preview to change it. Code, terminal and git are one keystroke away, and stay out of the way until you want them.

CodeCork is a desktop app for macOS, Windows and Linux. It drives the Claude Code CLI you are already logged in to, so it needs no API key.

Design notes: [PRD and technical design](https://claude.ai/artifact/2V7v9Rg4KqepgkUXxMy5iL).

## Get it running

You need Node 20 or later and the Claude Code CLI on your `PATH`, logged in (`claude`, then `/login`).

```bash
git clone https://github.com/ryannzander/codecork.git
```

```bash
cd codecork && npm install
```

```bash
npm run dev
```

`npm run dev` builds everything and opens the app. To make an installable app for the machine you are on (a `.dmg` on macOS, an installer on Windows, an AppImage and `.deb` on Linux), run:

```bash
npm run dist
```

The result lands in `release/`. Every push also builds all three platforms on GitHub Actions (the **Build** workflow); the installers are attached to each run as artifacts. For a Mac, `Mac-AppleSilicon` or `Mac-Intel` holds just the one installer; `CodeCork-macOS` holds everything the updater needs as well.

The builds are not signed with a Developer ID yet. On macOS, open the app the first time with right-click → **Open**; if macOS says the app is damaged, clear the download flag:

```bash
xattr -cr /Applications/CodeCork.app
```

## What it does

**Start from an idea.** The home screen is one box: describe the app and press Enter. CodeCork creates a Next.js project in `~/CodeCork/<name>`, installs it, starts the dev server and builds what you described while you watch.

**Or open any project.** Next.js (App Router) projects get the full experience. Other web projects work too: CodeCork runs their `dev` script, or you point it at a dev server you already have running.

**Chat with an agent that does the work.** Each chat is its own Claude Code session with its own model, effort level and permissions. Run several at once in tabs. Messages you send while it is busy queue up. Every turn can be undone.

**Select to edit.** Hold Alt (Option on macOS), drag a box around something in the preview, type the change, press Enter. Small visual changes land in a second or two; Cmd/Ctrl+Enter sends a bigger task.

| | |
| --- | --- |
| **Models** | Fable, Opus, Sonnet and Haiku, the older versions of each, and an effort level per chat (low to max, where the model has one) |
| **Permissions** | Ask first, auto-approve safe commands, full access, or plan-only. "Always allow" remembers a command for the project |
| **Context ring** | How full the context window is, with a breakdown of the last reply and the running cost |
| **Plan** | The agent's checklist, updated as it works |
| **Code** | A real editor with syntax colours, search and autosave; the agent's edits flash where they land |
| **Changes** | Git status, diffs, stage, commit (with a drafted message), branches, push, pull, and a link to open a pull request |
| **Terminal** | Real shells in tabs, in the project folder; they survive a window reload |
| **Dev server log** | What the dev server printed, and a button to restart it |
| **Voice** | Dictate into the message box. Speech is recognised on your computer and never sent anywhere; the first use downloads the speech model |
| **Cloud** | Hand a task to Claude Code in the cloud, keep a list of what you started in the sidebar, open one in the browser, or pull it back into a local chat |
| **Updates** | The app checks GitHub for a newer release and installs it when you say so |

## Windows, tabs and keys

Everything is a tab: chats, the preview, files, diffs, terminals. Drag a tab onto another tab strip to move it, or onto any edge of a pane to split there. Drag the line between two panes to resize. Double-click a tab strip to fill the window, middle-click a tab to close it.

`Mod` is Cmd on macOS and Ctrl elsewhere.

| Do this | Keys |
| --- | --- |
| Find anything: files, chats, commands | Mod+K |
| Run a command | Mod+Shift+P |
| Go to a file | Mod+P |
| New chat / new chat beside this one | Mod+N / Mod+Shift+N |
| Jump to the message box | Mod+L |
| Close the tab | Mod+W or Alt+W |
| Next / previous tab | Ctrl+Tab / Ctrl+Shift+Tab |
| Move focus to the pane on a side | Mod+Alt+Arrow |
| Move the tab to a side | Mod+Alt+Shift+Arrow |
| Split right / down | Mod+\ / Mod+Shift+\ |
| Fill the window with this pane, and back | Mod+Shift+M |
| Jump to pane 1–9 | Mod+1 … Mod+9 |
| Preset layouts: chat, chat + preview, chat + preview + code | Mod+Alt+1 / 2 / 3 |
| Preview / code / terminal | Mod+Shift+V / Mod+E / Mod+J |
| New terminal | Mod+Shift+J |
| Changes | Mod+Shift+G |
| Sidebar | Mod+B |
| Settings | Mod+, |
| Allow / deny what the agent is asking | Mod+Shift+Y / Mod+Shift+U |
| Dictate | Mod+Shift+D |
| Send the message to the cloud instead | Mod+Alt+Enter |

The shortcuts keep working while the preview or a terminal has the keyboard. The full list is in Settings.

## Worktrees

Several agents can work on the same repository at once without touching each other's files. **New chat in a worktree** (the branch button beside "Chats", or Mod+Alt+N) makes a git worktree on a new branch and a chat that works there. The branch name is suggested from your first message; it starts from the branch you are on unless you pick another.

- **The whole workspace follows the chat.** The sidebar lists each worktree under its project with its branch, whether its agent is working, needs you or has finished, and how many files it changed. Click one and the files, editor, terminal, changes and preview are that worktree's, with its own dev server on its own port. The others keep running.
- **Finishing.** From a worktree's menu: *Merge into its base branch* (shows the commits and files first; conflicts are named before anything changes and are resolved in the worktree, by its agent if you ask, never in your project's folder), *Create pull request* (pushes the branch and opens the compare page), *Keep branch, remove worktree*, or *Discard*. Removing lists uncommitted files and commits that exist nowhere else, and waits for a yes.
- **Where they live.** Outside the repository, in `worktrees/<project>/<branch>` under the app's data folder, or under the folder you set in Settings. Inside the repository every worktree would show up as untracked files, be watched by the dev server and be searched by the agent; a sibling folder would litter wherever you keep projects. The path follows from the branch name, so removing a worktree and making one for the same branch later finds its chats again.
- **Dependencies and settings files.** A new worktree has no `node_modules`; the project's install runs there the first time its dev server starts. Files git does not track (`.env` and the like) are not in it either: the dialog lists them and copies only the ones you tick.
- **Made elsewhere, or gone.** Worktrees made in a terminal are listed too and are asked about before they are opened, like any folder CodeCork did not make. One whose folder was deleted is marked; put it back from its branch or drop it from the list. Nothing is pruned behind your back.

A folder that is not a git repository gets an explanation and an offer to set git up. One folder is in front at a time: chats from two worktrees cannot sit side by side in one window. The two worktrees you looked at last keep their dev server and terminals running while idle; older idle ones are stopped and start again when you return.

## How it is put together

```
src/core      the engine: Claude CLI processes, tasks, dev server, preview proxy
src/host      the Node side of the app: projects, chats, settings, files, git, terminals; one local server
src/shell     the window's interface (plain TypeScript, no framework)
src/app       the Electron wrapper: window, menu, updater
src/overlay   the script inside the preview that does select-to-edit
src/stamp     marks JSX with its source location so a selection maps to code
```

The window talks to the host over one websocket on `127.0.0.1`. The server only answers requests that carry the app's own cookie and come from its own address. The same app can be served to a browser, which is how the interface tests drive it:

```bash
npm run build && npm run web -- --open /path/to/project
```

## What it guards against

- **A folder you have never opened is asked about first.** Opening a project installs its packages, runs its dev script and lets the agent read its instruction files, so a new folder (picked, dropped on the app, or named when launching it) waits for a yes. Folders CodeCork made, and ones already on your list, open straight away.
- **The page in the preview is treated as untrusted.** It can ask for changes (that is the point), but such a request cannot read or change `.env*`, `.npmrc`, `CLAUDE.md`, `AGENTS.md`, `.mcp.json`, or anything under `.claude/`, `.git/` or `.ssh/`. It can only trigger window and layout shortcuts, never "allow" on a permission question. It never receives the app's own sign-in cookie, cannot navigate the app's window, and the preview address must be on this machine.
- **The app's page cannot be framed** by another site, and both the app and the preview answer only to this machine's own names.

That is not a sandbox: an agent you give full permission to, and the dev script of a project you chose to open, run as you.

## Tests

```bash
npm test
```

```bash
npm run test:ui
```

```bash
npm run test:app
```

`npm test` runs the engine, host and layout tests (unit, property and stress tests against a scripted stand-in for the Claude CLI). `test:ui` drives the interface in Chromium with Playwright. `test:app` starts the packaged desktop app and checks the window, the updater and a clean exit (on Linux it needs `xvfb`). `npm run test:e2e` runs select-to-edit against the real CLI and a real Next.js app.

## Known limits

- **Nobody has used the macOS or Windows build by hand yet.** On CI the engine and host tests pass on all three systems, and the packaged app is launched and smoke-tested on each (window, sandbox, permissions, terminal module, updater, clean exit). The interface tests run in a browser on Linux only; the terminal tests also run on macOS CI; voice was driven on Linux only, and never with a real speech model.
- **Builds are not signed.** macOS will refuse to open the app until you clear the quarantine flag (see above), and on macOS the app cannot install updates by itself without a signature: it links to the release page instead. Windows shows a SmartScreen warning.
- **Cloud sessions** are started through the Claude Code CLI. The sidebar lists sessions started from this app only, without live progress; open one in the browser to watch it. Continuing a session locally is one-way. On Windows this needs the native `claude.exe`, not the npm install.
- **Voice** needs to download its model from huggingface.co once. If that is blocked on your network, dictation says so and nothing else is affected.
- **Text you have typed in the editor but not yet saved** (about half a second with autosave on) is not visible to the agent.

## Releases

Pushing a tag `v<version>` that matches `package.json` builds all platforms and uploads the installers to a **draft** GitHub release. Publish the draft and installed apps will offer the update.
