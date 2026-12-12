import type { HarnessRuntime } from "../../core/runtime/index.ts";
import type { AgentRecord, RunOutcome } from "../../core/sessions/index.ts";

export type ChildActivity =
  | { type: "state"; rootId: string; parentId: string; childId: string; runId?: string; status: AgentRecord["status"]; activity?: string }
  | { type: "settled"; rootId: string; parentId: string; childId: string; runId: string; status: RunOutcome["status"]; summary: string }
  | { type: "transcript"; rootId: string; parentId: string; childId: string; through: string };

/** Subscribe to the trusted supervisor, not Pi's public extension bus or transcript-authored cards. */
export function subscribeChildActivity(runtime: HarnessRuntime, receive: (event: ChildActivity) => void, onError: (error: unknown) => void): () => void {
  const rootId = runtime.scope.rootAgentId;
  if (runtime.scope.agentId !== rootId) throw new Error("Child activity requires the owning root runtime.");
  let closed = false;
  const limit = 128;
  const pending: { id: string; key?: string; project(parentId: string): ChildActivity }[] = [];
  let draining = false;
  const report = (error: unknown): void => { try { onError(error); } catch { /* Observers cannot break projection. */ } };
  const drain = async (): Promise<void> => {
    while (!closed && pending.length) {
      const { id, project } = pending.shift()!;
      try {
        const child = await runtime.sessions.requireAgent(id);
        if (!child.parentId) continue;
        let cursor = child;
        const seen = new Set<string>();
        while (cursor.id !== rootId && cursor.parentId && seen.size < 2 && !seen.has(cursor.id)) {
          seen.add(cursor.id);
          cursor = await runtime.sessions.requireAgent(cursor.parentId);
        }
        if (!closed && cursor.id === rootId) receive(project(child.parentId));
      } catch (error) { if (!closed) report(error); }
    }
    draining = false;
  };
  const enqueue = (id: string, project: (parentId: string) => ChildActivity, key?: string): void => {
    if (id === rootId || closed) return;
    const last = pending.at(-1);
    if (key !== undefined && last?.key === key && last.id === id) last.project = project;
    else {
      if (pending.length >= limit) {
        stop();
        report(new Error("Child activity backlog exceeded its limit; subscribe again and reconcile from a baseline."));
        return;
      }
      pending.push({ id, project, ...(key !== undefined ? { key } : {}) });
    }
    if (!draining) { draining = true; queueMicrotask(() => { void drain(); }); }
  };
  const off = [
    runtime.events.subscribe("agent.changed", (record) => {
      const { id: childId, activeRunId: runId, status, latestActivity: activity } = record;
      enqueue(childId, (parentId) => ({ type: "state", rootId, parentId, childId, status, ...(runId ? { runId } : {}), ...(activity ? { activity } : {}) }), `state:${status}:${runId ?? ""}`);
    }),
    runtime.events.subscribe("run.settled", ({ agentId: childId, runId, status, summary }) => {
      enqueue(childId, (parentId) => ({ type: "settled", rootId, parentId, childId, runId, status, summary }));
    }),
    runtime.events.subscribe("transcript.changed", ({ agentId: childId, through }) => {
      enqueue(childId, (parentId) => ({ type: "transcript", rootId, parentId, childId, through }), "transcript");
    }),
  ];
  const stop = () => { closed = true; pending.length = 0; for (const unsubscribe of off) unsubscribe(); runtime.native?.signal.removeEventListener("abort", stop); };
  runtime.native?.signal.addEventListener("abort", stop, { once: true });
  if (runtime.native?.signal.aborted) stop();
  return stop;
}
