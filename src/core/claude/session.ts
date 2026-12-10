/**
 * What a Claude Code session offers besides the model: slash commands and skills, subagents, plugins and MCP
 * servers. The CLI says it in three places, and this file reads all three into one shape:
 *   - its answer to `initialize` (commands and agents, with their descriptions), asked as soon as a process starts;
 *   - `system/init`, sent at the start of every turn (names, plugins, the state of each MCP server);
 *   - its answer to `mcp_status` (the same servers with the reason one failed).
 * Everything here is data from another program: each field is checked and capped before it is kept.
 */

export interface SlashCommand {
  /** Without the slash: "compact", "review", "my-plugin:deploy". */
  name: string;
  description: string;
  /** What to type after it, e.g. "<name>". */
  hint?: string;
  /** A skill is something the agent can also pick up by itself; a command only runs when typed. Unset until the CLI has said which. */
  kind?: "skill" | "command";
  /** Where it comes from, in words: "project", "user", "built in", or a plugin's name. */
  source: string;
  aliases?: string[];
}

export interface AgentInfo {
  name: string;
  description: string;
  model?: string;
  source: string;
}

export interface PluginInfo {
  name: string;
  /** "name@marketplace" as the CLI knows it. */
  source?: string;
  version?: string;
}

export type ServerStatus = "connected" | "failed" | "needs-auth" | "pending" | "disabled";

export interface ServerInfo {
  /** As the tools are named: "github", or "plugin:tools:github" for one a plugin brought. */
  name: string;
  status: ServerStatus;
  /** "user", "project", "local", or the plugin it came with. */
  source: string;
  /** Why it failed, in the CLI's words. */
  error?: string;
  /** How many tools it offers, once known. */
  tools?: number;
  /** Where it is reached: a URL, or the command that starts it. */
  target?: string;
}

export interface Capabilities {
  commands: SlashCommand[];
  agents: AgentInfo[];
  plugins: PluginInfo[];
  servers: ServerInfo[];
  /** Commands the CLI itself says only make sense in a terminal. */
  terminalOnly: string[];
  /** The CLI's version. */
  version?: string;
  /** False until a process has answered: the lists are empty because nothing is known yet, not because there is nothing. */
  known: boolean;
  /**
   * True once a chat has had a turn. Only then has the CLI said which commands are skills and listed its plugins
   * in full; before that the plugins are the ones whose names show up in front of a command, helper or server.
   */
  complete?: boolean;
}

export function noCapabilities(): Capabilities {
  return { commands: [], agents: [], plugins: [], servers: [], terminalOnly: [], known: false };
}

const MAX_LIST = 2000;
const MAX_NAME = 200;
const MAX_TEXT = 600;

const str = (v: unknown, cap: number): string => (typeof v === "string" ? v.slice(0, cap) : "");
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v.slice(0, MAX_LIST) : []);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
/** A name is shown as text and typed back to the CLI: no spaces, no control characters. */
const name = (v: unknown): string => {
  const s = str(v, MAX_NAME);
  return /^[^\s\x00-\x1f]+$/.test(s) ? s : "";
};

/** "my-plugin:deploy" -> "my-plugin"; "" when the name has no plugin in front. */
function pluginOf(n: string): string {
  const at = n.indexOf(":");
  return at > 0 ? n.slice(0, at) : "";
}

/** The CLI ends a description with where the command lives, e.g. " (project)". That is shown apart, not twice. */
function splitEnding(description: string, ending: string): { text: string; where: string } {
  const where = /^\s*\((.+)\)\s*$/.exec(ending)?.[1] ?? "";
  const text = ending && description.endsWith(ending) ? description.slice(0, -ending.length) : description;
  return { text: text.trim(), where };
}

/** The commands and agents in the CLI's answer to `initialize`. */
export function fromInitialize(response: unknown): Pick<Capabilities, "commands" | "agents" | "version"> {
  const r = obj(response);
  const commands: SlashCommand[] = [];
  const seen = new Set<string>();
  for (const raw of list(r.commands)) {
    const c = obj(raw);
    const n = name(c.name);
    if (!n || seen.has(n)) continue;
    seen.add(n);
    const { text, where } = splitEnding(str(c.description, MAX_TEXT), str(c.descriptionEnding, 80));
    const aliases = list(c.aliases).map(name).filter(Boolean).slice(0, 8);
    commands.push({
      name: n,
      description: text,
      hint: str(c.argumentHint, 120) || undefined,
      source: c.builtin === true ? "built in" : pluginOf(n) || where || "user",
      aliases: aliases.length ? aliases : undefined,
    });
  }
  const agents: AgentInfo[] = [];
  for (const raw of list(r.agents)) {
    const a = obj(raw);
    const n = name(a.name);
    if (!n) continue;
    agents.push({ name: n, description: str(a.description, MAX_TEXT), model: str(a.model, 80) || undefined, source: pluginOf(n) || "" });
  }
  return { commands, agents, version: str(r.claude_code_version, 40) || undefined };
}

const STATUS: Record<string, ServerStatus> = { connected: "connected", failed: "failed", "needs-auth": "needs-auth", pending: "pending", disabled: "disabled" };

/** One MCP server as the CLI describes it (in `system/init`, or with more detail in `mcp_status`). */
function server(raw: unknown): ServerInfo | null {
  const s = obj(raw);
  const n = str(s.name, MAX_NAME);
  if (!n) return null;
  const config = obj(s.config);
  const plugin = /^plugin:([^:]+):/.exec(n)?.[1];
  const scope = str(s.scope, 40);
  const from = str(s.source, 40);
  const target = str(config.url, 300) || [str(config.command, 200), ...list(config.args).map((a) => str(a, 80))].filter(Boolean).join(" ");
  return {
    name: n,
    status: STATUS[str(s.status, 40)] ?? "pending",
    source: plugin ?? (scope && scope !== "dynamic" ? scope : from === "plugin" ? "plugin" : from || "user"),
    error: str(s.error, 300) || undefined,
    tools: Array.isArray(s.tools) ? s.tools.length : undefined,
    target: target || undefined,
  };
}

/** What `system/init` adds: which commands are skills, the plugins, the servers, and the agents by name. */
export function fromInit(message: unknown): { skills: string[]; commands: string[]; agents: string[]; plugins: PluginInfo[]; servers: ServerInfo[]; terminalOnly: string[]; version?: string } {
  const m = obj(message);
  const names = (v: unknown): string[] => list(v).map(name).filter(Boolean);
  const plugins: PluginInfo[] = [];
  for (const raw of list(m.plugins)) {
    const p = obj(raw);
    const n = name(p.name);
    if (n) plugins.push({ name: n, source: str(p.source, MAX_NAME) || undefined, version: str(p.version, 40) || undefined });
  }
  return {
    skills: names(m.skills),
    commands: names(m.slash_commands),
    agents: names(m.agents),
    plugins,
    servers: list(m.mcp_servers).map(server).filter((s): s is ServerInfo => !!s),
    terminalOnly: names(m.terminal_slash_commands),
    version: str(m.claude_code_version, 40) || undefined,
  };
}

/** The servers in the CLI's answer to `mcp_status`. */
export function fromMcpStatus(response: unknown): ServerInfo[] {
  return list(obj(response).mcpServers).map(server).filter((s): s is ServerInfo => !!s);
}

/** Servers that are CodeCork's own plumbing and not something the user set up. */
const OWN = new Set(["codecork"]);

/**
 * Folds one more thing the CLI said into what is known. Lists the CLI sent whole replace the old ones; a
 * `system/init`, which only has names, keeps the descriptions already learnt and adds bare entries for the rest.
 */
export function mergeCapabilities(
  base: Capabilities,
  more: { initialize?: ReturnType<typeof fromInitialize>; init?: ReturnType<typeof fromInit>; servers?: ServerInfo[] },
): Capabilities {
  const next: Capabilities = { ...base, known: true };
  if (more.initialize) {
    // Whether each is a skill was learnt from an earlier `system/init`, if there was one.
    const kinds = new Map(base.commands.map((c) => [c.name, c.kind]));
    next.commands = more.initialize.commands.map((c) => ({ ...c, kind: kinds.get(c.name) }));
    next.agents = more.initialize.agents;
    next.version = more.initialize.version ?? next.version;
  }
  if (more.init) {
    const init = more.init;
    const skills = new Set(init.skills);
    // `system/init` may list a command under one of its other names, so each is matched by any of them.
    const isSkill = (c: SlashCommand): boolean => skills.has(c.name) || !!c.aliases?.some((a) => skills.has(a));
    const listed = new Set([...init.commands, ...init.skills]);
    // What the turn started with is what exists: a skill deleted since the process started is gone from the list.
    const exists = (c: SlashCommand): boolean => listed.size === 0 || listed.has(c.name) || !!c.aliases?.some((a) => listed.has(a));
    next.commands = next.commands.filter(exists).map((c) => ({ ...c, kind: isSkill(c) ? ("skill" as const) : ("command" as const) }));
    const have = new Set(next.commands.flatMap((c) => [c.name, ...(c.aliases ?? [])]));
    for (const n of listed) {
      if (!have.has(n)) next.commands.push({ name: n, description: "", kind: skills.has(n) ? "skill" : "command", source: pluginOf(n) });
    }
    if (init.agents.length) {
      const have = new Map(next.agents.map((a) => [a.name, a]));
      next.agents = init.agents.map((n) => have.get(n) ?? { name: n, description: "", source: pluginOf(n) });
    }
    next.plugins = init.plugins;
    next.complete = true;
    next.terminalOnly = init.terminalOnly;
    next.version = init.version ?? next.version;
    // `mcp_status` knows more about each server (why it failed, how many tools): keep that where the state has not changed.
    const before = new Map(next.servers.map((s) => [s.name, s]));
    next.servers = init.servers.map((s) => {
      const old = before.get(s.name);
      return old && old.status === s.status ? { ...old, ...s, error: s.error ?? old.error, tools: s.tools ?? old.tools, target: s.target ?? old.target, source: old.source } : s;
    });
  }
  if (more.servers) next.servers = more.servers;
  next.servers = next.servers.filter((s) => !OWN.has(s.name));
  if (!next.complete) {
    // Nothing has listed the plugins yet, but what they brought carries their names.
    const names = new Set<string>();
    for (const c of next.commands) if (pluginOf(c.name)) names.add(pluginOf(c.name));
    for (const a of next.agents) if (pluginOf(a.name)) names.add(pluginOf(a.name));
    for (const s of next.servers) {
      const plugin = /^plugin:([^:]+):/.exec(s.name)?.[1];
      if (plugin) names.add(plugin);
    }
    next.plugins = [...names].sort().map((n) => ({ name: n }));
  }
  return next;
}
