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

**Or open any project.** Any framework, any language, and projects that are not web apps at all: see [Any stack](#any-stack).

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

## Any stack

CodeCork looks at the folder and works out how to show it. Nothing in it has to be a web framework CodeCork knows.

**What it recognises.** Any `package.json` with a `dev`, `start` or `serve` script, run with npm, pnpm, yarn or bun (going by the lock file and `packageManager`); Vite, Next.js, Remix, Astro, SvelteKit, Nuxt, Angular, Vue CLI, Create React App, Gatsby, Eleventy, Docusaurus, Storybook and Expo for the web; Django, Flask, FastAPI, Streamlit and MkDocs (through uv, Poetry, Pipenv or a local virtual environment when the project uses one); Rails, Jekyll and Sinatra; Laravel and plain PHP; Go; Rust (Trunk, Leptos, or `cargo run` as a choice); Phoenix; Spring Boot through the Gradle or Maven wrapper; .NET; Deno; Hugo and Zola; a `Procfile`, or a `dev` target in a `Makefile`; and a plain folder of HTML. In a monorepo with several apps you pick one. Docker Compose is offered as a choice and never started for you.

**You see the command first.** The first time a project is opened, the preview shows what was found and the exact command (and install command) it would run. Nothing from the project's files runs until you press Run. After that the project starts by itself, and it asks again only when the command it would run is no longer the one you approved. Projects CodeCork created start straight away.

**The Run setting is yours.** "Run settings…" in the preview's menu edits the command, the folder it runs in, the address to show, environment variables and the install command. It is prefilled with what was found and saved with the project. A command you typed is kept whatever the project's files say later. You can also point the preview at a server you start yourself, or turn the preview off.

**Finding the address.** CodeCork offers the server a free port (`PORT`, and `$PORT` in the command), reads the addresses it prints, and otherwise watches which port the command and everything it started open on this machine. A server that picks another port is followed there. If nothing answers in time, the preview says so and offers the log and the Run settings.

**A plain folder just works.** HTML without a server is shown by a small built-in one: this machine only, confined to the project folder, with live reload (a stylesheet change is swapped in without reloading the page).

**No preview is fine.** A library, a command-line tool, scripts, a mobile app or data gets a quiet "No preview for this project" with "Set a run command" beside it. Chat, code, changes and terminals work the same.

**Select-to-edit finds the code on any stack.** Where a framework's dev build says where an element was written, CodeCork uses that; otherwise it searches the project. The agent is told which it was: "reported by … in the running page", or "a guess". What was tried in a real page, in Chromium, through the whole app:

| Stack | What the page gives | Result |
| --- | --- | --- |
| Next.js and plain HTML | CodeCork's own marks | exact file and line |
| React 19.3 (Vite) | the element's creation stack, mapped back through the source map | exact file and line, and where the component is used |
| React 19.0 (Vite) | component names only | found by searching, labelled a guess |
| React 18.3 (Vite) | the file, with a line that is often wrong | the file from React, the line by searching it |
| Vue 3.5 | the component's file and names | the file from Vue, the line by searching it |
| Svelte 5 and 4 | file, line and column on every element | exact file and line |
| Astro 5 | file and line on every element | exact file and line |
| Preact 10 | file, line and column | exact file and line |
| Angular 22 | component names only | found by searching, labelled a guess |
| Solid 1.9 | nothing | found by searching, labelled a guess |

Written from each project's documentation and not tried in a real page: Qwik, Vue 2, and the attributes that inspector plugins add (`data-v-inspector`, `data-qwik-inspector`, `data-source-loc`, `data-insp-path`, `data-inspector-*`, `data-component-path`).

When nothing is known, the agent gets the element's tag, id, classes, text, a few attributes, its markup as rendered and its place in the page, with a short list of files that may hold it.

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
- **A project's command is shown before it first runs.** What a folder's files say to run (a package script, a `Makefile` target, a `Procfile` line) is only proposed: the preview shows the exact command and waits for Run, and asks again if that command later changes. A command is started as a program with its arguments; only a line that itself uses shell syntax (a pipe, `&&`) goes to a shell, exactly as you approved it. The built-in file server never serves anything outside the project folder or any dot file.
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
- **Most stacks were matched against small sample folders, not run.** Run for real, on Linux: npm, pnpm, yarn and bun scripts, Go, Cargo, plain PHP, a `Procfile`, a `Makefile`, a plain folder, and the dev servers of Vite (React, Vue, Svelte, Preact, Solid), Astro and Angular. Everything else on the list was only recognised from its marker files. Watching which port a command opens was tried on Linux only; the macOS and Windows ways of doing it, and starting `.cmd` tools on Windows, have unit tests but were never run on those systems.
- **The first look is about the command line.** If an approved `npm run dev` later runs something else because the script behind it changed, CodeCork does not ask again.
- **Text you have typed in the editor but not yet saved** (about half a second with autosave on) is not visible to the agent.

## Releases

Pushing a tag `v<version>` that matches `package.json` builds all platforms and uploads the installers to a **draft** GitHub release. Publish the draft and installed apps will offer the update.
