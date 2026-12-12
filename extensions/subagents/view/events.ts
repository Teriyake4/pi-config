import type { ExtensionAPI } from "../../../core/pi/index.ts";
import type { HarnessRuntime } from "../../../core/runtime/index.ts";
import { subscribeChildActivity, type ChildActivity } from "../activity.ts";

/**
 * Versioned, read-only lifecycle channel on `pi.events`. Payloads carry identities and statuses
 * only: no summaries, transcript text, activity strings, approval or command content, and no
 * callbacks or handles that could act on a child.
 */
export const LIFECYCLE_CHANNEL = "subagents.lifecycle.v1";
export type LifecycleEvent = Readonly<
  | { version: 1; type: "state"; rootId: string; parentId: string; childId: string; runId?: string; status: string }
  | { version: 1; type: "settled"; rootId: string; parentId: string; childId: string; runId: string; status: "completed" | "interrupted" | "failed" }
  | { version: 1; type: "closed"; rootId: string; reason: "shutdown" | "error" }
>;

export function projectLifecycle(event: ChildActivity): LifecycleEvent | undefined {
  const base = { version: 1 as const, rootId: event.rootId, parentId: event.parentId, childId: event.childId };
  if (event.type === "state") return Object.freeze({ ...base, type: "state", status: event.status, ...(event.runId ? { runId: event.runId } : {}) });
  if (event.type === "settled") return Object.freeze({ ...base, type: "settled", runId: event.runId, status: event.status });
  return undefined;
}

/** Root-bound publisher. Any projection or emit failure closes the stream rather than leaking state. */
export function installLifecycleBus(pi: ExtensionAPI, runtime: HarnessRuntime, signal: AbortSignal,
  onSettled?: (event: Extract<LifecycleEvent, { type: "settled" }>) => void): () => void {
  if (signal.aborted || runtime.scope.agentId !== runtime.scope.rootAgentId || typeof pi.events?.emit !== "function") return () => {};
  const rootId = runtime.scope.rootAgentId;
  let closed = false;
  let stop = () => {};
  const close = (reason: "shutdown" | "error") => {
    if (closed) return;
    closed = true;
    stop();
    signal.removeEventListener("abort", onAbort);
    try { pi.events.emit(LIFECYCLE_CHANNEL, Object.freeze({ version: 1, type: "closed", rootId, reason })); } catch { /* Already closed. */ }
  };
  const onAbort = () => close("shutdown");
  try {
    stop = subscribeChildActivity(runtime, (activity) => {
      if (closed || signal.aborted) return;
      const event = projectLifecycle(activity);
      if (!event || event.rootId !== rootId) return;
      try { pi.events.emit(LIFECYCLE_CHANNEL, event); } catch { close("error"); return; }
      if (event.type === "settled") try { onSettled?.(event); } catch { /* Notifications cannot break the bus. */ }
    }, () => close("error"));
  } catch { return () => {}; }
  signal.addEventListener("abort", onAbort, { once: true });
  return () => close("shutdown");
}
