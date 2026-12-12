import { randomUUID } from "node:crypto";
import type { HarnessRuntime } from "../runtime/index.ts";
import { subscribeChildActivity } from "../../extensions/subagents/activity.ts";
import type { ChildActivity } from "../../extensions/subagents/activity.ts";
import { RpcError } from "./rpc.ts";
import type { ObjectValue } from "./rpc.ts";

/** The shared supervisor returns only the requested owned subtree. Never format its free text. */
export async function ownedAgentStatus(runtime: HarnessRuntime, name?: string): Promise<string> {
  const root = runtime.scope.rootAgentId;
  const agents = await runtime.sessions.listAgents(root);
  const byId = new Map(agents.map(agent => [agent.id, agent]));
  const owned = agents.filter(agent => agent.id === root ? !agent.parentId :
    agent.parentId === root || (agent.parentId !== undefined && byId.get(agent.parentId)?.parentId === root));
  const label = (id: string) => id === root ? "main" : byId.get(id)?.name ?? "unnamed";
  const selected = name === undefined ? owned : owned.filter(agent => agent.id !== root && agent.name === name);
  if (name !== undefined && !selected.length) throw new RpcError(-32602, "Unknown agent in this ACP root");
  return selected.slice(0, 256).map(({ id, parentId, status, activeRunId }) =>
    `${JSON.stringify(label(id))} · ${status}${parentId ? ` · parent ${JSON.stringify(label(parentId))}` : " · root"}${activeRunId ? " · run active" : ""}`
  ).concat(selected.length > 256 ? ["[Status truncated; use /agents show <name>.]"] : []).join("\n");
}

/** Child state establishes ownership only; never grants any client-to-child capability. */
export function projectChildren(runtime: HarnessRuntime, negotiated: boolean,
  send: (type: string, fields: ObjectValue, owner?: string) => void): () => void {
  const root = runtime.scope.rootAgentId;
  const announced = new Map<string, string>();
  const cursors = new Map<string, Set<string>>();
  const cards = new Map<string, string>();
  const pending: ChildActivity[] = [];
  let closed = false, draining = false;
  const update = (type: string, fields: ObjectValue, owner?: string) => { if (!closed) send(type, fields, owner); };
  let stale = false;
  const unavailable = () => {
    if (closed || stale) return;
    stale = true;
    const toolCallId = `child-stale:${randomUUID()}`;
    update("tool_call", { toolCallId, title: "Subagent updates may be incomplete; use /agents status", kind: "other", status: "failed" });
  };
  async function announce(childId: string): Promise<boolean> {
    if (announced.has(childId)) return true;
    if (closed || announced.size >= 256) return false;
    const child = await runtime.sessions.requireAgent(childId);
    if (!child.parentId || child.level < 2 || child.level > 3) return false;
    if (child.parentId !== root) {
      const parent = await runtime.sessions.requireAgent(child.parentId);
      if (parent.parentId !== root || !(await announce(parent.id))) return false;
    }
    if (closed || announced.size >= 256) return false;
    announced.set(childId, child.parentId);
    update("subagent_update", { sessionId: childId, title: `Subagent ${child.name ?? "unnamed"}`, description: "Pi-managed child; continue through the parent" }, child.parentId === root ? undefined : child.parentId);
    return true;
  }
  async function apply(event: ChildActivity) {
    if (negotiated) {
      const announcedChild = await announce(event.childId);
      if (!announcedChild) unavailable();
      if (announcedChild && event.type === "transcript") {
        try {
          await runtime.transcripts.requireReadable(root, event.childId);
          const visible = await runtime.transcripts.readVisibleMessagesThrough(root, event.childId, event.through, 64 * 1024);
          const seen = cursors.get(event.childId) ?? new Set<string>();
          cursors.set(event.childId, seen);
          // The current service returns a prefix, not a cursor window. Its last
          // entry may be clipped; never publish or deduplicate that entry as complete.
          if (visible.truncated) unavailable();
          const complete = visible.truncated ? visible.messages.slice(0, -1) : visible.messages;
          for (const message of complete) {
            // User-role child entries cannot prove actual sending/receiving session provenance.
            if (message.role !== "assistant" || seen.has(message.entryId)) continue;
            if (seen.size >= 256) { unavailable(); break; }
            seen.add(message.entryId);
            update("agent_message_chunk", { content: { type: "text", text: message.text } }, event.childId);
          }
        } catch { /* No raw transcript or outcome-summary fallback after policy denial. */ }
      } else if (announcedChild && ((event.type === "state" && event.runId) || event.type === "settled")) {
        const state = event.type === "state" ? { state: "running" } : { state: "idle",
          ...(event.status === "completed" ? { stopReason: "end_turn" } : event.status === "interrupted" ? { stopReason: "cancelled" } : {}) };
        update("subagent_update", { sessionId: event.childId, state }, event.parentId === root ? undefined : event.parentId);
      }
    }
    if (event.type === "transcript" || !event.runId) return;
    const key = JSON.stringify([event.childId, event.runId]);
    let toolCallId = cards.get(key);
    if (!toolCallId) {
      const child = await runtime.sessions.requireAgent(event.childId);
      if (cards.size >= 256) { unavailable(); return; }
      toolCallId = `child:${randomUUID()}`;
      cards.set(key, toolCallId);
      update("tool_call", { toolCallId, title: `Subagent ${child.name ?? "unnamed"} · run`, kind: "other", status: "in_progress" });
    }
    update("tool_call_update", { toolCallId, status: event.type === "settled" ? event.status === "completed" ? "completed" : "failed" : "in_progress",
      content: [{ type: "content", content: { type: "text", text: event.status } }] });
    if (event.type === "settled") cards.delete(key);
  }
  async function drain() {
    draining = true;
    while (!closed && pending.length) {
      try { await apply(pending.shift()!); } catch { unavailable(); }
    }
    draining = false;
  }
  const unsubscribe = subscribeChildActivity(runtime, event => {
    if (closed) return;
    if (pending.length === 128) {
      const expendable = pending.findIndex(item => item.type !== "settled");
      if (expendable < 0) { unavailable(); return; }
      pending.splice(expendable, 1);
      unavailable();
    }
    pending.push(event);
    if (!draining) void drain();
  }, unavailable);
  return () => { closed = true; pending.length = 0; unsubscribe(); };
}
