import { piToolNamesFor } from "../tools/index.ts";
import { randomUUID } from "node:crypto";
import type { AgentSession, AgentSessionEvent, PromptOptions } from "@earendil-works/pi-coding-agent";
import { createEventChannel } from "../events.ts";
import type { EventSource } from "../events.ts";
import type { AgentRunner, AgentRun, ChildLaunch, InputMessage, InputReceipt, ManagedScope, QueueInputAdmission, QueuedInput, RunnerEvents, RunnerRegistry, RunOutcome, SessionSupervisor } from "../sessions/index.ts";
import type { Cancellation } from "../types.ts";
import { assertChildLaunch } from "../runtime/scopes.ts";
import { withManagedInput } from "./input-context.ts";
import { isBudgetRejection } from "./child-budget.ts";
import type { ManagedInputLifecycle } from "./input-context.ts";

/** Scriptable boundary; production passes the actual Pi AgentSession, not a second queue. */
export type NativeSession = Pick<AgentSession, "prompt" | "subscribe" | "clearQueue" | "abort" | "setActiveToolsByName" | "getSteeringMessages" | "getFollowUpMessages"> & Partial<Pick<AgentSession, "sessionManager">>;
interface Tracked { input: InputMessage; queuedAt: string; state: "preflight" | "started" | "queued" | "inflight" | "delivered" | "cancelled" | "handled"; payload?: string; controlled?: true; lifecycle?: ManagedInputLifecycle }
export interface NativeRunnerOptions {
  agentId: string;
  kind: "interactive" | "rpc";
  session: NativeSession;
  controlledQueue?: ReturnType<typeof import("./sdk.ts").controlledQueue>;
  validateQueuedRun?(runId: string, starting?: boolean): Promise<void>;
  bindStart?: ReturnType<typeof import("./sdk.ts").bindControlledStart>;
  retainUnsent?(inputs: readonly QueuedInput[]): Promise<void>;
  cancelFor(): Promise<void>;
  validateTools(ids: readonly string[]): Promise<void>;
  onBackgroundError?(error: unknown): void;
  /** Real sessions acknowledge only after the native message has a persistent entry ID. */
  onDeliveredInput?(input: InputMessage, entryId?: string): void;
  onReceipt?(receipt: InputReceipt): void;
  /** Controlled children: truthful partial outcome when the per-run budget curtailed work. */
  budgetStop?(): { readonly error: string } | undefined;
  /** Controlled children: the SDK budget gate calls `current` to move unsent queued input
   * (all entry paths) to durable drafts via `retainUnsent` before settlement. */
  budgetWithhold?: { current?: () => Promise<void> };
  /** Durable retention for budget-withheld input on paths without `retainUnsent` (idle/worker submit). */
  retainBudgetUnsent?(inputs: readonly QueuedInput[]): Promise<void>;
}

/** Retryable durable-draft write failure: exact originals remain held; not a lifecycle failure. */
class DraftRetentionError extends Error {
  constructor(message: string, cause: unknown) { super(message, { cause }); this.name = "DraftRetentionError"; }
}

export function createNativeRunner(options: NativeRunnerOptions): AgentRunner {
  const channel = createEventChannel<RunnerEvents>();
  const ledger = new Map<string, Tracked>();
  const userMessages = new WeakMap<object, Tracked>();
  const controlledMessages = new WeakMap<object, Tracked>();
  let stopping = 0;
  let stopGeneration = 0;
  let settlement: Promise<void> | undefined;
  let pendingStart: Promise<InputReceipt> | undefined;
  let retentionFailure: unknown;
  let retaining: Promise<unknown> = Promise.resolve();
  const recovery = new Map<Tracked, boolean>();
  /** Unsent input withheld by a budget stop whose durable draft merge has not succeeded yet. */
  const budgetHeld = new Set<Tracked>();
  let queueGeneration = 0;
  let accepting: Tracked | undefined;
  let serial = Promise.resolve();
  let closed = false;
  let abandonmentFailures = 0;
  const abandonmentFailed = () => abandonmentFailures !== 0;
  let active: { run: AgentRun; started: boolean; resolve(value: RunOutcome): void; reject(error: unknown): void } | undefined;
  let summary = "";
  let assistantFailed = false;
  let closing: Promise<void> | undefined;
  const changed = (item: Tracked, state: "delivered" | "cancelled"): void => {
    item.state = state;
    if (state === "delivered") item.lifecycle?.complete();
    channel.publish("input", { agentId: options.agentId, inputId: item.input.id, state });
  };
  const queues: Record<"steer" | "followUp", { text: string; item?: Tracked }[]> = { steer: [], followUp: [] };
  if (options.budgetWithhold) options.budgetWithhold.current = async () => {
    // Budget-withheld input must reach durable drafts: never treated as saved without a sink.
    // Retries (no queued items left) re-persist the held exact originals idempotently.
    await (options.session.getSteeringMessages().length || options.session.getFollowUpMessages().length || options.controlledQueue?.pending
      ? clearQueuedInput(options.retainUnsent ?? options.retainBudgetUnsent, true)
      : persistRecovery(options.retainUnsent ?? options.retainBudgetUnsent));
  };
  const reconcile = (intent: "steer" | "followUp", texts: readonly string[]): void => {
    const old = queues[intent];
    const next: { text: string; item?: Tracked }[] = texts.map((text) => ({ text }));
    if (texts.length < old.length) {
      // Pi removes the first occurrence. Match from the end so identical text keeps
      // its FIFO identity rather than falsely delivering the last queued input.
      let cursor = texts.length - 1;
      for (let index = old.length - 1; index >= 0; index--) {
        const slot = old[index]!;
        if (cursor >= 0 && slot.text === texts[cursor]) next[cursor--] = slot;
        else if (slot.item) slot.item.state = "inflight";
      }
    } else {
      let cursor = 0;
      for (const slot of old) {
        if (slot.text === texts[cursor]) next[cursor++] = slot;
        else if (slot.item) slot.item.state = "inflight";
      }
      if (accepting && accepting.input.intent === intent && accepting.state === "preflight" && cursor < texts.length) {
        accepting.payload = texts.at(-1)!;
        accepting.state = "queued";
        next[next.length - 1] = { text: texts.at(-1)!, item: accepting };
      }
    }
    queues[intent] = next;
  };
  const unsubscribe = options.session.subscribe((event: AgentSessionEvent) => {
    if (event.type === "queue_update") {
      reconcile("steer", event.steering);
      reconcile("followUp", event.followUp);
    } else if (event.type === "message_start" && event.message.role === "user") {
      const text = typeof event.message.content === "string" ? event.message.content : event.message.content.filter((part) => part.type === "text").map((part) => part.text).join("");
      const item = controlledMessages.get(event.message) ?? [...ledger.values()].find((entry) => entry.state === "inflight" && entry.payload === text)
        ?? [...ledger.values()].find((entry) => entry.state === "started");
      if (item) {
        item.state = "inflight";
        userMessages.set(event.message, item);
        // Pure scripted boundaries without a transcript manager supply their own delivery
        // acknowledgement. Every production AgentSession has the native manager below.
        if (!options.session.sessionManager) { changed(item, "delivered"); options.onDeliveredInput?.(item.input); }
      }
    } else if (event.type === "message_end" && event.message.role === "user") {
      const message = event.message;
      const item = userMessages.get(message);
      if (item && options.session.sessionManager) queueMicrotask(() => {
        // In Pi 1.4.0 message_end precedes the synchronous native append. message_start
        // is not persistence, and entry_appended is not emitted for normal messages.
        const entry = options.session.sessionManager!.getBranch().findLast((candidate) => candidate.type === "message" && candidate.message === message);
        if (entry && item.state === "inflight") {
          changed(item, "delivered");
          options.onDeliveredInput?.(item.input, entry.id);
          userMessages.delete(message);
        }
      });
    } else if (event.type === "message_end" && event.message.role === "assistant") {
      if (isBudgetRejection(event.message)) {
        // Synthetic hard-bound rejection: keep the last real answer as the partial summary.
        channel.publish("activity", { agentId: options.agentId, text: "Child budget reached" });
        return;
      }
      summary = event.message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
      assistantFailed = event.message.stopReason === "error";
      channel.publish("activity", { agentId: options.agentId, text: assistantFailed ? "Model request failed" : "Assistant response completed" });
    } else if (event.type === "tool_execution_start") {
      channel.publish("activity", { agentId: options.agentId, text: `Tool: ${event.toolName}` });
    } else if (event.type === "agent_settled" && active) {
      const current = active;
      if (options.bindStart && !current.started) return;
      const stopped = event.aborted ? undefined : options.budgetStop?.();
      const outcome: RunOutcome = stopped
        ? { runId: current.run.id, agentId: options.agentId, status: "interrupted", summary, error: stopped.error }
        : { runId: current.run.id, agentId: options.agentId, status: event.aborted ? "interrupted" : assistantFailed ? "failed" : "completed", summary };
      settlement = (async () => {
        // A controlled input that never reached message_start is definitely unsent
        // once Pi settles, even if the SDK discarded it while unwinding its loop.
        for (const item of ledger.values()) if (item.controlled && item.state === "queued") recovery.set(item, true);
        if (options.controlledQueue?.pending || recovery.size) await clearQueuedInput(undefined, budgetHeld.size > 0);
        else await retaining;
        channel.publish("settled", { agentId: options.agentId, runId: current.run.id, aborted: event.aborted });
        current.resolve(outcome);
      })().catch(error => {
        // A failed draft write is retryable: exact originals stay in `recovery`, and submit
        // stays fenced via `unsavedHeld()` until a later merge succeeds. Lifecycle abandonment
        // failures are counted (permanently fenced) inside persistRecovery itself.
        if (!(error instanceof DraftRetentionError)) abandonmentFailures++;
        retentionFailure = error; current.reject(error);
      }).finally(() => {
        if (active === current) active = undefined;
      });
    }
  });
  /** Fail closed while budget-withheld (or failed-retention) originals are unsaved: one
   * idempotent durable retry, then reject. Never resends them. */
  const requireSavedRecovery = async (): Promise<void> => {
    await retaining.catch(() => {});
    if (budgetHeld.size || (recovery.size && retentionFailure)) await persistRecovery(options.retainUnsent ?? options.retainBudgetUnsent);
  };
  const submit = async (input: InputMessage, cancellation?: Cancellation, tracked?: AgentRun): Promise<InputReceipt> => {
    cancellation?.signal?.throwIfAborted();
    if (closed) throw new Error("Runner is closed.");
    if (abandonmentFailed()) throw new Error("Managed input cleanup failed; further submissions require recovery.");
    if (!input.id || !input.text.trim() || !["steer", "followUp"].includes(input.intent)) throw new Error("Invalid runner input.");
    // Unsaved withheld originals are rechecked inside the serial gate, right before preflight.
    const stop = stopGeneration;
    const prior = ledger.get(input.id);
    if (prior) throw new Error("Input ID was already submitted; reconcile delivery before retrying.");
    let release!: () => void;
    const previous = serial;
    serial = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      cancellation?.signal?.throwIfAborted();
      if (closed) throw new Error("Runner is closed.");
      if (abandonmentFailed()) throw new Error("Managed input cleanup failed; further submissions require recovery.");
      // Recheck inside the serial gate, immediately before preflight: a submit that waited here
      // across a budget stop must not reach the provider while withheld input is unsaved.
      await requireSavedRecovery();
      if (ledger.has(input.id)) throw new Error("Input ID was already submitted.");
      const item: Tracked = { input: { ...input }, queuedAt: new Date().toISOString(), state: "preflight" };
      ledger.set(input.id, item);
      accepting = item;
      const receipt = await new Promise<InputReceipt>((resolve, reject) => {
        let accepted = false;
        let handled = false;
        const fenced = tracked && options.bindStart;
        const checkStart = (): void => {
          cancellation?.signal?.throwIfAborted();
          if (closed || stopping || stop !== stopGeneration || active?.run !== tracked) throw new Error("Child reservation stopped before SDK start.");
        };
        const promptOptions: PromptOptions = {
          source: options.kind === "rpc" ? "rpc" : "interactive", ...(!fenced ? { streamingBehavior: input.intent } : {}),
          // Runner calls can hold the supervisor input lock. Privileged UI commands
          // are dispatched separately, never recursively from locked model input.
          expandPromptTemplates: false,
          preflightResult(disposition) {
            if (fenced && disposition === "started") return;
            if (disposition === "handled") { handled = true; return; }
            acknowledge(disposition);
          },
        };
        const acknowledge = (disposition: InputReceipt["disposition"]): void => {
            accepted = true;
            if (disposition === "started") {
              item.state = "started";
              if (active && active.run === tracked) active.started = true;
            }
            else if (disposition === "handled") item.state = "handled";
            else if (item.state === "preflight") {
              item.state = "queued";
              const queue = input.intent === "steer" ? options.session.getSteeringMessages() : options.session.getFollowUpMessages();
              item.payload = queue.at(-1) ?? input.text;
            }
            if (disposition === "queued") channel.publish("input", { agentId: options.agentId, inputId: input.id, state: "queued" });
            const receipt = { id: input.id, agentId: options.agentId, disposition };
            options.onReceipt?.(receipt);
            resolve(receipt);
        };
        void withManagedInput({ id: input.id, agentId: options.agentId, ...(tracked ? { runId: tracked.id } : {}) }, (lifecycle) => {
          item.lifecycle = lifecycle;
          const prompt = () => options.session.prompt(input.text, promptOptions);
          return Promise.resolve().then(async () => {
            if (!fenced) return prompt();
            await options.validateQueuedRun?.(tracked.id, true);
            cancellation?.signal?.throwIfAborted();
            return fenced(async () => {
              checkStart();
              await options.validateQueuedRun?.(tracked.id, true);
              return () => { checkStart(); acknowledge("started"); checkStart(); };
            }, prompt);
          });
        }).then(async () => {
          if (!handled) {
            if (!accepted) reject(new Error("Pi returned without acknowledging input preflight."));
            return;
          }
          // Handled input has no message or agent_settled event. Wait for native
          // prompt completion and recheck the reservation before acknowledging it.
          if (tracked) {
            await options.validateQueuedRun?.(tracked.id, true);
            checkStart();
          }
          item.lifecycle?.complete();
          acknowledge("handled");
        }).catch(async (error: unknown) => {
          let failure = error;
          // Native preflight may prepare resources before auth/model/startup rejects.
          // Only a never-accepted, never-queued attempt is definitely unsent. In-flight
          // or persisted messages retain their identities even if prompt later rejects.
          if (item.state === "preflight") {
            changed(item, "cancelled");
            try {
              await item.lifecycle!.abandon("rejected");
              // Do not allow this ID to be retried until every async owner has released
              // this exact attempt. Failed cleanup intentionally leaves the ledger fenced.
              ledger.delete(input.id);
            } catch (cleanupError) {
              abandonmentFailures++;
              failure = new AggregateError([error, cleanupError], "Managed input failed and abandonment was not acknowledged; retry is blocked.");
            }
          }
          if (!accepted) reject(failure);
          else {
            active?.reject(new Error("Pi run failed after input acceptance."));
            active = undefined;
            options.onBackgroundError?.(failure);
          }
        });
      });
      return receipt;
    } finally { accepting = undefined; release(); }
  };
  async function clearQueuedInput(retain = options.retainUnsent, budgetStop = false) {
    // An extension command may be awaiting children before prompt preflight.
    // Queue clearing must remain out of band rather than deadlocking on that command.
    // Queue removal can mean an in-flight message waiting in an async native hook,
    // not cancellation. Snapshot slots before clearQueue emits its queue_update and
    // restore only the exact slots that native Pi reports it actually cleared.
    const slots = { steer: [...queues.steer], followUp: [...queues.followUp] };
    queueGeneration++;
    const controlled = options.controlledQueue?.takePending().flatMap(message => {
      const item = controlledMessages.get(message);
      return item ? [item] : [];
    }) ?? [];
    const cleared = options.session.clearQueue();
    const cancelled = new Set<Tracked>(controlled);
    for (const intent of ["steer", "followUp"] as const) {
      let cursor = 0;
      for (const text of intent === "steer" ? cleared.steering : cleared.followUp) {
        while (cursor < slots[intent].length && slots[intent][cursor]!.text !== text) cursor++;
        const item = slots[intent][cursor++]?.item;
        if (item) cancelled.add(item);
      }
    }
    // Keep an exact-ID recovery copy until persistence succeeds, even though Pi's
    // native queue has already been synchronously cleared.
    for (const item of ledger.values()) if (cancelled.has(item)) { recovery.set(item, controlled.includes(item)); if (budgetStop) budgetHeld.add(item); }
    return persistRecovery(retain);
  }
  /** Persist every recovery entry; entries (exact originals) are released only after the
   * durable merge succeeds. Idempotent by input ID, so a failed attempt can be retried. */
  function persistRecovery(retain = options.retainUnsent): Promise<QueuedInput[]> {
    const saved = retaining.catch(() => {}).then(async () => {
      const unsent = [...recovery.keys()];
      const inputs = unsent.map(item => ({ ...item.input, queuedAt: item.queuedAt }));
      const sink = unsent.some(item => budgetHeld.has(item)) ? retain ?? options.retainUnsent ?? options.retainBudgetUnsent : retain;
      if (!sink && unsent.some(item => budgetHeld.has(item))) throw new DraftRetentionError("Budget-withheld input has no durable draft retention.", undefined);
      if (inputs.length && sink) {
        try { await sink(inputs); }
        catch (error) { throw new DraftRetentionError(error instanceof Error ? error.message : "Draft retention failed.", error); }
      }
      for (const item of unsent) {
        changed(item, "cancelled");
        const needsAbandon = recovery.get(item);
        recovery.delete(item); budgetHeld.delete(item);
        if (needsAbandon) {
          try { await item.lifecycle?.abandon("rejected"); }
          catch (error) { abandonmentFailures++; throw error; }
        }
      }
      retentionFailure = undefined;
      return inputs;
    });
    retaining = saved;
    return saved;
  }

  async function abortAndWait(closingRunner = false): Promise<void> {
      const priorFailures = abandonmentFailures;
      const errors: unknown[] = [];
      // Unblock approval/tool waits before waiting on Pi's settled acknowledgement.
      stopping++; stopGeneration++;
      const preflight = pendingStart;
      // Capture before SDK abort: Pi may discard its queues while unwinding.
      const preserve = options.controlledQueue?.pending || recovery.size ? clearQueuedInput().catch(error => { errors.push(error); }) : undefined;
      try {
        try { await options.cancelFor(); } catch (error) { errors.push(error); }
        try {
          await options.session.abort();
          // A cancellation during native preflight invalidates the start fence
          // immediately, but its input hooks/abandonment must also acknowledge.
          await preflight?.catch(() => {});
          await settlement;
          if (retentionFailure) throw retentionFailure;
          // Previously reported abandonment fences reuse, not disposal. A stop
          // still reports new cleanup failures, and unsaved drafts always fail close.
          if (abandonmentFailures > (closingRunner ? priorFailures : 0)) throw new Error("Managed input cleanup requires recovery.");
        } catch (error) { errors.push(error); }
        await preserve;
      } finally { stopping--; }
      if (errors.length) throw new AggregateError(errors, "Runner interruption failed.");
    }

  const queueForRun = async (runId: string, input: InputMessage, cancellation?: Cancellation, admit?: QueueInputAdmission): Promise<InputReceipt> => {
    const queue = options.controlledQueue!;
    const current = active;
    const generation = queueGeneration;
    const requireActive = (): void => {
      cancellation?.signal?.throwIfAborted();
      if (closed || stopping || abandonmentFailed() || generation !== queueGeneration || !current || active !== current || current.run.id !== runId || !queue.running) {
        throw new Error("Child run is no longer accepting queued input.");
      }
    };
    requireActive();
    const id = input.id;
    if (!id || !input.text.trim() || !["steer", "followUp"].includes(input.intent) || ledger.has(id)) throw new Error("Invalid or duplicate child input.");
    const item: Tracked = { input: { ...input }, queuedAt: new Date().toISOString(), state: "preflight", controlled: true };
    ledger.set(id, item);
    try {
      await options.validateQueuedRun?.(runId);
      requireActive();
      const message = await withManagedInput({ id, agentId: options.agentId }, lifecycle => {
        item.lifecycle = lifecycle;
        return queue.prepare(item.input.text, item.input.intent, options.kind === "rpc" ? "rpc" : "interactive");
      });
      requireActive();
      await options.validateQueuedRun?.(runId);
      const commit = () => {
        requireActive();
        if (item.state !== "preflight" || ledger.get(id) !== item) throw new Error("Child input attempt is no longer pending.");
        // No await or observer call between the fence and the native enqueue.
        if (message) {
          queue.enqueue(item.input.intent, message);
          controlledMessages.set(message, item);
          item.state = "queued";
        } else {
          item.state = "handled";
          item.lifecycle?.complete();
        }
        const receipt: InputReceipt = { id, agentId: options.agentId, disposition: message ? "queued" : "handled" };
        return { receipt, publish() {
          if (message) channel.publish("input", { agentId: options.agentId, inputId: id, state: "queued" });
          options.onReceipt?.(receipt);
        } };
      };
      requireActive();
      if (admit) return await admit(commit);
      const accepted = commit();
      accepted.publish();
      return accepted.receipt;
    } catch (error) {
      // An interactive admission guard has released its lock by the time cleanup starts.
      if (item.state === "preflight") {
        try { await item.lifecycle?.abandon("rejected"); ledger.delete(id); }
        catch (cleanup) { abandonmentFailures++; throw new AggregateError([error, cleanup], "Child input cleanup failed."); }
      }
      throw error;
    }
  };

  const runner: AgentRunner = {
    agentId: options.agentId, kind: options.kind, events: channel.source, submit,
    ...(options.controlledQueue ? { queueForRun, queueForRunWithAdmission: queueForRun } : {}),
    async promptUntilSettled(run, input, cancellation) {
      if (run.agentId !== options.agentId || active) throw new Error("Run scope mismatch or agent already has a tracked run.");
      // Recover unsaved withheld input before reserving this run (rejects if still unsaved).
      await requireSavedRecovery();
      if (active) throw new Error("Run scope mismatch or agent already has a tracked run.");
      summary = ""; assistantFailed = false;
      let resolve!: (value: RunOutcome) => void;
      let reject!: (error: unknown) => void;
      const settled = new Promise<RunOutcome>((yes, no) => { resolve = yes; reject = no; });
      // A run can fail synchronously before the caller starts awaiting settlement.
      void settled.catch(() => {});
      active = { run, started: false, resolve, reject };
      const startStop = stopGeneration;
      const abort = (): void => { void runner.abortAndWait().catch(reject); };
      cancellation?.signal?.addEventListener("abort", abort, { once: true });
      try {
        const preflight = submit(input, cancellation, run);
        if (options.bindStart) pendingStart = preflight;
        const receipt = await preflight.finally(() => { if (pendingStart === preflight) pendingStart = undefined; });
        if (receipt.disposition === "handled") {
          cancellation?.signal?.throwIfAborted();
          if (options.bindStart && startStop !== stopGeneration) throw new Error("Child reservation stopped during input preflight.");
          active = undefined;
          channel.publish("settled", { agentId: options.agentId, runId: run.id, aborted: false, handledInput: receipt });
          return { runId: run.id, agentId: options.agentId, status: "completed", summary: "Input handled without a model run." };
        }
        const outcome = await settled;
        await settlement;
        return outcome;
      } catch (error) {
        if (active?.run === run) active = undefined;
        if (options.bindStart && !retentionFailure && !abandonmentFailed() && (cancellation?.signal?.aborted || startStop !== stopGeneration)) {
          channel.publish("settled", { agentId: options.agentId, runId: run.id, aborted: true });
          return { runId: run.id, agentId: options.agentId, status: "interrupted", summary: "Child input stopped." };
        }
        throw error;
      }
      finally { cancellation?.signal?.removeEventListener("abort", abort); }
    },
    clearQueuedInput,
    abortAndWait: () => abortAndWait(),
    async setVisibleTools(ids) { await options.validateTools(ids); options.session.setActiveToolsByName(piToolNamesFor(ids)); },
    close() {
      closing ??= (async () => {
        closed = true;
        try { await abortAndWait(true); }
        finally {
          unsubscribe();
          active?.reject(new Error("Runner closed before settlement.")); active = undefined;
          channel.publish("exited", { agentId: options.agentId, reason: "closed" });
        }
      })();
      return closing;
    },
  };
  return runner;
}

/** A dormant child becomes a real managed worker only on an explicit control operation. */
export function createLazyRunner(agentId: string, open: (cancellation?: Cancellation) => Promise<AgentRunner>, findLive?: () => Promise<AgentRunner | undefined>): AgentRunner {
  const channel = createEventChannel<RunnerEvents>();
  let live: AgentRunner | undefined; let opening: Promise<AgentRunner> | undefined;
  const get = (cancellation?: Cancellation): Promise<AgentRunner> => {
    if (live) return Promise.resolve(live);
    opening ??= open(cancellation).then((runner) => {
      if (runner.agentId !== agentId || runner.kind !== "rpc") throw new Error("Reopened runner identity mismatch.");
      live = runner;
      const cleanups: (() => void)[] = [];
      for (const name of ["activity", "input", "settled", "approval", "exited"] as const) cleanups.push(runner.events.subscribe(name, (event) => {
        channel.publish(name, event);
        if (name === "exited") { live = undefined; for (const off of cleanups) off(); }
      }));
      return runner;
    }).finally(() => { opening = undefined; });
    return opening;
  };
  return { agentId, kind: "rpc", events: channel.source,
    async submit(input, cancellation) { return (await get(cancellation)).submit(input, cancellation); },
    async queueForRun(runId, input, cancellation) {
      const runner = findLive ? await findLive() : live;
      if (runner?.agentId !== agentId || !runner.queueForRun) throw new Error("No live runner supports queueing for this run.");
      return runner.queueForRun(runId, input, cancellation);
    },
    async queueForRunWithAdmission(runId, input, cancellation, admit) {
      const runner = findLive ? await findLive() : live;
      if (runner?.agentId !== agentId || !runner.queueForRunWithAdmission) throw new Error("No live runner supports interactive queue admission for this run.");
      return runner.queueForRunWithAdmission(runId, input, cancellation, admit);
    },
    async promptUntilSettled(run, input, cancellation) { return (await get(cancellation)).promptUntilSettled(run, input, cancellation); },
    async clearQueuedInput() { return (await (findLive ? findLive() : live))?.clearQueuedInput() ?? []; },
    async abortAndWait() {
      const runner = findLive ? await findLive() : live;
      if (findLive && !runner) throw new Error("No live child runner can acknowledge the stop.");
      await runner?.abortAndWait();
    },
    async setVisibleTools(ids) { await (await get()).setVisibleTools(ids); },
    async close() { await (await (findLive ? findLive() : live))?.close(); },
  };
}

export interface ManagedRunnerRegistry extends RunnerRegistry { attach(runner: AgentRunner): void }
export function createRunnerRegistry(options: {
  scope: ManagedScope;
  sessions: SessionSupervisor;
  spawn(launch: ChildLaunch, cancellation?: Cancellation): Promise<AgentRunner>;
  reopen(agentId: string, cancellation?: Cancellation): Promise<AgentRunner>;
}): ManagedRunnerRegistry {
  const runners = new Map<string, AgentRunner>();
  const starting = new Map<string, Promise<AgentRunner>>();
  let closed = false;
  const attach = (runner: AgentRunner): void => {
    if (closed || runners.has(runner.agentId)) throw new Error("Runner registry closed or duplicate agent.");
    runners.set(runner.agentId, runner);
    const off = runner.events.subscribe("exited", () => { if (runners.get(runner.agentId) === runner) runners.delete(runner.agentId); off(); });
  };
  const start = (id: string, action: () => Promise<AgentRunner>): Promise<AgentRunner> => {
    if (closed) return Promise.reject(new Error("Runner registry closed."));
    const existing = runners.get(id);
    if (existing) return Promise.resolve(existing);
    let pending = starting.get(id);
    if (!pending) {
      pending = action().then(async (runner) => {
        if (closed) { await runner.close(); throw new Error("Runner registry closed during startup."); }
        attach(runner); return runner;
      }).finally(() => { starting.delete(id); });
      starting.set(id, pending);
    }
    return pending;
  };
  return {
    attach,
    for(id) { const runner = runners.get(id); if (!runner) throw new Error(`No live runner for agent ${id}.`); return runner; },
    async startChild(launch, cancellation) {
      cancellation?.signal?.throwIfAborted();
      const parent = await options.sessions.requireAgent(options.scope.agentId);
      assertChildLaunch({ ...options.scope, workingCopyId: parent.workingCopyId, policyRevision: parent.policyRevision }, parent, launch);
      const recorded = await options.sessions.requireAgent(launch.agent.id);
      if (JSON.stringify(recorded) !== JSON.stringify(launch.agent)) throw new Error("Child launch differs from broker-owned agent record.");
      return start(launch.agent.id, () => options.spawn(launch, cancellation));
    },
    async openExistingSession(id, cancellation) {
      const record = await options.sessions.requireAgent(id);
      if (record.parentId !== options.scope.agentId) throw new Error("Existing session is not owned by this agent.");
      if (runners.has(id)) return runners.get(id)!;
      if (!["idle", "completed", "failed", "interrupted"].includes(record.status)) throw new Error("A live or explicitly resumable child session is required.");
      return start(record.id, () => options.reopen(record.id, cancellation));
    },
    async closeAll() {
      closed = true;
      await Promise.allSettled([...starting.values()]);
      const results = await Promise.allSettled([...runners.values()].map((runner) => runner.close()));
      runners.clear();
      const errors = results.filter((result) => result.status === "rejected").map((result) => result.reason);
      if (errors.length) throw new AggregateError(errors, "Runner cleanup failed.");
    },
  };
}

export interface JsonlTransport {
  send(record: unknown): void;
  subscribe(listener: (record: unknown) => void): () => void;
  onExit(listener: () => void): () => void;
  close(): Promise<void>;
}

/** Correlation and exit handling are independent of model/parent task completion. */
export function createRpcClient(transport: JsonlTransport, timeoutMs = 30_000) {
  const pending = new Map<string, { resolve(value: unknown): void; reject(error: unknown): void; timer: ReturnType<typeof setTimeout> }>();
  let closed = false;
  const listeners = new Set<(event: Record<string, unknown>) => void>();
  const fail = (): void => {
    closed = true;
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error("Managed RPC worker exited.")); }
    pending.clear();
  };
  const off = transport.subscribe((record) => {
    if (!record || typeof record !== "object") return;
    const message = record as Record<string, unknown>;
    if (message.type === "response" && typeof message.id === "string") {
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id); clearTimeout(request.timer);
      if (message.success === true) request.resolve(message.data);
      else request.reject(new Error("Managed RPC request rejected."));
    } else for (const listener of listeners) listener(message);
  });
  const offExit = transport.onExit(fail);
  return {
    request(type: string, data: unknown, deadlineMs = timeoutMs): Promise<unknown> {
      if (closed) return Promise.reject(new Error("Managed RPC client closed."));
      const id = randomUUID();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Managed RPC ${type} timed out.`)); }, deadlineMs);
        pending.set(id, { resolve, reject, timer });
        try { transport.send({ type, id, data }); }
        catch (error) { clearTimeout(timer); pending.delete(id); reject(error); }
      });
    },
    subscribe(listener: (event: Record<string, unknown>) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async close() { fail(); off(); offExit(); listeners.clear(); await transport.close(); },
  };
}

export function createRpcRunner(agentId: string, client: ReturnType<typeof createRpcClient>, events: EventSource<RunnerEvents>): AgentRunner {
  let closing: Promise<void> | undefined;
  return {
    agentId, kind: "rpc", events,
    async submit(input, cancellation) { cancellation?.signal?.throwIfAborted(); return await client.request("prompt", input) as InputReceipt; },
    async promptUntilSettled(run, input, cancellation) {
      cancellation?.signal?.throwIfAborted();
      const abort = (): void => { void client.request("abort", {}).catch(() => {}); };
      cancellation?.signal?.addEventListener("abort", abort, { once: true });
      try { return await client.request("prompt_run", { run, input }, 24 * 60 * 60 * 1000) as RunOutcome; }
      finally { cancellation?.signal?.removeEventListener("abort", abort); }
    },
    async clearQueuedInput() { return await client.request("clear_queue", {}) as QueuedInput[]; },
    async abortAndWait() { await client.request("abort", {}); },
    async setVisibleTools(ids) { await client.request("set_tools", { ids }); },
    close() { closing ??= (async () => { try { await client.request("shutdown", {}); } finally { await client.close(); } })(); return closing; },
  };
}
