import { readFile } from "node:fs/promises";
import type { ExtensionAPI, ExtensionContext } from "../../core/pi/index.ts";
import { createKeyedLock } from "../../core/locks.ts";
import type { PendingResult, SessionSupervisor } from "../../core/sessions/index.ts";
import type { AgentId, EntryId } from "../../core/types.ts";

export const RESULT_MESSAGE_TYPE = "subagents.result.v1";
export interface DeliveryReference {
  readonly entryId: EntryId;
  readonly deliveryId: string;
  readonly parentId: AgentId;
  readonly runId: string;
  readonly agentId: AgentId;
  /** False when Pi exposes the entry in memory but has not yet persisted it. */
  readonly persisted?: boolean;
}
export interface ResultDeliveryPort {
  /** Read the Pi-owned session, not a second transcript or an in-memory send receipt. */
  entries(): readonly DeliveryReference[] | Promise<readonly DeliveryReference[]>;
  /** Returning is NOT a durable acknowledgement (Pi sendMessage returns void). */
  send(result: PendingResult): void;
  /** How `send` delivers; defaults to passive. */
  readonly mode?: ResultDeliveryMode;
}
export interface ResultFlushOptions {
  send: boolean;
  /** Resend passive markers whose append was not observed. Unused: run-start release replaces it. */
  retryMissing?: boolean;
  /** A Pi boundary event (`turn_end`/`agent_before_settle`) whose preview shows every message Pi
   * still holds for this session (`pendingDeliveries` plus the session itself). Absence there
   * proves an earlier attempt was not appended and will not be, so it may be resent once. */
  boundary?: boolean;
  /** Delivery IDs Pi still holds (boundary `context.pendingMessages` and earlier handlers' drafts). */
  pendingDeliveries?: ReadonlySet<string>;
  signal?: AbortSignal;
}

/** Pi append and supervisor ack are separate writes. Reconcile the stable embedded key first. */
export class ResultDeliveryLedger {
  private readonly lock = createKeyedLock();
  /**
   * Handed to Pi in the current parent run but not yet seen appended. Lives only from hand-off to
   * append within ONE run: `releaseRun` clears it at that run's end and at the next run's start
   * (anything not appended by then never will be, so it is pending again; nothing was appended twice).
   */
  private readonly queued = new Set<string>();
  /** Exact runs the parent already read by tool; cancel wins over any delivery not yet sent. */
  private readonly consumedRuns = new Set<string>();
  private readonly sessions: Pick<SessionSupervisor, "pendingResults" | "acknowledgeDelivery">;
  constructor(sessions: Pick<SessionSupervisor, "pendingResults" | "acknowledgeDelivery">) {
    this.sessions = sessions;
  }

  /** Forget a draft that was produced but then dropped before Pi could commit it. */
  release(parentId: AgentId, deliveryIds: readonly string[]): void {
    for (const id of deliveryIds) this.queued.delete(`${parentId}:${id}`);
  }

  /**
   * A parent run ended (or a new one starts): every hand-off of the previous run was appended by Pi
   * already (it flushes held messages before `agent_settled`, and on a failed preparation) or never
   * will be. Appended ones are found in the session and never resent; the rest become pending again.
   */
  async releaseRun(parentId: AgentId): Promise<void> {
    await this.lock.withLock(parentId, () => {
      for (const key of [...this.queued]) if (key.startsWith(`${parentId}:`)) this.queued.delete(key);
    });
  }

  /** Pending results not appended, not handed off in this run, and not consumed by a read. */
  async undelivered(parentId: AgentId, port: Pick<ResultDeliveryPort, "entries">): Promise<string[]> {
    return await this.lock.withLock(parentId, async () => {
      const entries = await port.entries();
      return (await this.sessions.pendingResults(parentId)).filter((result) => result.parentId === parentId &&
        !this.queued.has(`${parentId}:${result.deliveryId}`) && !this.isConsumed(parentId, result.outcome.runId) &&
        !entries.some((entry) => entry.deliveryId === result.deliveryId)).map((result) => result.deliveryId);
    });
  }

  /** Undo exactly the cancel-on-read that consume() reported creating (true); never another attempt's. */
  unconsume(parentId: AgentId, runId: string, created: boolean): void {
    if (created) this.consumedRuns.delete(`${parentId}:${runId}`);
  }

  /**
   * Synchronous cancel-on-read of one exact run: from now on no send (passive, boundary or wake)
   * of that run's result happens in this lifetime. `created` is false when an earlier attempt
   * already consumed it (then no rollback may happen); `fresh` is false when it was already handed to Pi.
   */
  consume(parentId: AgentId, runId: string): { created: boolean; fresh: boolean } {
    const key = `${parentId}:${runId}`;
    const created = !this.consumedRuns.has(key);
    this.consumedRuns.add(key);
    return { created, fresh: !this.queued.has(`${parentId}:result:${runId}`) };
  }

  isConsumed(parentId: AgentId, runId: string): boolean {
    return this.consumedRuns.has(`${parentId}:${runId}`);
  }

  async flush(parentId: AgentId, port: ResultDeliveryPort, options: ResultFlushOptions): Promise<void> {
    await this.lock.withLock(parentId, async () => {
      options.signal?.throwIfAborted();
      for (const result of await this.sessions.pendingResults(parentId)) {
        options.signal?.throwIfAborted();
        if (result.parentId !== parentId) throw new Error("Pending result belongs to another parent.");
        const key = `${parentId}:${result.deliveryId}`;
        const find = async () => (await port.entries()).find((entry) => entry.deliveryId === result.deliveryId &&
          entry.parentId === parentId && entry.runId === result.outcome.runId && entry.agentId === result.outcome.agentId);
        let reference = await find();
        options.signal?.throwIfAborted();
        const held = options.pendingDeliveries?.has(result.deliveryId) ?? false;
        // Recheck synchronously right before the send: a read that consumed this run meanwhile wins.
        if (!reference && options.send && !held && !this.isConsumed(parentId, result.outcome.runId) && (!this.queued.has(key) || options.boundary)) {
          // Keep a queued marker until Pi confirms append; a second boundary must not queue it twice.
          this.queued.add(key);
          try { port.send(result); } catch (error) { this.queued.delete(key); throw error; }
          reference = await find();
        }
        options.signal?.throwIfAborted();
        if (reference && reference.persisted !== false) {
          await this.sessions.acknowledgeDelivery(parentId, result.deliveryId, reference.entryId);
          this.queued.delete(key);
        }
      }
    });
  }
}

/** Every result a message carries: its own details plus any batched ones (wake-up batches). */
function detailList(value: unknown): ResultDetails[] {
  if (!details(value)) return [];
  const own = { deliveryId: value.deliveryId, parentId: value.parentId, runId: value.runId, agentId: value.agentId };
  const batch = "batch" in value && Array.isArray(value.batch) ? value.batch.filter(details).map((item) => ({ deliveryId: item.deliveryId, parentId: item.parentId, runId: item.runId, agentId: item.agentId })) : [];
  return [own, ...batch.filter((item) => item.deliveryId !== own.deliveryId)];
}
function details(value: unknown): value is Omit<DeliveryReference, "entryId"> {
  if (typeof value !== "object" || value === null) return false;
  return "deliveryId" in value && typeof value.deliveryId === "string" &&
    "parentId" in value && typeof value.parentId === "string" &&
    "runId" in value && typeof value.runId === "string" &&
    "agentId" in value && typeof value.agentId === "string";
}

/**
 * `passive` (default): Pi 1.6 `sendMessage(..., { triggerTurn: false })`. While a run is active Pi
 * holds it (`_pendingCustomMessages`, not cleared by abort/clearQueue) and appends it at the end of
 * the turn or run; while idle it appends immediately. Never starts a model call.
 * `boundary`: no send at all. `send` produces a public `CustomMessageEntryDraft` that the
 * `turn_end`/`agent_before_settle` handler returns with `continue: true`; Pi commits it to the
 * session after the handlers (atomically, never between a tool call and its result) and runs one
 * more model request. This is the steer-equivalent for an active parent.
 */
export type ResultDeliveryMode = "passive" | "boundary" | "start";
export type ResultDraft = { type: "custom_message"; customType: typeof RESULT_MESSAGE_TYPE; content: string; display: true; details: ResultDetails };
/** Display-only per-agent card data (names, never IDs) rendered by `view/notification.ts`. */
export interface ResultCard {
  name: string; status: ReturnType<typeof outcomeLabel>;
  toolUses?: number; tokens?: number; durationMs?: number; resultPreview: string;
}
export interface ResultStats { toolUses?: number; tokens?: number; durationMs?: number }
type ResultDetails = { deliveryId: string; parentId: AgentId; runId: string; agentId: AgentId; batch?: ResultDetails[] } & Partial<ResultCard> & { others?: ResultCard[] };
const PREVIEW_LIMIT = 4_000;
/** Run start: one message for every pending result, in completion order. */
export function batchMessage(drafts: readonly ResultDraft[]): Omit<ResultDraft, "type"> {
  const [first] = drafts;
  if (!first) throw new Error("Empty result batch.");
  if (drafts.length === 1) return { customType: first.customType, display: true, content: first.content, details: first.details };
  const strip = ({ batch: _b, others: _o, ...rest }: ResultDetails): ResultDetails => rest;
  return {
    customType: RESULT_MESSAGE_TYPE, display: true,
    content: drafts.map((draft) => draft.content).join("\n\n"),
    details: { ...strip(first.details), batch: drafts.map((draft) => strip(draft.details)), others: drafts.slice(1).flatMap((draft) => card(draft.details) ?? []) },
  };
}
/** Display card fields of one result's details, if present. */
export function card(value: unknown): ResultCard | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Partial<ResultCard>;
  if (typeof v.name !== "string" || typeof v.status !== "string" || typeof v.resultPreview !== "string") return undefined;
  if (!["completed", "failed", "stopped", "budget-limited"].includes(v.status)) return undefined;
  const n = (x: unknown) => typeof x === "number" && Number.isFinite(x) && x > 0 ? x : undefined;
  const toolUses = n(v.toolUses), tokens = n(v.tokens), durationMs = n(v.durationMs);
  return { name: v.name, status: v.status, resultPreview: v.resultPreview, ...(toolUses ? { toolUses } : {}), ...(tokens ? { tokens } : {}), ...(durationMs ? { durationMs } : {}) };
}
/** Plain outcome for the parent: completed / failed / stopped / budget-limited. */
export function outcomeLabel(outcome: PendingResult["outcome"]): "completed" | "failed" | "stopped" | "budget-limited" {
  if (outcome.status === "completed") return "completed";
  if (outcome.status === "failed") return "failed";
  // child-budget.ts reports a curtailed run as `interrupted` with a "Child stopped at/before ... limit" error.
  return /^Child stopped (at|before) .*limit/.test(outcome.error ?? "") ? "budget-limited" : "stopped";
}
/** User/model-facing text names the agent; internal IDs stay in non-rendered `details` keys only. */
export function resultMessage(result: PendingResult, name?: string, stats: ResultStats = {}, ids: Iterable<string | undefined> = []): Omit<ResultDraft, "type"> {
  const who = name ?? "subagent";
  const known = [...new Set([...ids, result.outcome.agentId, result.outcome.runId, result.parentId, result.deliveryId])]
    .filter((id): id is string => typeof id === "string" && id.length >= 4).sort((a, b) => b.length - a.length);
  const hide = (text: string) => {
    let out = text.split(result.outcome.agentId).join(who).split(result.outcome.runId).join("run");
    for (const id of known) out = out.split(id).join("[id]");
    return out;
  };
  const status = outcomeLabel(result.outcome);
  const full = hide(`${result.outcome.summary}${result.outcome.error ? `\nError: ${result.outcome.error}` : ""}`);
  const fetch = name ? ` Full result: get_subagent_result with agent "${name}".` : "";
  const body = full.length > PREVIEW_LIMIT ? `${full.slice(0, PREVIEW_LIMIT)}\n[truncated; use get_subagent_result for the full output]` : full;
  const n = (x: number | undefined) => x !== undefined && Number.isFinite(x) && x > 0 ? x : undefined;
  const toolUses = n(stats.toolUses), tokens = n(stats.tokens), durationMs = n(stats.durationMs);
  return {
    customType: RESULT_MESSAGE_TYPE,
    display: true,
    content: `Subagent ${who}: ${status}\n${body}\nChanges remain staged in the child; review and explicitly merge them.${fetch}`,
    details: {
      deliveryId: result.deliveryId, parentId: result.parentId, runId: result.outcome.runId, agentId: result.outcome.agentId,
      name: who, status, resultPreview: body.slice(0, PREVIEW_LIMIT),
      ...(toolUses ? { toolUses } : {}), ...(tokens ? { tokens } : {}), ...(durationMs ? { durationMs } : {}),
    },
  };
}
/** Delivery IDs of result messages in a list of Pi messages or boundary drafts. */
export function resultDeliveryIds(items: readonly unknown[]): Set<string> {
  const ids = new Set<string>();
  for (const item of items) {
    if (typeof item === "object" && item !== null && "customType" in item && item.customType === RESULT_MESSAGE_TYPE &&
        "details" in item) for (const entry of detailList(item.details)) ids.add(entry.deliveryId);
  }
  return ids;
}
export function piResultDeliveryPort(
  pi: Pick<ExtensionAPI, "sendMessage">,
  ctx: { sessionManager: Pick<ExtensionContext["sessionManager"], "getEntries"> & Partial<Pick<ExtensionContext["sessionManager"], "getSessionFile">> },
  options: { persisted?: boolean; signal?: AbortSignal; mode?: ResultDeliveryMode; drafts?: ResultDraft[]; names?: ReadonlyMap<AgentId, string>; stats?: (agentId: AgentId, runId: string) => ResultStats | undefined; ids?: readonly string[] } = {},
): ResultDeliveryPort {
  const message = (result: PendingResult) => resultMessage(result, options.names?.get(result.outcome.agentId), options.stats?.(result.outcome.agentId, result.outcome.runId) ?? {}, options.ids ?? []);
  return {
    mode: options.mode ?? "passive",
    entries: async () => {
      options.signal?.throwIfAborted();
      const references = ctx.sessionManager.getEntries().flatMap((entry) =>
        entry.type === "custom_message" && entry.customType === RESULT_MESSAGE_TYPE
          ? detailList(entry.details).map((item) => ({ entryId: entry.id, ...item }))
          : []);
      if (!options.persisted || !references.length) return references;
      const file = ctx.sessionManager.getSessionFile?.();
      if (!file) throw new Error("Durable result reconciliation requires Pi's actual session file.");
      let text: string;
      try { text = await readFile(file, { encoding: "utf8", ...(options.signal ? { signal: options.signal } : {}) }); }
      catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        // Pi buffers entries until its first assistant response. Memory visibility is not durability.
        return references.map((entry) => ({ ...entry, persisted: false }));
      }
      const persisted = new Map<string, unknown>();
      // A concurrent append may leave the last line incomplete; it is not a receipt yet.
      for (const line of text.slice(0, text.lastIndexOf("\n") + 1).split("\n")) {
        if (!line) continue;
        const entry: unknown = JSON.parse(line);
        if (typeof entry === "object" && entry !== null && "type" in entry && entry.type === "custom_message" &&
            "customType" in entry && entry.customType === RESULT_MESSAGE_TYPE && "id" in entry && typeof entry.id === "string" && "details" in entry) persisted.set(entry.id, entry.details);
      }
      return references.map((entry) => {
        const saved = persisted.get(entry.entryId);
        return { ...entry, persisted: detailList(saved).some((item) => item.deliveryId === entry.deliveryId && item.parentId === entry.parentId && item.runId === entry.runId && item.agentId === entry.agentId) };
      });
    },
    send: (result) => {
      options.signal?.throwIfAborted();
      if (options.mode === "boundary" || options.mode === "start") {
        // start: collected; the caller returns ONE batched message from `before_agent_start`.
        if (!options.drafts) throw new Error("Boundary result delivery requires a draft collector.");
        options.drafts.push({ type: "custom_message", ...message(result) });
        return;
      }
      pi.sendMessage(message(result), { triggerTurn: false });
    },
  };
}
