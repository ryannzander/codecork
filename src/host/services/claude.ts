/**
 * What the open project's chat sessions offer (commands, skills, helpers, plugins, MCP servers), and starting a
 * chat over. Changes to the list are pushed as `claude`/`capabilities`.
 */
import { clearedAt } from "../../core/chat";
import { noCapabilities, type Capabilities } from "../../core/claude/session";
import type { App, Service } from "../app";
import { id } from "../store";

export type { Capabilities };

export interface ClaudeApi {
  /** What chat sessions in this project offer. `refresh` asks the CLI again how its MCP servers are doing. */
  capabilities(refresh?: boolean): Promise<Capabilities>;
  /** Starts the chat over with nothing in its context. The messages stay, with a line where it was cleared. */
  clear(chat: string): Promise<{ ok: true } | { error: string }>;
}

export function claudeService(app: App): Service {
  const api: ClaudeApi = {
    capabilities: async (refresh) => {
      const s = app.session();
      if (!s) return noCapabilities();
      return refresh === true ? s.tasks.refreshCapabilities() : s.tasks.capabilities();
    },
    clear: async (chatId) => {
      const s = app.session();
      const chat = s && typeof chatId === "string" ? s.chats.get(chatId) : undefined;
      if (!s || !chat) return { error: "That chat is not open" };
      if (s.tasks.chatBusy(chat.id) || s.queues.get(chat.id)?.length) return { error: "Wait for the reply to finish, or stop it first" };
      // Nothing to forget, and no line to draw in an empty thread.
      if (chat.items.length === 0 || clearedAt(chat) === chat.items.length) return { ok: true };
      const settings = app.settings.get();
      try {
        s.tasks.clearChat(chat.id, id(), { model: chat.model ?? settings.model, permission: chat.permission ?? settings.permission });
      } catch (err) {
        return { error: (err as Error).message };
      }
      return { ok: true };
    },
  };
  return api as unknown as Service;
}
