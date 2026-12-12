import { piToolNamesFor } from "../tools/index.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createEventChannel } from "../events.ts";
import type { AgentRunner, InputReceipt, RunnerEvents } from "../sessions/index.ts";
import type { NativeHostPorts } from "../runtime/native-services.ts";

export class NativeRootCapabilityError extends Error {}
export interface NativeRootRunner extends AgentRunner {
  prepareGuardedStop(): () => Promise<void>;
  readonly capabilities: {
    readonly inputAcknowledgement: "request-only";
    readonly clearQueuedInput: false;
    readonly promptUntilSettled: false;
  };
}

type Listener = (event: any, context: ExtensionContext) => void | Promise<void>;
// This is an event subscription bridge, NOT coordinator discovery. Pi's public on()
// has no unsubscribe. Inert handlers survive until Pi discards this extension generation.
const bridges = new WeakMap<ExtensionAPI, Map<string, Set<Listener>>>();
export function onNativeEvent(host: NativeHostPorts, name: "before_agent_start" | "message_end" | "agent_settled" | "agent_start" | "agent_end" | "session_before_tree" | "session_before_compact" | "session_compact" | "session_compact_failed" | "model_select" | "context", listener: Listener, options: { readonly allowBindingMismatch?: () => boolean } = {}): () => void {
  let bridge = bridges.get(host.pi);
  if (!bridge) { bridge = new Map(); bridges.set(host.pi, bridge); }
  let listeners = bridge.get(name);
  if (!listeners) {
    listeners = new Set(); bridge.set(name, listeners);
    const active = listeners;
    // Event names and signatures above are pinned SDK public events. The erased
    // overload is local to this bridge; no private runtime or runner is accessed.
    (host.pi.on as (name: string, handler: Listener) => void)(name, async (event, context) => {
      for (const handler of [...active]) await handler(event, context);
    });
  }
  const guarded: Listener = async (event, context) => {
    const manager = context.sessionManager;
    if (host.signal.aborted || manager !== host.history.sessionManager) return;
    const allowMismatch = host.binding.file !== undefined && options.allowBindingMismatch?.() === true;
    if (!allowMismatch && (manager.getSessionId() !== host.binding.id || context.cwd !== host.binding.cwd ||
        manager.getCwd() !== host.binding.cwd || manager.getSessionFile() !== host.binding.file)) return;
    await listener(event, context);
  };
  listeners.add(guarded);
  return () => { listeners.delete(guarded); };
}

/** Public native root controls. Dispatch receipts are requests, NOT Pi preflight acknowledgements. */
export function createNativeRootRunner(host: NativeHostPorts, options: {
  cancelFor(): Promise<void>;
  validateTools(ids: readonly string[]): Promise<void>;
  abortTimeoutMs?: number;
}): NativeRootRunner {
  const events = createEventChannel<RunnerEvents>();
  let closed = false;
  const waiters = new Set<{ guarded: boolean; resolve(): void; reject(error: Error): void }>();
  const receipts = new Map<string, { text: string; intent: string; receipt: InputReceipt }>();
  let activeTurn: object | undefined;
  // Pi's public pending count omits the TUI's compaction buffer. A failed flush
  // can restore that buffer after the completion event, so no lifecycle event
  // or subsequent turn proves it is empty. Keep this fence for this lifetime.
  let hiddenBufferPossible = false;
  const fenceHiddenBuffer = () => { hiddenBufferPossible = true; activeTurn = undefined; };
  const off = [
    onNativeEvent(host, "agent_start", () => {
      activeTurn = {};
      for (const waiter of waiters) if (waiter.guarded) waiter.reject(new Error("Another Pi turn started before stop was acknowledged."));
    }),
    onNativeEvent(host, "agent_end", () => { activeTurn = undefined; }),
    onNativeEvent(host, "session_before_tree", fenceHiddenBuffer),
    onNativeEvent(host, "session_before_compact", fenceHiddenBuffer),
    onNativeEvent(host, "session_compact", fenceHiddenBuffer),
    onNativeEvent(host, "session_compact_failed", fenceHiddenBuffer),
    onNativeEvent(host, "agent_settled", (event) => {
      activeTurn = undefined;
      for (const waiter of waiters) {
        if (waiter.guarded && event.aborted !== true) waiter.reject(new Error("Pi did not confirm the guarded abort."));
        else waiter.resolve();
      }
    }),
  ];
  const requireLive = (): void => {
    host.signal.throwIfAborted();
    if (closed) throw new Error("Native root adapter is closed.");
  };
  return {
    agentId: host.binding.rootAgentId, kind: "interactive", events: events.source,
    capabilities: Object.freeze({ inputAcknowledgement: "request-only", clearQueuedInput: false, promptUntilSettled: false }),
    async submit(input, cancellation) {
      requireLive(); cancellation?.signal?.throwIfAborted();
      const prior = receipts.get(input.id);
      if (prior) {
        if (prior.text !== input.text || prior.intent !== input.intent) throw new Error("Native input ID reused with different content.");
        return prior.receipt;
      }
      if (!input.id || !input.text.trim() || !["steer", "followUp"].includes(input.intent)) throw new Error("Invalid native input request.");
      // No fabricated delivered/cancelled events: native extensions have neither
      // preflightResult nor an exact input ID on public message events.
      const receipt: InputReceipt = { id: input.id, agentId: host.binding.rootAgentId, disposition: host.context.isIdle() ? "started" : "queued" };
      host.pi.sendUserMessage(input.text, { deliverAs: input.intent, expandPromptTemplates: false });
      receipts.set(input.id, { text: input.text, intent: input.intent, receipt });
      return receipt;
    },
    async promptUntilSettled() { throw new NativeRootCapabilityError("Native root cannot acknowledge a particular input through public Pi extension APIs; use request-only submit()."); },
    async clearQueuedInput() { throw new NativeRootCapabilityError("Pi 1.4.0 public extension APIs cannot extract or clear native input queues. Use Pi's native queue controls; no draft was restored or queue cleared."); },
    abortAndWait: () => abortAndWait(),
    prepareGuardedStop() {
      requireLive();
      const turn = activeTurn;
      ensureOwnedTurn(turn);
      return () => abortAndWait(turn);
    },
    async setVisibleTools(ids) { requireLive(); await options.validateTools(ids); requireLive(); host.pi.setActiveTools(piToolNamesFor(ids)); },
    async close() {
      if (closed) return;
      closed = true; for (const unsubscribe of off) unsubscribe();
      // Closing this adapter NEVER closes/aborts Pi, its UI, or its native queues.
      for (const waiter of [...waiters]) waiter.reject(new Error("Native adapter closed before abort acknowledgement."));
      events.publish("exited", { agentId: host.binding.rootAgentId, reason: "Native harness adapter disposed; Pi remains owned by the host." });
    },
  };

  async function abortAndWait(turn?: object): Promise<void> {
    requireLive();
    const errors: unknown[] = [];
    try { await options.cancelFor(); } catch (error) { errors.push(error); }
    requireLive();
    if (!turn && host.context.isIdle()) {
      host.context.abort();
      if (errors.length) throw new AggregateError(errors, "Native model is idle, but command/approval cancellation failed.");
      return;
    }
    if (turn) ensureOwnedTurn(turn);
    let resolve!: () => void;
    let reject!: (reason: Error) => void;
    const settled = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    const waiter = { guarded: turn !== undefined, resolve, reject };
    const aborted = (): void => reject(new Error("Native session replaced before abort acknowledgement."));
    waiters.add(waiter);
    host.signal.addEventListener("abort", aborted, { once: true });
    const timer = setTimeout(() => reject(new Error("Native Pi did not acknowledge abort with agent_settled; native queued inputs were not extracted.")), options.abortTimeoutMs ?? 10000);
    try {
      if (turn) ensureOwnedTurn(turn);
      host.context.abort();
      await settled;
      if (errors.length) throw new AggregateError(errors, "Native abort acknowledged, but command/approval cancellation failed.");
    } finally { clearTimeout(timer); waiters.delete(waiter); host.signal.removeEventListener("abort", aborted); }
  }

  function ensureOwnedTurn(turn: object | undefined): asserts turn is object {
    if (hiddenBufferPossible) {
      throw new NativeRootCapabilityError("Selected interrupt is disabled for this session after compaction or tree navigation: Pi cannot confirm its TUI buffer is empty. No native abort was requested.");
    }
    if (!turn || turn !== activeTurn || host.context.isIdle()) {
      throw new NativeRootCapabilityError("Cannot confirm the same active, non-compacting Pi turn; no native abort was requested.");
    }
    if (host.context.hasPendingMessages()) {
      throw new NativeRootCapabilityError("Pi has pending messages at the stop boundary; no native abort was requested. Resolve them with Pi’s native controls first.");
    }
  }
}
