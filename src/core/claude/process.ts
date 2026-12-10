/**
 * One headless Claude Code process, spoken to in stream-json on stdin/stdout.
 * It runs on whatever login the installed `claude` CLI has (the Pro/Max
 * subscription); no API key is read or passed.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";

export interface ClaudeOptions {
  /** Executable, default `claude`. */
  command?: string;
  cwd: string;
  model: string;
  /** Directory for the prompt and config files handed to the CLI. */
  scratch: string;
  /** Replaces Claude Code's system prompt (quick path: small and fast). */
  systemPrompt?: string;
  /** Added to Claude Code's own system prompt (full path). */
  appendSystemPrompt?: string;
  /** Built-in tools to expose: "" for none, or e.g. "Read,Grep,Glob". Unset: every tool the CLI has (a full session). */
  tools?: string;
  allowedTools?: string[];
  /** Permission rules that are refused whatever else is allowed, e.g. `Read(./.env)`. */
  disallowedTools?: string[];
  /** MCP servers; only these are loaded, unless `userMcp` is set. */
  mcp?: Record<string, { type: "http"; url: string; headers?: Record<string, string> }>;
  /** Also load the MCP servers the user has set up for Claude Code (their settings, their plugins, the project's .mcp.json). */
  userMcp?: boolean;
  /** Keep skills and slash commands. Off for the preview's tasks, which must not be steered by either. */
  slashCommands?: boolean;
  /** What a subagent writes arrives as messages tagged with the Agent call it belongs to. */
  subagentText?: boolean;
  /** Settings read after the user's and the project's own, so they win, e.g. `{ permissions: { defaultMode: "default" } }`. */
  settings?: Record<string, unknown>;
  /** Which settings files the CLI reads: "" for none, "project" for CLAUDE.md and project settings, "user,project,local" for everything Claude Code itself reads. */
  settingSources?: string;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  /** Keep the session on disk so `resume` can pick it up later. Off for one-shot tasks. */
  persist?: boolean;
  /** Session id of a conversation to continue. */
  resume?: string;
  /** MCP tool the CLI asks before anything that is not pre-allowed, e.g. `mcp__codecork__approve`. */
  permissionTool?: string;
  /** Stream text as it is written (stream_event messages), for the chat. */
  partialMessages?: boolean;
  /** Drop ANTHROPIC_API_KEY so the subscription login is used. */
  subscriptionOnly?: boolean;
  env?: NodeJS.ProcessEnv;
}

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } };

/** The subset of stream-json output this extension reads. */
export interface ClaudeMessage {
  type: string;
  subtype?: string;
  is_error?: boolean;
  result?: string;
  duration_api_ms?: number;
  total_cost_usd?: number;
  session_id?: string;
  message?: { content?: AssistantBlock[] | ResultBlock[]; usage?: TokenUsage; model?: string };
  usage?: TokenUsage;
  modelUsage?: Record<string, { contextWindow?: number; costUSD?: number }>;
  /** Set on what a subagent says and does: the id of the Agent (or Task) call that started it. */
  parent_tool_use_id?: string | null;
  /** Beside a tool result: what the tool did, as data (for Edit and Write, the file as it was before). */
  tool_use_result?: unknown;
  [key: string]: unknown;
}

export interface TokenUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

/** What a tool returned, as the CLI reports it back in a `user` message. */
export interface ResultBlock {
  type: "tool_result";
  tool_use_id: string;
  content?: string | { type: string; text?: string }[];
  is_error?: boolean;
}

export type AssistantBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> };

interface Events {
  message: [msg: ClaudeMessage];
  exit: [code: number | null, stderr: string];
}

/** A question put to the CLI itself (not to the model) that is waiting for its answer. */
interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

let seq = 0;

export class ClaudeProcess extends EventEmitter<Events> {
  readonly id = ++seq;
  readonly startedAt = Date.now();
  private readonly child: ChildProcessWithoutNullStreams;
  private buffer = "";
  private stderr = "";
  private files: string[] = [];
  private readonly pending = new Map<string, Pending>();
  private asked = 0;
  exited = false;
  /** Resolves when the CLI has booted and is waiting for input. */
  readonly ready: Promise<void>;
  /**
   * Resolves when the process has ended, however it ended (never rejects). Until then it still works in its
   * folder, and on Windows a folder somebody works in cannot be moved or deleted.
   */
  readonly ended: Promise<void>;

  constructor(readonly opts: ClaudeOptions) {
    super();
    const args = this.args();
    const env = { ...process.env, ...opts.env };
    if (opts.subscriptionOnly !== false) {
      delete env.ANTHROPIC_API_KEY;
      delete env.ANTHROPIC_AUTH_TOKEN;
    }
    // npm installs `claude.cmd` on Windows, which only a shell can launch. Every
    // argument here is a plain token or a file path, so shell quoting is safe.
    const win = process.platform === "win32";
    const command = opts.command ?? "claude";
    // Under a shell a path with a space in it ("C:\Users\Jo Smith\...") needs its own quotes.
    this.child = spawn(win && /\s/.test(command) && !command.startsWith('"') ? `"${command}"` : command, args, {
      cwd: opts.cwd,
      env,
      shell: win,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.ready = new Promise((resolve, reject) => {
      const onFirst = (): void => {
        this.child.stdout.off("data", onFirst);
        resolve();
      };
      this.child.stdout.on("data", onFirst);
      this.child.once("error", reject);
      this.child.once("exit", () => reject(new Error(`claude exited before it was ready: ${this.stderr.trim().slice(-400)}`)));
    });
    this.ready.catch(() => undefined);
    this.ended = new Promise((resolve) => this.once("exit", () => resolve()));

    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.onData(chunk));
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-4000);
    });
    this.child.on("error", (err) => {
      this.stderr += String(err);
      this.finish(null);
    });
    this.child.on("exit", (code) => this.finish(code));
    this.child.stdin.on("error", () => undefined);
  }

  private args(): string[] {
    const o = this.opts;
    const file = (name: string, content: string): string => {
      const p = path.join(o.scratch, `${process.pid}-${this.id}-${name}`);
      // The MCP file holds the address of this session's tools: nobody else on the machine reads it.
      fs.mkdirSync(o.scratch, { recursive: true, mode: 0o700 });
      fs.writeFileSync(p, content, { mode: 0o600 });
      this.files.push(p);
      return p;
    };
    const args = [
      "-p",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--verbose",
      "--model", o.model,
      ...(o.persist ? [] : ["--no-session-persistence"]),
      ...(o.slashCommands ? [] : ["--disable-slash-commands"]),
      ...(o.userMcp ? [] : ["--strict-mcp-config"]),
      "--setting-sources", o.settingSources ?? "",
      ...(o.tools === undefined ? [] : ["--tools", o.tools]),
    ];
    if (o.systemPrompt !== undefined) args.push("--system-prompt-file", file("system.txt", o.systemPrompt));
    if (o.appendSystemPrompt !== undefined) args.push("--append-system-prompt-file", file("append.txt", o.appendSystemPrompt));
    if (o.mcp) args.push("--mcp-config", file("mcp.json", JSON.stringify({ mcpServers: o.mcp })));
    if (o.allowedTools?.length) args.push("--allowedTools", o.allowedTools.join(","));
    if (o.disallowedTools?.length) args.push("--disallowedTools", o.disallowedTools.join(","));
    if (o.effort) args.push("--effort", o.effort);
    if (o.resume) args.push("--resume", o.resume);
    if (o.permissionTool) args.push("--permission-prompt-tool", o.permissionTool);
    if (o.partialMessages) args.push("--include-partial-messages");
    if (o.subagentText) args.push("--forward-subagent-text");
    // As a file: JSON does not survive a Windows shell's quoting.
    if (o.settings) args.push("--settings", file("settings.json", JSON.stringify(o.settings)));
    // On Windows an empty argument vanishes under shell quoting; spell it out.
    return process.platform === "win32" ? args.map((a) => (a === "" ? '""' : /\s/.test(a) ? `"${a}"` : a)) : args;
  }

  send(content: ContentBlock[]): void {
    if (this.exited) throw new Error("claude process has exited");
    this.child.stdin.write(`${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`);
  }

  /**
   * Asks the CLI itself something over the same pipe: `initialize` for the commands, skills and agents it offers,
   * `mcp_status` for its MCP servers. The model never sees these. Rejects when the CLI does not answer.
   */
  request<T = Record<string, unknown>>(request: Record<string, unknown>, timeout = 20_000): Promise<T> {
    if (this.exited) return Promise.reject(new Error("claude process has exited"));
    const id = `codecork-${this.id}-${++this.asked}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("Claude did not answer in time"));
      }, timeout);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.child.stdin.write(`${JSON.stringify({ type: "control_request", request_id: id, request })}\n`);
    });
  }

  /** An answer to `request`. Returns false for a message that is not one. */
  private answered(msg: ClaudeMessage): boolean {
    if (msg.type !== "control_response") return false;
    const r = msg.response as { request_id?: unknown; subtype?: unknown; response?: unknown; error?: unknown } | undefined;
    const id = typeof r?.request_id === "string" ? r.request_id : "";
    const waiting = this.pending.get(id);
    if (!waiting) return true;
    this.pending.delete(id);
    clearTimeout(waiting.timer);
    if (r?.subtype === "success") waiting.resolve(r.response ?? {});
    else waiting.reject(new Error(typeof r?.error === "string" ? r.error : "Claude refused the request"));
    return true;
  }

  kill(): void {
    if (this.exited) return;
    this.child.stdin.end();
    // A CLI that could not be started has no process behind it, and for a moment (until its error is reported) Node
    // would still send the signal, to whatever number the empty handle holds: some other program, or this app's own group.
    if (this.child.pid === undefined) return;
    if (process.platform === "win32") {
      // The child here is the shell that launched the CLI; ending only the shell would leave the CLI running.
      const killer = spawn("taskkill", ["/pid", String(this.child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      killer.once("error", () => this.child.kill());
      return;
    }
    this.child.kill();
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    for (let nl = this.buffer.indexOf("\n"); nl >= 0; nl = this.buffer.indexOf("\n")) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let msg: ClaudeMessage;
      try {
        msg = JSON.parse(line) as ClaudeMessage;
      } catch {
        // Not JSON: a stray log line. Ignore it.
        continue;
      }
      if (!msg || typeof msg !== "object" || this.answered(msg)) continue;
      this.emit("message", msg);
    }
  }

  private finish(code: number | null): void {
    if (this.exited) return;
    this.exited = true;
    for (const waiting of this.pending.values()) {
      clearTimeout(waiting.timer);
      waiting.reject(new Error("claude process has exited"));
    }
    this.pending.clear();
    for (const f of this.files) fs.rm(f, { force: true }, () => undefined);
    this.emit("exit", code, this.stderr);
  }
}
