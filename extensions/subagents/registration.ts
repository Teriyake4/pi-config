import type { ExtensionAPI, ExtensionContext, NativeFeatureAccess } from "../../core/pi/index.ts";
import type { HarnessRuntime } from "../../core/runtime/index.ts";
import type { JsonObject, JsonValue } from "../../core/types.ts";
import { ContractError } from "../../core/errors.ts";
import { SubagentToolBinding } from "../../core/tools/index.ts";
import type { HarnessSubagentRegistrar } from "../../core/tools/index.ts";
import type { ManagedWiring } from "../../core/pi/index.ts";

import { SubagentController } from "./controller.ts";
import type { AgentBeforeSettleEvent, BoundaryResult, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { batchMessage, piResultDeliveryPort, RESULT_MESSAGE_TYPE, ResultDeliveryLedger, resultDeliveryIds } from "./delivery.ts";
import type { ResultDraft } from "./delivery.ts";
import { createSubagentsTool, SUBAGENT_TOOL_NAMES, SUBAGENTS_TOOL_ID, subagentEnvelope, subagentToolDescriptions, subagentToolParameters } from "./tool.ts";
import type { ChildRunMetrics } from "../../core/runtime/index.ts";
import type { ConsumeAttempt, SubagentModelCatalog } from "./tool.ts";
import { registerManagedAgentsView, registerNativeAgentsView } from "./view/index.ts";

function isJson(value: unknown): value is JsonValue {
  return value === null || typeof value === "string" || typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value)) ||
    (Array.isArray(value) ? value.every(isJson) : typeof value === "object" && Object.values(value).every(isJson));
}
function argsObject(value: unknown): JsonObject {
  if (!isJson(value) || value === null || typeof value !== "object" || Array.isArray(value)) throw new ContractError("Expected JSON arguments.");
  return value;
}
/** Background completions within this window while the parent is idle share one wake-up. */
export const NOTIFICATION_HOLD_MS = 200;
/**
 * The idle wake-up: a nudge only, never results. Pi offers no way to skip a run from
 * `before_agent_start`, so when a user run delivered the results first, this run still happens
 * and its text must stay neutral.
 */
export const WAKE_MESSAGE_TYPE = "subagents.wake.v1";
const WAKE_MESSAGE = {
  customType: WAKE_MESSAGE_TYPE, display: false,
  content: "Background subagent activity: any undelivered subagent results are attached to this turn. If none are attached, they were already delivered; continue only if needed.",
};

function notifyError(ctx: ExtensionContext, error: unknown): void {
  if (ctx.hasUI) ctx.ui.notify(`Subagents: ${error instanceof Error ? error.message : String(error)}`, "error");
}

/** One binding per native/managed session lifetime, never retained across native replacement. */
class SubagentBinding {
  readonly runtime: HarnessRuntime;
  readonly controller: SubagentController;
  readonly signal: AbortSignal;
  private readonly pi: ExtensionAPI;
  private readonly ledger: ResultDeliveryLedger;
  private readonly lifetime = new AbortController();
  private readonly tasks = new Set<Promise<unknown>>();
  private readonly durable: boolean;
  private context: ExtensionContext | undefined;
  /** Captured once at first start; the only context the model catalog reads. */
  private catalog: { context: ExtensionContext; sessionId: string; sessionFile: string | undefined } | undefined;
  private started = false;
  private closing: Promise<void> | undefined;
  private hold: ReturnType<typeof setTimeout> | undefined;
  /** Display-only run counters (latest per child); bounded and dropped with the lifetime. */
  private readonly metrics = new Map<string, ChildRunMetrics>();

  constructor(pi: ExtensionAPI, runtime: HarnessRuntime, options: { signal?: AbortSignal; context?: ExtensionContext; durable?: boolean; leaf?: boolean } = {}) {
    this.pi = pi;
    this.runtime = runtime;
    this.context = options.context;
    this.durable = options.durable ?? false;
    this.signal = options.signal ? AbortSignal.any([options.signal, this.lifetime.signal]) : this.lifetime.signal;
    this.controller = new SubagentController({ services: runtime, signal: this.signal, reportError: (error) => {
      if (!this.signal.aborted && this.context) notifyError(this.context, error);
    } });
    this.ledger = new ResultDeliveryLedger(runtime.sessions);
    const offSettled = runtime.events.subscribe("run.settled", () => { this.schedule(); });
    this.signal.addEventListener("abort", () => { offSettled(); if (this.hold) clearTimeout(this.hold); this.hold = undefined; }, { once: true });
    const metrics = this.metrics;
    const offMetrics = runtime.events.subscribe("child.metrics.changed", (event) => {
      if (typeof event?.agentId !== "string") return;
      metrics.delete(event.agentId);
      if (metrics.size >= 256) metrics.delete(metrics.keys().next().value!);
      metrics.set(event.agentId, event);
    });
    this.signal.addEventListener("abort", () => { offMetrics(); metrics.clear(); }, { once: true });
    if (!options.leaf) {
      runtime.tools.register(createSubagentsTool(this.controller, runtime, () => this.models(), {
        metrics: (agentId) => metrics.get(agentId), transcripts: runtime.transcripts,
        consume: (parentId, agentId, runId) => this.consume(parentId, agentId, runId),
        unconsume: (parentId, agentId, runId, attempt) => this.unconsume(parentId, agentId, runId, attempt),
        serialize: (parentId, agentId, runId, fn) => this.serializeRead(parentId, agentId, runId, fn),
      }));
    }
  }

  /** Per exact (parent, child, run) async mutex for cancel-on-read decisions; entries removed when idle. */
  private readonly readLocks = new Map<string, Promise<void>>();
  async serializeRead<T>(parentId: string, agentId: string, runId: string, fn: () => Promise<T>): Promise<T> {
    const key = JSON.stringify([parentId, agentId, runId]);
    const previous = this.readLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => mine);
    this.readLocks.set(key, tail);
    await previous;
    try { return await fn(); }
    finally {
      release();
      if (this.readLocks.get(key) === tail) this.readLocks.delete(key);
    }
  }

  /** Exact public available snapshot of the session captured at start; never after dispose or a session change. */
  private models(): ReturnType<SubagentModelCatalog> {
    this.signal.throwIfAborted();
    const bound = this.catalog;
    if (!this.started || !bound) throw new ContractError("Subagents model catalog is not bound to a started session.");
    const ctx = bound.context;
    if (ctx.sessionManager.getSessionId() !== bound.sessionId || ctx.sessionManager.getSessionFile() !== bound.sessionFile) {
      throw new ContractError("Subagents model catalog belongs to a different Pi session.");
    }
    const available = ctx.modelRegistry.getAvailable()
      .filter((model) => model.api !== "pi-virtual")
      .map(({ provider, id }) => ({ provider, id }));
    const current = ctx.model && ctx.model.api !== "pi-virtual" ? { provider: ctx.model.provider, id: ctx.model.id } : undefined;
    return current ? { available, current } : { available };
  }


  /**
   * Hold window: one timer; completions arriving meanwhile share one wake-up. The wake-up is only a
   * nudge (`triggerTurn: true`, no results inside): the run it starts (or any run that starts first,
   * e.g. the user's prompt) receives every pending result from `before_agent_start`. Each pending
   * result triggers at most one nudge, so a dropped or failed nudge never loops; its results stay
   * pending and the next run delivers them. After any abort no nudge is sent until a user run;
      * idle completions are delivered passively instead (card now, model context on the next run).
   */
  schedule(): void {
    if (this.signal.aborted || this.hold || !this.started) return;
    this.hold = setTimeout(() => {
      this.hold = undefined;
      const ctx = this.context;
      if (this.signal.aborted || !ctx) return;
      // Busy parent: its turn_end/agent_before_settle boundary steers these in; busy without a run
      // boundary (e.g. manual compaction) gets no such event, so keep retrying until idle.
      if (!ctx.isIdle()) { this.schedule(); return; }
      // After an aborted run: no wake-up. Deliver passively (`triggerTurn: false`): the card shows now,
      // the ledger keeps it in flight until the append is seen and acknowledges it against the Pi entry,
      // so the next run's `before_agent_start` does not re-deliver it. A failed send releases it.
      void this.run(() => this.userAborted ? this.flush(ctx, true).then(() => undefined) : this.nudge(ctx)).catch((error: unknown) => {
        if (!this.signal.aborted) notifyError(ctx, error);
      });
    }, NOTIFICATION_HOLD_MS);
    // A busy-retry timer must never keep the process alive on its own.
    this.hold.unref?.();
  }

  /** Delivery IDs that already caused a nudge (bounded by the pending set; pruned as they deliver). */
  private readonly nudged = new Set<string>();
  private async nudge(ctx: ExtensionContext): Promise<void> {
    const agent = await this.runtime.sessions.requireAgent(this.runtime.scope.agentId);
    this.signal.throwIfAborted();
    if (ctx.sessionManager.getSessionId() !== agent.session.id || ctx.sessionManager.getSessionFile() !== agent.session.file) {
      throw new ContractError("Pi session does not match the parent's persisted result-delivery destination.");
    }
    const pending = await this.ledger.undelivered(agent.id, piResultDeliveryPort(this.pi, ctx, { signal: this.signal }));
    this.signal.throwIfAborted();
    for (const id of [...this.nudged]) if (!pending.includes(id)) this.nudged.delete(id);
    const fresh = pending.filter((id) => !this.nudged.has(id));
    // Synchronous recheck right before the send. A busy parent receives them at its own boundary.
    if (!fresh.length || this.userAborted || !ctx.isIdle()) { if (fresh.length && !this.userAborted) this.schedule(); return; }
    for (const id of fresh) this.nudged.add(id);
    this.pi.sendMessage(WAKE_MESSAGE, { triggerTurn: true });
  }

  run<T>(action: () => Promise<T>): Promise<T> {
    this.signal.throwIfAborted();
    const task = action();
    this.tasks.add(task);
    void task.finally(() => { this.tasks.delete(task); }).catch(() => {});
    return task;
  }

  async start(ctx: ExtensionContext): Promise<void> {
    this.context = ctx;
    if (this.started) return;
    const captured = { context: ctx, sessionId: ctx.sessionManager.getSessionId(), sessionFile: ctx.sessionManager.getSessionFile() };
    this.started = true;
    await this.flush(ctx, false);
    // Publish the catalog only after the initial flush verified the persisted identity, and only
    // if the lifetime and the exact captured session survived the await. A failed start leaves it disabled.
    this.signal.throwIfAborted();
    if (ctx.sessionManager.getSessionId() !== captured.sessionId || ctx.sessionManager.getSessionFile() !== captured.sessionFile) {
      throw new ContractError("Pi session changed while binding subagents.");
    }
    this.catalog = captured;
  }

  /**
   * Reconcile pending results; when `send`, deliver missing ones. With `boundary` (a completed,
   * unaborted `turn_end`/`agent_before_settle`) results become public boundary drafts that the
   * caller returns to Pi, which commits them right after the handlers and runs one more request.
   * Returns those drafts (empty when passive, budget-limited, or aborted after an await).
   */
  async flush(ctx: ExtensionContext, send: boolean, options: { boundary?: boolean; pending?: readonly unknown[]; start?: boolean } = {}): Promise<ResultDraft[]> {
    this.signal.throwIfAborted();
    this.context = ctx;
    const runSignal = ctx.signal; // the captured parent run (undefined while idle)
    const agent = await this.runtime.sessions.requireAgent(this.runtime.scope.agentId);
    this.signal.throwIfAborted();
    const session = { id: agent.session.id, file: agent.session.file };
    const sameSession = () => ctx.sessionManager.getSessionId() === session.id && ctx.sessionManager.getSessionFile() === session.file;
    if (!sameSession()) throw new ContractError("Pi session does not match the parent's persisted result-delivery destination.");
    // A budget-limited child parent never gets an extra continuation: passive delivery only.
    const limited = agent.childOptions?.maxTurns !== undefined || agent.childOptions?.maxContextTokens !== undefined;
    const steer = options.boundary === true && !limited && !runSignal?.aborted;
    // Run start: every pending result is returned as one `before_agent_start` message, appended with
    // the run's starting messages so the model sees it in that run. Not a continuation, so budget-limited
    // parents receive it too.
    const start = options.start === true && !steer;
    const drafts: ResultDraft[] = [];
    const all = await this.runtime.sessions.listAgents(this.runtime.scope.rootAgentId);
    const names = new Map(all
      .flatMap((child) => child.parentId === agent.id && child.name ? [[child.id, child.name] as [string, string]] : []));
    // Every known internal identifier (ancestors, siblings, runs, sessions, workspaces) is redacted.
    const ids = [agent, ...all].flatMap((a) => [a.id, a.parentId, a.activeRunId, a.lastRunId, a.session?.id, a.session?.file, a.workspaceId, a.workingCopyId])
      .filter((id): id is string => typeof id === "string");
    this.signal.throwIfAborted();
    const stats = (agentId: string, runId: string) => {
      const m = this.metrics.get(agentId);
      return m && m.runId === runId ? { toolUses: m.toolUses, tokens: m.tokens, ...(m.endedAt === undefined ? {} : { durationMs: Math.max(0, m.endedAt - m.startedAt) }) } : undefined;
    };
    const port = piResultDeliveryPort(this.pi, ctx, { persisted: this.durable, signal: this.signal, mode: steer ? "boundary" : start ? "start" : "passive", drafts, names, stats, ids });
    const guarded: typeof port = { ...port, send: (result) => {
      // Recheck at the actual send, after the ledger's awaits.
      this.signal.throwIfAborted();
      if (!sameSession()) throw new ContractError("Pi session changed before result delivery.");
      port.send(result);
    } };
    await this.ledger.flush(agent.id, guarded, {
      send, boundary: options.boundary ?? false,
      pendingDeliveries: resultDeliveryIds(options.pending ?? []), signal: this.signal,
    });
    if (drafts.length && (runSignal?.aborted || this.signal.aborted || !sameSession())) {
      // Aborted while awaiting: drop the drafts (never continue an aborted run); they stay pending.
      this.ledger.release(agent.id, drafts.map((draft) => draft.details.deliveryId));
      return [];
    }
    return this.unconsumed(agent.id, drafts);
  }

  /** Drops drafts of runs the parent read meanwhile (cancel-on-read wins until the hand-off to Pi). */
  private unconsumed(parentId: string, drafts: ResultDraft[]): ResultDraft[] {
    const consumed = drafts.filter((draft) => this.ledger.isConsumed(parentId, draft.details.runId));
    if (consumed.length) this.ledger.release(parentId, consumed.map((draft) => draft.details.deliveryId));
    return drafts.filter((draft) => !consumed.includes(draft));
  }

  /**
   * The tool is about to return this exact run's result. Called only after the tool's final reread,
   * authority fence and abort checks passed. Cancels the notification synchronously in this lifetime
   * (so concurrent flushes skip it), then awaits the durable cancellation: the tool succeeds only once
   * it is persisted. On failure the in-memory cancel is undone (pending again) and the error is thrown.
   * The read is re-authorized by the tool after this write; see unconsume for its rollback.
   * If a flush already committed delivery of
   * this run, the durable consume is a no-op in the supervisor and the result is still returned.
   */
  async consume(parentId: string, agentId: string, runId: string): Promise<ConsumeAttempt> {
    this.signal.throwIfAborted();
    const { created } = this.ledger.consume(parentId, runId);
    try {
      const receipt = await this.run(async () => await this.runtime.sessions.consumeResult?.(parentId, agentId, runId)) ?? {};
      return { created, receipt };
    } catch (error) { this.ledger.unconsume(parentId, runId, created); this.schedule(); throw error; }
  }

  /**
   * The tool did not return a consumed read (authority revoked or aborted during the write): durably
   * restore the notification, then undo the in-memory cancel and re-arm delivery like a new completion.
   * If the restoring write fails, the run stays consumed in memory, consistent with disk (no
   * notification in this lifetime); the failure is reported, never silently swallowed.
   */
  async unconsume(parentId: string, agentId: string, runId: string, attempt: ConsumeAttempt): Promise<void> {
    try { await this.runtime.sessions.unconsumeResult?.(parentId, agentId, runId, attempt.receipt); }
    catch (error) { if (this.context && !this.lifetime.signal.aborted) notifyError(this.context, error); throw error; }
    // Only the attempt that created both marks undoes them; a repeat read of a consumed run rolls back nothing.
    if (!attempt.created || !attempt.receipt.token) return;
    this.ledger.unconsume(parentId, runId, true);
    this.schedule();
  }

  /** The parent's last run was aborted (by the user or the harness): idle completions stop waking it (passive only). */
  private userAborted = false;
  markUserAborted(): void { this.userAborted = true; }

  /**
   * A run starts: hand-offs of any earlier run that never reached its end (failed preparation) were
   * not appended and never will be, so they are pending again. A user prompt re-enables wake-ups.
   */
  async startRun(parentId: string, userStarted: boolean): Promise<void> {
    if (userStarted) this.userAborted = false;
    await this.ledger.releaseRun(parentId);
  }

  /** The run ended: Pi appended everything it was handed (held messages flush before settle) or never will. */
  async settled(parentId: string): Promise<void> {
    await this.ledger.releaseRun(parentId);
  }

  dispose(): Promise<void> {
    this.closing ??= (async () => {
      this.lifetime.abort();
      if (this.hold) clearTimeout(this.hold);
      this.hold = undefined;
      this.context = undefined;
      this.catalog = undefined;
      await this.controller.dispose();
      while (this.tasks.size) await Promise.allSettled([...this.tasks]);
    })();
    return this.closing;
  }
}

const LABELS = { agent: "Agent", steer_subagent: "Steer subagent", get_subagent_result: "Subagent result", list_models: "List models" } as const;

/**
 * Reserved-name authority is bound to the exact definition objects registered here through the
 * registrar the trusted wiring (native coordinator / managed launcher) hands only to this feature.
 */
/** Register synchronously; the resolver authorizes the current lifetime on every invocation. */
function registerControls(pi: ExtensionAPI, current: (ctx: ExtensionContext) => SubagentBinding, claim: (() => HarnessSubagentRegistrar) | undefined, leaf = false, steer = true): void {
  // Four Pi tools, one `subagents` policy capability: every call dispatches through the policy registry.
  if (!leaf && !claim) throw new ContractError("Subagent tools require the harness registrar from trusted wiring.");
  const bind = leaf ? undefined : claim!();
  if (bind) for (const name of SUBAGENT_TOOL_NAMES.filter((tool) => steer || tool !== "steer_subagent")) pi.registerTool(bind({
    name, label: LABELS[name], parameters: subagentToolParameters[name] as object, description: subagentToolDescriptions[name],
    async execute(_id, params, signal, _onUpdate, ctx) {
      const bound = current(ctx);
      const cancellation = { signal: AbortSignal.any([bound.signal, ...(signal ? [signal] : [])]) };
      const result = await bound.run(() => bound.runtime.tools.dispatch(bound.runtime.scope.agentId, SUBAGENTS_TOOL_ID, subagentEnvelope(name, argsObject(params)), cancellation));
      return { content: [{ type: "text", text: result.text }], details: { ...result.details, isError: result.isError ?? false }, isError: result.isError === true };
    },
  }));
  const boundary = async (ctx: ExtensionContext, send: boolean, options: Parameters<SubagentBinding["flush"]>[2] = {}): Promise<ResultDraft[]> => {
    let bound: SubagentBinding;
    try { bound = current(ctx); } catch { return []; } // Coordinator may still be preparing or already replacing this root.
    try { return await bound.run(() => bound.flush(ctx, send, options)); }
    catch (error) { if (!bound.signal.aborted) notifyError(ctx, error); return []; }
  };
  // Active parent: after a completed turn (assistant output + its tool batch) results are returned as
  // public boundary drafts with `continue: true`. Pi commits them atomically after the handlers (never
  // mid-message or between a tool call and its result) and makes one more model request: the steer.
  // Aborted/failed turns deliver passively (Pi keeps `triggerTurn:false` messages across abort and
  // appends them when the run unwinds), so an aborted run never gets an extra request.
  // Pi's preview (`context.pendingMessages`, which includes every held passive custom message) and
  // earlier handlers' drafts are excluded, so nothing Pi still holds is sent twice.
  const settle = async (event: TurnEndEvent | AgentBeforeSettleEvent, ctx: ExtensionContext): Promise<BoundaryResult | undefined> => {
    // ANY abort (user Esc/interrupt, or a harness abort such as the reserved-tool-name collision guard)
    // reports "aborted"; errors/budget limits report "error"/"completed". Pi's abort events don't identify
    // the source, and auto-restarting a harness-aborted run would just abort again, so every abort
    // suppresses idle wake-ups (`markUserAborted` is named for the common case): completions are
    // delivered passively and seen on the next user run.
    if (event.type === "agent_before_settle" && event.outcome === "aborted") { try { current(ctx).markUserAborted(); } catch { /* not bound */ } }
    // Without Pi's boundary preview nothing is proven: deliver passively, never as a continuation.
    const preview = event.context?.pendingMessages;
    if (!Array.isArray(preview)) { await boundary(ctx, true); return undefined; }
    const pending = [...preview, ...(event.entries ?? [])];
    const drafts = await boundary(ctx, true, { boundary: event.outcome === "completed", pending });
    return drafts.length ? { entries: [...(event.entries ?? []), ...drafts], continue: true } : undefined;
  };
  // Run start: every pending, unconsumed result is returned as ONE `before_agent_start` message. Pi
  // appends it with the run's starting messages (so the model sees it in this run); `message_end`
  // then acknowledges it against the session entry. If preparation fails after this handler, nothing
  // is appended and the next run start releases and re-delivers it.
  pi.on("before_agent_start", async (event, ctx) => {
    let bound: SubagentBinding;
    try { bound = current(ctx); } catch { return undefined; }
    try { await bound.run(() => bound.startRun(bound.runtime.scope.agentId, event.messageType !== "custom")); }
    catch (error) { if (!bound.signal.aborted) notifyError(ctx, error); return undefined; }
    const drafts = await boundary(ctx, true, { start: true });
    return drafts.length ? { message: batchMessage(drafts) } : undefined;
  });
  pi.on("turn_end", settle);
  pi.on("agent_before_settle", settle);
  pi.on("agent_settled", async (event, ctx) => {
    try {
      const bound = current(ctx);
      if (event.aborted) bound.markUserAborted();
    } catch { /* not bound */ }
    await boundary(ctx, false); // acknowledge what this run appended
    try { const bound = current(ctx); await bound.run(() => bound.settled(bound.runtime.scope.agentId)); } catch { /* not bound */ }
    // A result that settled after the run's last boundary would otherwise wait for the next prompt.
    try { current(ctx).schedule(); } catch { /* not bound */ }
  });
  // Manual compaction keeps Pi busy without a run boundary: resume delivery once it ends.
  for (const name of ["session_compact", "session_compact_failed"] as const) {
    (pi.on as (name: string, handler: (event: unknown, ctx: ExtensionContext) => void) => void)(name, (_event, ctx) => {
      try { current(ctx).schedule(); } catch { /* not bound */ }
    });
  }
  pi.on("message_end", (event, ctx) => {
    if (event.message.role === "custom" && event.message.customType === RESULT_MESSAGE_TYPE) void boundary(ctx, false);
  });
}

/** True only when the host's policy broker can issue and consume delegation proofs. */
export function canDelegateOnHost(runtime: HarnessRuntime): boolean {
  return typeof runtime.policy.consumeDelegationProof === "function" && typeof runtime.policy.withCurrentRevisions === "function";
}

/** False when the host's child runners have no exact-run queue route (managed worker-backed children). */
export function canSteerOnHost(runtime: HarnessRuntime): boolean {
  return runtime.runners.exactRunQueue !== false;
}

export async function registerManagedSubagents(pi: ExtensionAPI, runtime: HarnessRuntime, wiring?: ManagedWiring): Promise<void> {
  const root = runtime.scope.agentId === runtime.scope.rootAgentId;
  if (root) registerManagedAgentsView(pi, runtime);
  const leaf = (await runtime.sessions.requireAgent(runtime.scope.agentId)).level >= 3;
  const bound = new SubagentBinding(pi, runtime, { leaf });
  // Managed worker hosts (level-two agents) have no broker-owned delegation proof, root input lock
  // or exact-run queue port, so the subagent tools could never execute there: hide them.
  const hidden = leaf || !canDelegateOnHost(runtime);
  // Without launcher wiring the tools bind to a private binding no route guard trusts (fail closed).
  registerControls(pi, () => { bound.signal.throwIfAborted(); return bound; }, wiring?.claimSubagentRegistrar ?? (() => new SubagentToolBinding().claimRegistrar()), hidden, canSteerOnHost(runtime));
  pi.on("session_start", async (_event, ctx) => { await bound.run(() => bound.start(ctx)); });
  pi.on("session_shutdown", () => bound.dispose());
}

export function registerNativeSubagents(pi: ExtensionAPI, native: NativeFeatureAccess): void {
  registerNativeAgentsView(pi, native);
  let binding: SubagentBinding | undefined;
  registerControls(pi, (ctx) => {
    const runtime = native.requireRuntime(ctx);
    if (!binding || binding.runtime !== runtime) throw new Error("Subagents are not bound to the current native session.");
    binding.signal.throwIfAborted();
    return binding;
  }, native.claimSubagentRegistrar);
  native.onLifecycle({
    async ready(runtime, host) {
      const bound = new SubagentBinding(pi, runtime, { signal: host.signal, context: host.context, durable: true });
      binding = bound;
      try {
        const { refreshNativeProfile } = await import("../../core/runtime/native-composition.ts");
        await refreshNativeProfile(runtime);
        host.signal.throwIfAborted();
        await bound.run(() => bound.start(host.context));
      } catch (error) {
        binding = undefined;
        await bound.dispose();
        throw error;
      }
      return async () => {
        if (binding === bound) binding = undefined;
        await bound.dispose();
      };
    },
  });
}
