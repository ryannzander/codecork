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

The builds are not signed with a Developer ID until the certificates are added (see [Signed builds](#signed-builds)). Until then, on macOS, open the app the first time with right-click → **Open**; if macOS says the app is damaged, clear the download flag:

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
| **Changes** | Git status, diffs, stage, commit (with a drafted message), branches, push and pull |
| **Pull requests** | Create, review, comment on and merge GitHub pull requests without leaving the app (see [Pull requests](#pull-requests)) |
| **Worktrees** | Run chats side by side, each on its own branch in its own folder (see [Worktrees](#worktrees)) |
| **Scheduled tasks** | A prompt that runs by itself at a time you set (see [Scheduled tasks](#scheduled-tasks)) |
| **Skills and memory** | The project's and your own commands, skills, plugins, helpers and `CLAUDE.md`, as Claude Code itself loads them |
| **Terminal** | Real shells in tabs, in the project folder; they survive a window reload |
| **Dev server log** | What the dev server printed, and a button to restart it |
| **Voice** | Dictate into the message box. Speech is recognised on your computer and never sent anywhere; the first use downloads the speech model |
| **Cloud** | Hand a task to Claude Code in the cloud, keep a list of what you started in the sidebar, open one in the browser, or pull it back into a local chat |
| **Updates** | The app checks GitHub for a newer release and installs it when you say so |

## Pull requests

The everyday pull request loop happens inside CodeCork, for projects whose remote is on GitHub (github.com or a GitHub Enterprise host). It talks to GitHub through the GitHub CLI, so install `gh` and sign in once with `gh auth login`; when something is missing the sidebar says what to do in one line.

- **See them.** The Pull requests view in the sidebar (Mod+Shift+R) lists the open ones as Mine, To review and All, each with its author, branch, checks and review state. Type to filter; the arrow keys and Enter work throughout.
- **Read one.** A pull request opens in a tab: the description, the conversation with review threads shown on the code they are about, the commits, the checks with the end of a failing job's log, and the changed files with their threads on the lines. "Whole file" opens the before and after in the comparison viewer.
- **Open one.** "Create pull request" in the Changes view starts from the branch's commits, or from the repository's pull request template, and Claude can write the title and description. Pick the branch to merge into, open it as a draft if you like; the branch is pushed first when it needs to be.
- **Act.** Comment, reply, comment on a line, resolve a thread, approve or request changes, mark ready or back to draft, merge (after choosing how), close, reopen, check the branch out, and run failed checks again. When GitHub refuses, for example because of branch protection, its own words are shown.
- **Hand it to the agent.** "Fix failing checks" and "Address review comments" start a chat with the logs or the comments attached. "Review with Claude" drafts a review for you to edit; nothing is posted until you submit it.
- **Stay in the picture.** The Changes view shows the current branch's pull request with a dot for its checks. It refreshes on its own, slowly, and only while it is on screen.

What other people wrote on GitHub is treated as untrusted text. It is shown as text, never run as markup, and when it is handed to the agent it goes in as quoted data with a warning not to follow instructions inside it.

Limits: the list shows open pull requests only, up to 300. Marking a pull request ready or draft, and seeing or changing which threads are resolved, need GitHub's GraphQL API; where the signed-in token is refused there, CodeCork says so and the rest keeps working. Review requests made to a team are not counted as yours.

The tests never reach GitHub: a stand-in for `gh` (`test/fixtures/bin/gh`) answers from a pretend repository and records what was asked of it.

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

## A chat is a whole Claude Code session

A chat loads what Claude Code itself would load in that folder: your settings and the project's, `CLAUDE.md` memory, skills, plugins, custom commands, custom agents and your MCP servers. Nothing is set up twice; what works in a terminal works here.

- **Slash commands.** Type `/` at the start of a message for the list: your commands and skills with their descriptions, narrowed as you type, picked with Enter or Tab. They are sent to Claude Code as typed. `/model`, `/memory`, `/mcp`, `/config`, `/rename` and `/export` open the CodeCork equivalent; commands that only make sense in a terminal are left out.
- **`/clear` and `/compact`.** `/clear` starts a fresh session in the same chat: the messages stay on screen, a line marks where the context was emptied, and the context ring goes back to zero. `/compact` summarises the conversation to free up context and shows how much it saved; the line also appears when Claude Code summarises by itself.
- **Helpers.** When the agent hands part of the work to a subagent, it shows as a card with its name, what it was asked, its own steps and how it ended. Several run side by side. A helper's permission questions come to you, and say who is asking.
- **Memory.** *Open memory* (command palette, `/memory`, or Settings) shows the notes Claude reads at the start of every chat: the project's `CLAUDE.md`, your own `CLAUDE.local.md`, and `~/.claude/CLAUDE.md` for every project. If Claude Code keeps notes of its own for the project, they are listed too. Edits save as you type. A message that starts with `#` offers to add that line to the project's memory instead of sending it.
- **Skills and tools.** *Show skills, plugins and MCP servers* lists what a chat in this project can use and where each comes from, with every MCP server's state: connected, could not connect, or needs sign-in. It is a read-only view; servers and plugins are set up with Claude Code itself.
- **Permissions still apply.** Reading, searching, loading a skill and starting a helper need no yes. Everything else that is not allowed by the chat's mode, including tools from your MCP servers and plugins, is asked about in the chat. Rules you wrote in Claude Code's own settings are honoured.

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
| Pull requests | Mod+Shift+R |
| Sidebar | Mod+B |
| Settings | Mod+, |
| Allow / deny what the agent is asking | Mod+Shift+Y / Mod+Shift+U |
| Dictate | Mod+Shift+D |
| Send the message to the cloud instead | Mod+Alt+Enter |

The shortcuts keep working while the preview or a terminal has the keyboard. The full list is in Settings.

## Cloud sessions

A cloud session is Claude Code working on a task on Anthropic's servers, on your account. CodeCork drives it through the `claude` command and nothing else: it never reads the sign-in token and never calls the service itself.

- **Start one** with the cloud button next to the permission mode in the composer (Mod+Alt+Enter), or from the Cloud tab. A dialog says what is sent (the task and the repository) and what is not (the chat so far, anything not committed and pushed), and offers to push first.
- **The Cloud tab** lists sessions with their state (working, needs you, done, failed), repository and branch. It refreshes while you look at it and slows down or stops when you do not. The tab shows a count of sessions that finished or need you, and the app notifies you the same way it does for local chats.
- **Opening a session** shows it as a chat tab: text, tool rows and questions as they happen. Type to steer it, answer its questions, stop a turn. After a dropped connection or a restart the tab reconnects and fills in what was missed.
- **Bringing it back**: the strip above the chat links the pull request, shows the changes against the base branch, checks out the session's branch, or continues the session in a local chat.

What works depends on the installed Claude Code. Starting a session, sending it a message, continuing it locally and fetching its branch work with the current CLI. The account-wide list and the live view need a CLI that lists cloud sessions in `claude agents --json` and streams one with `claude -p --cloud <id> --output-format stream-json`; the CLI this was built against (2.1.341) does neither, so there the list holds only sessions started or added here, and a session tab says so and offers a terminal or the browser for the live view. The tests play both kinds of CLI with `test/fixtures/cloud/fake-claude`.

## Scheduled tasks

Write a prompt once and CodeCork sends it on a schedule, in a project you choose: a nightly test run, a weekly tidy-up, a summary every morning. Open **Scheduled** with the clock at the foot of the sidebar, or run "Scheduled tasks" from the command palette.

- **When.** Every few minutes or hours, every day, on weekdays, weekly, monthly, once, or a cron expression (five fields, with lists, ranges, steps and names for months and days). The form checks the schedule as you type and says when the next run is. Times are this computer's unless you pick a time zone. When the clocks change, nothing is skipped and nothing runs twice: a time that does not exist that night runs at the moment the clocks jump, and a time that comes twice runs the first time only.
- **Each run is a new chat** in the project, named after the task and the time, so you can read it and carry on from there. The history keeps the newest 50 runs: how each ended, how long it took, and what it cost when the CLI reports it.
- **With nobody watching**, a run is one of: read-only; "ask me", which waits for your OK before it runs commands (you get a notification, and a run nobody answers ends at its time limit); ask about risky commands only; or full access in that project. Every run has a time limit, 30 minutes unless you change it.
- **Tasks only run while CodeCork is running.** A time that passes while it is closed or the computer is asleep is made up for once when it is back, or skipped, as the task says; the history shows which. A task never has two runs going: a time that comes while the last run is still working is skipped. At most two tasks run at the same moment; the others wait their turn.
- **Keeping it running.** In the desktop app, "Open CodeCork when I log in" starts it with the computer, out of the way. While a task is switched on, closing the window keeps the app going: in the Dock on macOS, in the notification area on Windows. On Linux, closing the window quits, because a tray icon cannot be counted on there: minimise the window instead.

The staying-alive and log-in parts were run on Linux only, with the Windows behaviour forced on for the test (`npm run test:app:background`); nobody has tried them on macOS or Windows.

## Worktrees

Several agents can work on the same repository at once without touching each other's files. **New chat in a worktree** (the branch button beside "Chats", or Mod+Alt+N) makes a git worktree on a new branch and a chat that works there. The branch name is suggested from your first message; it starts from the branch you are on unless you pick another.

- **The whole workspace follows the chat.** The sidebar lists each worktree under its project with its branch, whether its agent is working, needs you or has finished, and how many files it changed. Click one and the files, editor, terminal, changes and preview are that worktree's, with its own dev server on its own port. The others keep running.
- **Finishing.** From a worktree's menu: *Merge into its base branch* (shows the commits and files first; conflicts are named before anything changes and are resolved in the worktree, by its agent if you ask, never in your project's folder), *Create pull request* (pushes the branch and opens the compare page), *Keep branch, remove worktree*, or *Discard*. Removing lists uncommitted files and commits that exist nowhere else, and waits for a yes.
- **Where they live.** Outside the repository, in `worktrees/<project>/<branch>` under the app's data folder, or under the folder you set in Settings. Inside the repository every worktree would show up as untracked files, be watched by the dev server and be searched by the agent; a sibling folder would litter wherever you keep projects. The path follows from the branch name, so removing a worktree and making one for the same branch later finds its chats again.
- **Dependencies and settings files.** A new worktree has no `node_modules`; the project's install runs there the first time its dev server starts. Files git does not track (`.env` and the like) are not in it either: the dialog lists them and copies only the ones you tick.
- **Made elsewhere, or gone.** Worktrees made in a terminal are listed too and are asked about before they are opened, like any folder CodeCork did not make. One whose folder was deleted is marked; put it back from its branch or drop it from the list. Nothing is pruned behind your back.
- **Names your computer cannot tell apart or keep.** On a Mac and on Windows capitals do not tell branch names apart, so `Fix` is refused when `fix` exists, with the reason. Windows also refuses names it cannot store as a file. If another program still holds a worktree's folder when you remove it, the worktree is taken off the list and you are told which folder to delete yourself.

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

## Motion

Things in the window move to where they are going instead of jumping there: a pane slides in from the edge it opens on and its neighbours make room, a closed one slides away, tabs and chats glide into their new order, menus grow out of what opened them and dialogs rise into place. Leaving is always quicker than arriving, nothing takes longer than about a third of a second, and typing is never held up by any of it.

Settings has **Reduce motion**: match the system, on, or off. With it on (or the system asking for it), things appear in place.

For anyone changing the interface:

- `src/shell/style/motion.css` holds the vocabulary (`--dur-snap`, `--dur-std`, `--dur-move`, `--dur-emph`, `--dur-exit`, `--ease-out`, `--ease-move`, `--ease-exit`, `--spring`) and every entrance and exit that is plain CSS. An entrance is a transition with an `@starting-style`, so it can be turned round half way; an exit is whatever `[data-leaving]` changes.
- `src/shell/motion.ts` has the few helpers that need code: `leave(el)` plays an element's exit and then removes it, `glide` and `morph` carry something from its old box to its new one with a transform, `smoothList` does the same for a list that is redrawn (rows enter, leave, change order, and the selection highlight slides).
- Layout is changed once and then only transforms and opacity run. Words are never stretched; only the previewed page is, for a moment, when its pane changes size.
- `window.__motion.busy()` is true while anything is on its way. The interface tests wait on it (`app.rest()`); by default they run with motion reduced, `test/ui/motion.spec.ts` and `boot.spec.ts` run with it on, and `UI_MOTION=1 npm run test:ui` runs everything with it on.

## What it guards against

- **A folder you have never opened is asked about first.** Opening a project installs its packages, runs its dev script and lets the agent read its instruction files, so a new folder (picked, dropped on the app, or named when launching it) waits for a yes. Folders CodeCork made, and ones already on your list, open straight away.
- **The page in the preview is treated as untrusted.** It can ask for changes (that is the point), but such a request cannot read or change `.env*`, `.npmrc`, `CLAUDE.md`, `AGENTS.md`, `.mcp.json`, or anything under `.claude/`, `.git/` or `.ssh/`. It can only trigger window and layout shortcuts, never "allow" on a permission question. It never receives the app's own sign-in cookie, cannot navigate the app's window, and the preview address must be on this machine.
- **A project's command is shown before it first runs.** What a folder's files say to run (a package script, a `Makefile` target, a `Procfile` line) is only proposed: the preview shows the exact command and waits for Run, and asks again if that command later changes. A command is started as a program with its arguments; only a line that itself uses shell syntax (a pipe, `&&`) goes to a shell, exactly as you approved it. The built-in file server never serves anything outside the project folder or any dot file.
- **The app's page cannot be framed** by another site, and both the app and the preview answer only to this machine's own names.
- **Memory files are reached by name, not by path.** The memory view can read and write the three `CLAUDE.md` files and, where Claude Code keeps notes of its own for the project, those notes, and nothing else; a project memory file that is a link to somewhere outside the project is left alone. Before the agent changes its own settings or instructions (`.claude/`, `CLAUDE.md`, `.mcp.json`), or a file outside the project, it asks, in every mode but full access.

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
- **Builds are not signed yet.** Signing is wired up but has never run: it needs certificates only the owner can buy (see [Signed builds](#signed-builds)). Until then macOS will refuse to open the app until you clear the quarantine flag (see above), and on macOS the app cannot install updates by itself without a signature: it links to the release page instead. Windows shows a SmartScreen warning.
- **Cloud sessions** are started through the Claude Code CLI. With Claude Code 2.1.341 the sidebar lists sessions started from this app only, without live progress; open one in the browser or a terminal to watch it (see Cloud sessions above). The live view and the account-wide list have only been run against the test fixture, never the real service. Continuing a session locally is one-way. On Windows this needs the native `claude.exe`, not the npm install.
- **Voice** needs to download its model from huggingface.co once. If that is blocked on your network, dictation says so and nothing else is affected.
- **Most stacks were matched against small sample folders, not run.** Run for real, on Linux: npm, pnpm, yarn and bun scripts, Go, Cargo, plain PHP, a `Procfile`, a `Makefile`, a plain folder, and the dev servers of Vite (React, Vue, Svelte, Preact, Solid), Astro and Angular. Everything else on the list was only recognised from its marker files. On macOS and Windows, starting a command (a `.cmd` tool included), finding the port it opens, stopping everything it started, and the built-in file server are run by the tests on CI with small stand-in programs; nobody has started a real framework's dev server there by hand.
- **The first look is about the command line.** If an approved `npm run dev` later runs something else because the script behind it changed, CodeCork does not ask again.
- **Text you have typed in the editor but not yet saved** (about half a second with autosave on) is not visible to the agent.
- **Pull requests have only been written to a stand-in for GitHub.** Reading works through your own `gh`; creating, commenting, reviewing and merging were tested against a scripted `gh`, never a real repository.
- **Motion was judged frame by frame in a headless browser, without a real graphics card.** Nobody has watched it in the packaged app on macOS or Windows. The views added alongside it (cloud, pull requests, scheduled tasks, worktrees) use the shared menus, dialogs and buttons, but their own lists do not animate yet.
- **Worktrees and scheduled tasks on macOS and Windows** pass their tests on CI; keeping the app in the tray, starting at login and removing a worktree an agent was working in have not been tried by hand there.
- **Skills, plugins and MCP servers are shown, not managed.** Adding, removing or signing in to one is done with Claude Code itself. Before a chat's first message the list of skills and plugins is partial; Claude Code only gives the full one with a first turn.
- **A helper that keeps working in the background** after its turn ended shows its state and what it handed back, but not each step it takes in between.

## Releases

Pushing a tag `v<version>` that matches `package.json` builds all platforms and uploads the installers to a **draft** GitHub release. Publish the draft and installed apps will offer the update.

## Signed builds

A signed build opens with a double-click (no right-click, no `xattr`), updates itself on macOS, and does not trip the Windows SmartScreen warning. The build already knows how to sign: it does so as soon as the credentials below exist as **repository secrets** (GitHub → Settings → Secrets and variables → Actions), and builds unsigned, as it does now, while they do not. The run's summary page says which it did, and a signed build that fails verification fails the run.

**macOS** needs an [Apple Developer Program](https://developer.apple.com/programs/) membership (US$99 a year).

1. In Xcode → Settings → Accounts → Manage Certificates, or on developer.apple.com, create a **Developer ID Application** certificate.
2. In Keychain Access, export it with its private key as a `.p12` file with a password.
3. At [account.apple.com](https://account.apple.com) → Sign-In and Security, create an **app-specific password**.
4. Add the secrets:

| Secret | Value |
| --- | --- |
| `CSC_LINK` | the `.p12` file, base64-encoded: `base64 -i certificate.p12 \| pbcopy` |
| `CSC_KEY_PASSWORD` | the password you gave the `.p12` |
| `APPLE_ID` | the Apple account's email |
| `APPLE_APP_SPECIFIC_PASSWORD` | the app-specific password |
| `APPLE_TEAM_ID` | the ten-character team ID (developer.apple.com → Membership) |

With only the first two the app is signed but not notarized, and macOS still warns; all five give the build macOS opens without comment.

**Windows** needs a code-signing certificate. Either a certificate file (`WIN_CSC_LINK`: the `.pfx`, base64-encoded; `WIN_CSC_KEY_PASSWORD`), or [Azure Trusted Signing](https://azure.microsoft.com/products/trusted-signing) (about US$10 a month, and the one that clears SmartScreen without a hardware token): `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_SIGN_ENDPOINT`, `AZURE_SIGN_ACCOUNT`, `AZURE_SIGN_PROFILE`, `AZURE_SIGN_PUBLISHER`.

**On your own Mac**, with the certificate in your keychain: `CSC_NAME="Your Name (TEAMID)" APPLE_ID=… APPLE_APP_SPECIFIC_PASSWORD=… APPLE_TEAM_ID=… npm run dist`.

The settings live in `build/signing.cjs`, `build/pack.cjs` and `build/entitlements.mac.plist`. None of this has run with a real certificate yet: expect to fix something on the first signed build.
