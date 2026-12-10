/**
 * The editor tools Claude calls on the full path, served as a minimal MCP
 * server (JSON-RPC over HTTP, one JSON response per POST).
 *
 * Each Claude process gets its own URL, /mcp/<session>, so a tool call can be
 * tied to the task that process is running. The session id is an unguessable
 * token and requests carrying an Origin header (browsers) are refused.
 */
import { randomBytes } from "node:crypto";
import * as http from "node:http";
import type { AddressInfo } from "node:net";

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ToolResult {
  text: string;
  isError?: boolean;
}

export type ToolHandler = (name: string, args: Record<string, unknown>) => Promise<ToolResult>;

export const SERVER_NAME = "codecork";

export const TOOLS: ToolDef[] = [
  {
    name: "open_file",
    description: "Open a file in the user's editor and scroll to a line. Use before editing a file the user has not seen yet.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", description: "Path relative to the project root" }, line: { type: "integer", description: "1-based line to reveal" } },
      required: ["path"],
    },
  },
  {
    name: "highlight",
    description: "Briefly tint a range of lines in the editor to show the user what you are about to change.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, start_line: { type: "integer" }, end_line: { type: "integer" } },
      required: ["path", "start_line", "end_line"],
    },
  },
  {
    name: "edit",
    description:
      "Replace text in a file. The change is typed into the user's editor with a visible cursor and saved if the file still parses. `old_text` must match the file exactly and identify one place; include a little surrounding context to make it unique, or pass `near_line`. Keep each edit small and make sure the file is syntactically valid after it.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path relative to the project root" },
        old_text: { type: "string", description: "Exact text to replace" },
        new_text: { type: "string", description: "Replacement text" },
        near_line: { type: "integer", description: "1-based line near the intended match, used when old_text occurs more than once" },
      },
      required: ["path", "old_text", "new_text"],
    },
  },
  {
    name: "create_file",
    description: "Create a new file with the given contents and open it in the editor. Fails if the file exists; use `edit` for existing files.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, text: { type: "string" } },
      required: ["path", "text"],
    },
  },
  {
    name: "show_diff",
    description: "Open a side-by-side diff of everything you changed in a file during this task. Use after a large rewrite.",
    inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  },
  {
    name: "update_plan",
    description:
      "Show the user your plan for this request as a short checklist, and keep it current. Call it once at the start of any task with three or more steps, then again each time a step starts or finishes. Send the whole list every time. Exactly one item should be `active` while you work.",
    inputSchema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          items: {
            type: "object",
            properties: { text: { type: "string", description: "A few words, imperative" }, status: { type: "string", enum: ["pending", "active", "done"] } },
            required: ["text", "status"],
          },
        },
      },
      required: ["items"],
    },
  },
];

/** Answers the CLI's permission prompts. Not listed to the model as something to call itself. */
export const APPROVE_TOOL = "approve";
const APPROVE_DEF: ToolDef = {
  name: APPROVE_TOOL,
  description: "Internal: asks the user whether a tool call may run.",
  inputSchema: { type: "object", properties: { tool_name: { type: "string" }, input: { type: "object" }, tool_use_id: { type: "string" } }, required: ["tool_name", "input"] },
};

interface Rpc {
  jsonrpc: "2.0";
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
}

const PROTOCOL = "2025-06-18";

export class McpServer {
  private server?: http.Server;
  private readonly sessions = new Map<string, ToolHandler | null>();
  port = 0;

  async start(): Promise<number> {
    // A client that goes away mid-request (a stopped turn kills the CLI) must not take the app down with it.
    const server = http.createServer((req, res) => void this.onRequest(req, res).catch(() => res.destroy()));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    this.port = (server.address() as AddressInfo).port;
    return this.port;
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = undefined;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** Reserves a session for a process that has no task yet. */
  open(): { id: string; url: string } {
    const id = randomBytes(18).toString("base64url");
    this.sessions.set(id, null);
    return { id, url: `http://127.0.0.1:${this.port}/mcp/${id}` };
  }

  bind(id: string, handler: ToolHandler): void {
    this.sessions.set(id, handler);
  }

  close(id: string): void {
    this.sessions.delete(id);
  }

  private async onRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const match = /^\/mcp\/([\w-]+)$/.exec((req.url ?? "").split("?")[0] ?? "");
    const id = match?.[1];
    if (!id || !this.sessions.has(id) || req.headers.origin) {
      res.writeHead(404).end();
      return;
    }
    if (req.method !== "POST") {
      // No server-initiated stream is offered.
      res.writeHead(405, { allow: "POST" }).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    let payload: Rpc | Rpc[];
    try {
      payload = JSON.parse(body) as Rpc | Rpc[];
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
      return;
    }
    const calls = Array.isArray(payload) ? payload : [payload];
    if (calls.length === 0 || calls.some((c) => !c || typeof c !== "object" || Array.isArray(c))) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }));
      return;
    }
    const replies = (await Promise.all(calls.map((c) => this.handle(id, c)))).filter((r) => r !== null);
    if (replies.length === 0) {
      res.writeHead(202).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(Array.isArray(payload) ? replies : replies[0]));
  }

  private async handle(session: string, rpc: Rpc): Promise<object | null> {
    if (rpc.id === undefined || rpc.id === null) return null; // notification
    const ok = (result: unknown): object => ({ jsonrpc: "2.0", id: rpc.id, result });
    switch (rpc.method) {
      case "initialize":
        return ok({
          protocolVersion: typeof rpc.params?.protocolVersion === "string" ? rpc.params.protocolVersion : PROTOCOL,
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: "0.1.0" },
        });
      case "ping":
        return ok({});
      case "tools/list":
        return ok({ tools: [...TOOLS, APPROVE_DEF] });
      case "tools/call": {
        const name = typeof rpc.params?.name === "string" ? rpc.params.name : "";
        const given = rpc.params?.arguments;
        const args = (given && typeof given === "object" && !Array.isArray(given) ? given : {}) as Record<string, unknown>;
        const handler = this.sessions.get(session);
        let result: ToolResult;
        if (!handler) result = { text: "No task is attached to this session.", isError: true };
        else if (name !== APPROVE_TOOL && !TOOLS.some((t) => t.name === name)) result = { text: `Unknown tool: ${name}`, isError: true };
        else {
          try {
            result = await handler(name, args);
          } catch (err) {
            result = { text: (err as Error).message, isError: true };
          }
        }
        return ok({ content: [{ type: "text", text: result.text }], isError: result.isError ?? false });
      }
      default:
        return { jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: `Method not found: ${rpc.method}` } };
    }
  }
}
