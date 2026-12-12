import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { HarnessRuntime } from "../../../core/runtime/index.ts";
import type { AgentRecord, InputMessage } from "../../../core/sessions/index.ts";
import { createTranscriptIndex } from "../../../core/sessions/transcripts.ts";
import { registerAgentsMenu, type AgentsViewBound } from "../../../extensions/subagents/view/menu.ts";
import { installBackgroundWidget } from "../../../extensions/subagents/view/widget.ts";
import { installFleetView } from "../../../extensions/subagents/view/fleet.ts";

// Only the broker data is synthetic; Pi provides command dispatch, focus, and all UI controls.
export default function (pi: ExtensionAPI): void {
  const trace = process.env.AGENTS_PTY_WIDGET_TRACE;
  const record = (line: string) => { if (trace) appendFileSync(trace, `${line}\n`); };
  const model = { provider: "agents-pty-offline", id: "fixture" };
  const root: AgentRecord = {
    id: "pty-root", level: 1, task: "PTY root", model, workspaceId: "fixture", workingCopyId: "fixture",
    session: { id: "root", file: "root.jsonl" }, profileId: "fixture", policyRevision: "fixture",
    status: "idle", updatedAt: new Date(0).toISOString(),
  };
  const child: AgentRecord = {
    ...root, id: "pty-child", name: "pty-child", level: 2, parentId: root.id, task: "PTY test child",
    session: { id: "child", file: "child.jsonl" },
    ...(trace ? { status: "running", activeRunId: "fixture-run" } : {}),
  };
  const decoy: AgentRecord = {
    ...root, id: "pty-other", name: "pty-other", level: 2, parentId: root.id, task: "Other PTY child", session: { id: "other", file: "other.jsonl" },
    updatedAt: new Date(1000).toISOString(), // most recent activity: listed first
  };
  const nested: AgentRecord = {
    ...root, id: "pty-nested", name: "pty-nested", level: 3, parentId: child.id, task: "PTY nested child", session: { id: "nested", file: "nested.jsonl" },
  };
  const agents = [root, decoy, child, nested];
  const transcripts = createTranscriptIndex({
    canRead: async (receiver, target) => receiver === root.id && (target === child.id || target === nested.id),
    source: {
      listThreads: async () => [],
      readEntries: async id => [{ entryId: `${id}-entry`, role: "assistant", completed: true, visible: true,
        blocks: [{ kind: "text", text: id === nested.id ? "Exact nested transcript" : `Transcript head\n${"W".repeat(85)}\nTranscript tail` }] }],
    },
  });
  const runtime = {
    scope: { agentId: root.id, rootAgentId: root.id },
    sessions: {
      listAgents: async () => agents,
      readDraft: async () => [],
      isBackgroundRun: async (id: string, run: string) => id === child.id && run === child.activeRunId,
      requireAgent: async (id: string) => {
        const agent = agents.find((item) => item.id === id);
        if (!agent) throw new Error(`Unknown fixture agent: ${id}`);
        return agent;
      },
    },
    approvals: { pendingFor: async () => [] },
    transcripts,
    events: { subscribe: () => () => {} },
    ...(trace ? { native: {
      signal: new AbortController().signal,
      async sendChildInput(id: string, input: InputMessage) {
        record("child submit");
        return { agentId: id, id: input.id, disposition: "queued" as const };
      },
    } } : {}),
  } as unknown as HarnessRuntime;
  let bound: AgentsViewBound | undefined;
  const openAction = registerAgentsMenu(pi, () => {
    if (!bound) throw new Error("Agents PTY fixture has no session");
    return bound;
  }, { overlay: true });
  // Dispatch the same extension command without submitting the root editor's draft.
  pi.registerShortcut("f8", { handler: () => pi.sendUserMessage("/agents", { expandPromptTemplates: true }) });
  pi.on("session_start", (_event, ctx) => {
    const session = { runtime, context: ctx, closed: false, signal: new AbortController().signal, drafts: new Map() };
    bound = session;
    if (trace) {
      ctx.ui.onTerminalInput(data => {
        if (data === "\r" || data === "\x1b[13u") record("enter");
        return undefined;
      });
      installBackgroundWidget(runtime, ctx, (id, approval) => {
        void openAction(id, ctx, session, approval).catch(error => ctx.ui.notify(String(error), "error"));
      }, session.signal);
      installFleetView(runtime, ctx, id => {
        void openAction(id, ctx, session).catch(error => ctx.ui.notify(String(error), "error"));
      }, session.signal);
    }
    if (process.env.AGENTS_PTY_CUSTOM_FOOTER === "1") {
      ctx.ui.setFooter(tui => {
        let expanded = false;
        const lines = ["PTY custom footer top", "PTY custom footer middle", "PTY custom footer bottom"];
        const dispose = ctx.ui.onTerminalInput(data => {
          if (data !== "\x1b[24~") return; // Fixture-only F12 changes height without closing the picker.
          expanded = !expanded;
          tui.requestRender();
          return { consume: true };
        });
        return {
          render: () => expanded ? [...lines, "PTY footer extra one", "PTY footer extra two"] : lines,
          invalidate() {},
          dispose,
        };
      });
    }
    ctx.ui.notify("Agents PTY ready", "info");
  });
  if (trace) pi.on("input", () => {
    record("root submit");
    return { action: "handled" };
  });

  pi.registerProvider(model.provider, {
    baseUrl: "https://example.invalid", apiKey: "fixture", api: model.provider,
    models: [{ id: model.id, name: "Offline fixture", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 10000, maxTokens: 1000 }],
    streamSimple() { throw new Error("Agents PTY test must not submit a model prompt"); },
  });
}
