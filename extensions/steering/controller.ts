import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { createEventChannel } from "../../core/events.ts";
import type { EventSource } from "../../core/events.ts";
import type { HarnessRuntime } from "../../core/runtime/index.ts";
import type { NativeHostPorts } from "../../core/runtime/native-services.ts";
import type { AgentRecord, AgentRunner, InputIntent, InputReceipt, QueuedInput, RunnerEvents } from "../../core/sessions/index.ts";
import type { AgentId, InputId, Unsubscribe } from "../../core/types.ts";

export type InputState = "submitting" | "started" | "queued" | "handled" | "delivered" | "cancelled" | "failed";

export interface TrackedInput {
  readonly agentId: AgentId;
  readonly id: InputId;
  readonly text: string;
  readonly intent: InputIntent;
  readonly state: InputState;
  readonly disposition?: InputReceipt["disposition"];
  readonly error?: string;
}

export interface InterruptionFailure {
  readonly stage: "runner" | "clear-queues" | "merge-draft" | "cancel-approvals" | "cancel-commands" | "abort" | "record-interruption";
  readonly error: unknown;
}

export interface NativeSubmission {
  readonly agentId: AgentId;
  /** Correlates our request only; public Pi message/queue events do not carry this ID. */
  readonly requestId: string;
  readonly intent: InputIntent;
  readonly acknowledgement: "request-only";
  readonly state: "submitted";
}

export interface InterruptionResult {
  readonly agentId: AgentId;
  /** Native root queues remain owned by Pi; unsent is not a queue snapshot in that case. */
  readonly queueOwnership?: "pi";
  readonly sessionId: string;
  /** Only inputs actually returned by the runner, never reconstructed from text. */
  readonly unsent: readonly QueuedInput[];
  readonly draftSaved: boolean;
  readonly aborted: boolean;
  readonly recorded: boolean;
  readonly failures: readonly InterruptionFailure[];
}

export interface SteeringEvents {
  input: TrackedInput;
  submission: NativeSubmission;
  interruption: InterruptionResult;
}

/** A view can implement this structural port using shared services, without a sibling import. */
export interface SteeringActions<Receipt = InputReceipt> {
  sendInput(request: { readonly agentId?: AgentId; readonly intent: InputIntent; readonly text: string }): Promise<Receipt>;
  interrupt(agentId?: AgentId, options?: { readonly preserveNativePending?: boolean }): Promise<InterruptionResult>;
  readDraft(agentId?: AgentId): Promise<readonly QueuedInput[]>;
}

export interface SteeringController<Receipt = InputReceipt> extends SteeringActions<Receipt> {
  readonly events: EventSource<SteeringEvents>;
  /** Observer errors never stop model/command cleanup, but remain available to the caller. */
  readonly observerErrors: readonly unknown[];
  inputs(agentId?: AgentId): readonly TrackedInput[];
  dispose(): void;
}

type Services = Pick<HarnessRuntime, "scope" | "sessions" | "runners" | "approvals" | "commands" | "events">;

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Orchestration only: native queue timing, durable receipts and ID correlation belong to runners. */
export function createSteeringController(runtime: Services): SteeringController;
export function createSteeringController(runtime: Services, native: NativeHostPorts): SteeringController<InputReceipt | NativeSubmission>;
export function createSteeringController(runtime: Services, native?: NativeHostPorts): SteeringController<InputReceipt | NativeSubmission> {
  if (native && (runtime.scope.agentId !== native.binding.rootAgentId || runtime.scope.rootAgentId !== native.binding.rootAgentId)) {
    throw new Error("Native steering root binding mismatch");
  }
  const channel = createEventChannel<SteeringEvents>();
  const observerErrors: unknown[] = [];
  const inputs = new Map<AgentId, Map<InputId, TrackedInput>>();
  const bindings = new Map<AgentId, { runner: AgentRunner; unsubscribe: Unsubscribe }>();
  const lockContext = new AsyncLocalStorage<ReadonlyMap<AgentId, { active: boolean }>>();
  let disposed = false;

  function requireLive(): void {
    if (disposed) throw new Error("Steering controller is disposed");
    if (native) {
      native.signal.throwIfAborted();
      if (native.context.sessionManager.getSessionId() !== native.binding.id ||
          native.context.sessionManager.getSessionFile() !== native.binding.file) throw new Error("Native steering binding is stale");
    }
  }

  const isNativeRoot = (agentId: AgentId): boolean => Boolean(native && agentId === runtime.scope.rootAgentId);

  function publish<K extends keyof SteeringEvents>(type: K, event: SteeringEvents[K]): void {
    if (!disposed) observerErrors.push(...channel.publish(type, event));
  }

  function update(input: TrackedInput): void {
    let agentInputs = inputs.get(input.agentId);
    if (!agentInputs) {
      agentInputs = new Map();
      inputs.set(input.agentId, agentInputs);
    }
    agentInputs.set(input.id, input);
    publish("input", input);
  }

  function onInput(event: RunnerEvents["input"]): void {
    const input = inputs.get(event.agentId)?.get(event.inputId);
    if (!input || terminal(input.state) || event.state === input.state) return;
    update({ ...input, state: event.state });
  }

  const unsubscribeShared = runtime.events.subscribe("input.changed", onInput);

  function runnerFor(agentId: AgentId): AgentRunner {
    const runner = runtime.runners.for(agentId);
    if (runner.agentId !== agentId) throw new Error(`Runner identity mismatch for ${agentId}`);
    const existing = bindings.get(agentId);
    if (existing?.runner !== runner) {
      existing?.unsubscribe();
      // This listener never takes an input lock: submit/abort may emit synchronously while locked.
      const unsubscribe = runner.events.subscribe("input", (event) => {
        if (event.agentId === agentId) onInput(event);
      });
      bindings.set(agentId, { runner, unsubscribe });
    }
    return runner;
  }

  async function requireOwnedAgent(agentId: AgentId): Promise<AgentRecord> {
    const actorId = runtime.scope.agentId;
    const rootId = runtime.scope.rootAgentId;
    const target = await runtime.sessions.requireAgent(agentId);
    if (target.id !== agentId) throw new Error(`Agent identity mismatch for ${agentId}`);
    let current = target;
    let actorInPath = false;
    const visited = new Set<AgentId>();
    while (true) {
      if (visited.has(current.id)) throw new Error("Invalid agent ownership cycle");
      visited.add(current.id);
      if (current.id === actorId) actorInPath = true;
      if (current.id === rootId) {
        if (current.parentId !== undefined || current.level !== 1) throw new Error("Invalid root ownership");
        break;
      }
      if (!current.parentId) throw new Error(`Agent ${agentId} is outside this managed root`);
      const parent = await runtime.sessions.requireAgent(current.parentId);
      if (parent.id !== current.parentId || parent.level + 1 !== current.level) throw new Error("Invalid agent ownership chain");
      current = parent;
    }
    // There is no agent-control policy operation in API v1; fail closed for siblings/ancestors.
    if (!actorInPath) throw new Error(`Agent ${actorId} cannot control ${agentId}: not an owned descendant`);
    return target;
  }

  async function locked<T>(agentId: AgentId, action: (agent: AgentRecord) => Promise<T>): Promise<T> {
    requireLive();
    const held = lockContext.getStore();
    if (held?.get(agentId)?.active) throw new Error(`Reentrant steering input lock for ${agentId}`);
    return runtime.sessions.withInputLock(agentId, () => {
      const token = { active: true };
      const context = new Map(held);
      context.set(agentId, token);
      return lockContext.run(context, async () => {
        try {
          requireLive();
          const agent = await requireOwnedAgent(agentId);
          requireLive();
          return await action(agent);
        } finally {
          // Async descendants inherit this context even after the actual lock has been released.
          token.active = false;
        }
      });
    });
  }

  return {
    events: channel.source,
    get observerErrors() { return [...observerErrors]; },
    inputs(agentId = runtime.scope.agentId) { return [...(inputs.get(agentId)?.values() ?? [])]; },

    async sendInput({ agentId = runtime.scope.agentId, intent, text }) {
      if (intent !== "steer" && intent !== "followUp") throw new Error("Unknown input intent");
      if (!text.trim()) throw new Error("Input text must not be empty");
      return locked(agentId, async () => {
        const runner = runnerFor(agentId);
        const id = randomUUID();
        if (isNativeRoot(agentId)) {
          const receipt = await runner.submit({ id, text, intent });
          if (receipt.id !== id || receipt.agentId !== agentId) throw new Error(`Invalid native request receipt for ${agentId}`);
          requireLive();
          // This is an adapter request ID, never a native message ID or exact queued/delivery receipt.
          const submission: NativeSubmission = { agentId, requestId: receipt.id, intent, acknowledgement: "request-only", state: "submitted" };
          publish("submission", submission);
          return submission;
        }
        update({ agentId, id, intent, text, state: "submitting" });
        try {
          const receipt = await runner.submit({ id, text, intent });
          if (receipt.id !== id || receipt.agentId !== agentId || !["started", "queued", "handled"].includes(receipt.disposition)) {
            throw new Error(`Invalid input receipt for ${agentId}/${id}`);
          }
          const current = inputs.get(agentId)!.get(id)!;
          // A delivered/cancelled event can precede the receipt; never regress that state.
          update({ ...current, disposition: receipt.disposition, state: terminal(current.state) ? current.state : receipt.disposition });
          return receipt;
        } catch (error) {
          const current = inputs.get(agentId)!.get(id)!;
          update({ ...current, state: terminal(current.state) ? current.state : "failed", error: errorMessage(error) });
          throw error;
        }
      });
    },

    async interrupt(agentId = runtime.scope.agentId, options) {
      // Capture before locking or any asynchronous work; a later run is not the selected turn.
      const prepare = () => {
        requireLive();
        if (!isNativeRoot(agentId)) throw new Error("Guarded stop requires the native root runner.");
        const runner = runnerFor(agentId);
        if (!("prepareGuardedStop" in runner) || typeof runner.prepareGuardedStop !== "function") {
          throw new Error("Runner cannot guard Pi pending messages and turn ownership at the abort boundary.");
        }
        return { runner, stop: runner.prepareGuardedStop() as () => Promise<void> };
      };
      let snapshot: ReturnType<typeof prepare> | undefined;
      let preparationError: unknown;
      if (options?.preserveNativePending) {
        try { snapshot = prepare(); } catch (error) { preparationError = error; }
      }
      return locked(agentId, async (agent) => {
        const failures: InterruptionFailure[] = [];
        async function attempt<T>(stage: InterruptionFailure["stage"], action: () => Promise<T> | T): Promise<{ value: T } | undefined> {
          try { return { value: await action() }; }
          catch (error) { failures.push({ stage, error }); return undefined; }
        }

        const runner = (await attempt("runner", () => runnerFor(agentId)))?.value;
        const nativeRoot = isNativeRoot(agentId);
        const cleared = runner && !nativeRoot && !options?.preserveNativePending ? await attempt("clear-queues", () => runner.clearQueuedInput()) : undefined;
        const unsent = cleared?.value ?? [];
        const draftSaved = unsent.length > 0 && Boolean(await attempt("merge-draft", () => runtime.sessions.mergeDraft(agentId, unsent)));

        const guarded = options?.preserveNativePending ? await attempt("abort", () => {
          if (!snapshot) throw preparationError;
          if (runner !== snapshot.runner) throw new Error("Native runner changed before guarded stop.");
          return snapshot.stop;
        }) : undefined;
        if (!options?.preserveNativePending || guarded) {
          // Start both cancellations before waiting: either backend can depend on the other's stop.
          await Promise.all([
            attempt("cancel-approvals", () => runtime.approvals.cancelPendingFor(agentId)),
            attempt("cancel-commands", () => runtime.commands.cancelFor(agentId)),
          ]);
        }
        const stop = options?.preserveNativePending ? guarded?.value : runner && (() => runner.abortAndWait());
        const aborted = stop ? Boolean(await attempt("abort", stop)) : false;
        const recorded = aborted && Boolean(await attempt("record-interruption", () => {
          requireLive();
          return runtime.sessions.recordInterruption(agentId);
        }));
        const result: InterruptionResult = { agentId, sessionId: agent.session.id, unsent, draftSaved, aborted, recorded, failures,
          ...(nativeRoot ? { queueOwnership: "pi" as const } : {}) };
        publish("interruption", result);
        return result;
      });
    },

    async readDraft(agentId = runtime.scope.agentId) {
      return locked(agentId, () => runtime.sessions.readDraft(agentId));
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribeShared();
      for (const { unsubscribe } of bindings.values()) unsubscribe();
      bindings.clear();
    },
  };
}

function terminal(state: InputState): boolean {
  // A rejected submit is not proof of non-delivery (e.g. a lost transport acknowledgement).
  return state === "delivered" || state === "cancelled" || state === "handled";
}
