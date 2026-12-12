import { requireSessionFile } from "../types.ts";
import { readFile, stat } from "node:fs/promises";
import { parseSessionEntries, SessionManager } from "@earendil-works/pi-coding-agent";
import type { SessionSupervisor } from "../sessions/index.ts";
import type { TranscriptEntry, TranscriptSource } from "../sessions/transcripts.ts";
import { privateFile } from "./private.ts";

export const VISIBLE_USER_ENTRY = "managed-visible-user-v1";

/** Persistent, read-only Pi projection. Authorization stays in the shared transcript service. */
export function createPiTranscriptSource(options: { sessions: SessionSupervisor; rootAgentId: string; privateStoreDirectory: string; maxFileBytes?: number }): TranscriptSource {
  return {
    async listThreads() {
      return (await options.sessions.listAgents(options.rootAgentId)).map((agent) => ({ agentId: agent.id, title: agent.task, workspaceId: agent.workspaceId, status: agent.status }));
    },
    async readEntries(sourceId) {
      const source = await options.sessions.requireAgent(sourceId);
      await privateFile(options.privateStoreDirectory, requireSessionFile(source.session));
      if ((await stat(requireSessionFile(source.session))).size > (options.maxFileBytes ?? 32 * 1024 * 1024)) throw new Error("Transcript exceeds the read budget.");
      const raw = parseSessionEntries(await readFile(requireSessionFile(source.session), "utf8"));
      const manager = SessionManager.inMemory(undefined, undefined, raw);
      if (manager.getSessionId() !== source.session.id) throw new Error("Pi transcript identity mismatch.");
      const branch = manager.getBranch();
      const originals = new Map<string, string>();
      for (const entry of branch) {
        if (entry.type !== "custom" || entry.customType !== VISIBLE_USER_ENTRY || !entry.data || typeof entry.data !== "object") continue;
        const data = entry.data as Record<string, unknown>;
        if (typeof data.entryId === "string" && typeof data.text === "string") originals.set(data.entryId, data.text);
      }
      const visible: TranscriptEntry[] = [];
      for (const entry of branch) {
        if (entry.type !== "message") continue;
        const message = entry.message;
        if (message.role !== "user" && message.role !== "assistant") continue;
        if (message.role === "assistant" && ["aborted", "error"].includes(message.stopReason)) continue;
        // Unmarked user messages may contain expanded attachments. Never guess from
        // delimiters: expose only the host-recorded original pre-transformation input.
        const text = message.role === "user" ? originals.get(entry.id) : message.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
        if (text) visible.push({ entryId: entry.id, role: message.role, completed: true, visible: true, blocks: [{ kind: "text", text }] });
      }
      return visible;
    },
  };
}
