/**
 * Per-run turn/context budget for controlled child sessions (never the root).
 *
 * Lifecycle (wired by sdk.ts/host.ts, Pi 1.6 agent-core contracts):
 * - `reset(limits)` at each accepted run start (`before_agent_start`); continuations
 *   inside the same run share the budget.
 * - `prepare(messages)` runs inside `transformContext`, after extension/context
 *   augmentation, and may append a non-persisted wrap-up notice so the model
 *   still has room for a final answer.
 * - `admit(context)` runs in the stream function immediately before the provider.
 *   It counts admitted model turns and throws `CHILD_BUDGET_STOP` (a fixed string,
 *   never provider data) for any request beyond the hard bound. Pi turns that
 *   throw into an `error` assistant message without contacting the provider.
 * - `finishTurn(turn)` runs at Pi's safe `finishTurn` boundary, after already
 *   dispatched tools have completed, and ends the loop once the budget is spent.
 * - `outcome()` reports a truthful stop only when the budget actually curtailed
 *   work (pending tool results, queued input, continuation, or a rejected call).
 *   A model that answered naturally on its last allowed turn completes normally.
 */
export const CHILD_BUDGET_STOP = "Managed child budget exhausted before this model request.";

export interface ChildBudgetLimits { readonly maxTurns?: number; readonly maxContextTokens?: number }
/** `limit`: the loop ended at the bound after the last admitted turn (work was cut short).
 * `hard-gate`: a model request was refused before provider contact. */
export interface ChildBudgetStop { readonly reason: "turns" | "context"; readonly stage: "limit" | "hard-gate"; readonly error: string }
type Message = { readonly role: string; readonly content?: unknown; readonly stopReason?: unknown; readonly errorMessage?: unknown };

/** Conservative (over-)estimate: ~3 serialized characters per token, functions dropped. */
export function estimateContextTokens(value: unknown): number {
  try {
    const text = JSON.stringify(value, (_key, item: unknown) => typeof item === "function" ? undefined : typeof item === "bigint" ? item.toString() : item);
    return Math.ceil((text?.length ?? 0) / 3);
  } catch { return Number.POSITIVE_INFINITY; }
}

export function isBudgetRejection(message: Message): boolean {
  return message.role === "assistant" && message.stopReason === "error" && message.errorMessage === CHILD_BUDGET_STOP;
}

const positive = (value: unknown): number | undefined => typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
const hasToolCalls = (message: Message): boolean => Array.isArray(message.content) && message.content.some((part: { type?: unknown }) => part?.type === "toolCall");

export type ChildBudget = ReturnType<typeof createChildBudget>;

export function createChildBudget() {
  let limits: { maxTurns?: number; maxContextTokens?: number } | undefined;
  let turns = 0;
  /** Armed only when a context wrap-up notice actually reached the provider. */
  let contextWrapUpTurn: number | undefined;
  let stopped: "turns" | "context" | undefined;
  let curtailed: "limit" | "hard-gate" | undefined;
  /** The most recent model turn ended in a real provider error/abort (not a budget rejection). */
  let providerFailed = false;
  const softContext = (max: number) => max - Math.min(Math.floor(max / 2), Math.max(1024, Math.floor(max * 0.2)));
  // Request-local notices (identity survives convertToLlm for user messages). Never persisted.
  const notices = new WeakMap<object, "turns" | "context">();
  const noticeOf = (message: unknown) => typeof message === "object" && message !== null ? notices.get(message) : undefined;
  const stop = (reason: "turns" | "context") => { if (stopped) return; stopped = reason; listener?.(); };
  let listener: (() => void) | undefined;
  return {
    /** Synchronous notification at the exact moment the budget stops (admission fence). */
    onStop(callback: () => void): void { listener = callback; },
    /** Start a new run. Limits come from the persisted, parent-attenuated child options. */
    reset(input?: ChildBudgetLimits): void {
      const maxTurns = positive(input?.maxTurns), maxContextTokens = positive(input?.maxContextTokens);
      limits = maxTurns || maxContextTokens ? { ...(maxTurns ? { maxTurns } : {}), ...(maxContextTokens ? { maxContextTokens } : {}) } : undefined;
      turns = 0; contextWrapUpTurn = undefined; stopped = undefined; curtailed = undefined; providerFailed = false;
    },
    get active(): boolean { return limits !== undefined; },
    get stopped(): boolean { return stopped !== undefined; },
    get turns(): number { return turns; },
    /** transformContext stage: estimate after augmentation and add a wrap-up notice. */
    prepare<T extends Message>(messages: T[]): T[] {
      if (!limits || stopped) return messages;
      const next = turns + 1;
      const reason = limits.maxTurns && next >= limits.maxTurns ? "turns"
        : limits.maxContextTokens && estimateContextTokens(messages) >= softContext(limits.maxContextTokens) ? "context" : undefined;
      if (!reason) return messages;
      const text = reason === "turns"
        ? `Harness budget notice: this is your final model turn (${next} of ${limits.maxTurns}). Do not start new tool calls. Reply now with your final answer: summarize what you completed, what remains unfinished, and any caveats.`
        : "Harness budget notice: your context budget is nearly exhausted. Do not start new tool calls. Reply now with your final answer: summarize what you completed, what remains unfinished, and any caveats.";
      const notice = { role: "user", content: text, timestamp: Date.now() } as unknown as T;
      const next_ = [...messages, notice];
      // Only while room remains: the notice itself must never push a request over the hard bound.
      if (limits.maxContextTokens && estimateContextTokens(next_) > limits.maxContextTokens) return messages;
      notices.set(notice, reason);
      return next_;
    },
    /** Stream-function stage: the hard bound, on the final provider context. Throws before
     * any provider contact. Returns the context to send: if only the advisory notice makes it
     * too large, the notice is dropped instead of rejecting an otherwise admissible request. */
    admit<C>(context: C): C {
      if (!limits) return context;
      if (!stopped && limits.maxTurns && turns >= limits.maxTurns) stop("turns");
      let sent = context;
      const messages = (context as { messages?: unknown })?.messages;
      if (!stopped && limits.maxContextTokens && estimateContextTokens(sent) > limits.maxContextTokens) {
        if (Array.isArray(messages) && messages.some(noticeOf)) sent = { ...context, messages: messages.filter((message) => !noticeOf(message)) };
        if (estimateContextTokens(sent) > limits.maxContextTokens) stop("context");
      }
      if (stopped) { curtailed = "hard-gate"; throw new Error(CHILD_BUDGET_STOP); }
      turns++;
      providerFailed = false;
      // Arm the context wrap-up only if its notice survives into the request actually sent.
      const finalMessages = (sent as { messages?: unknown })?.messages;
      if (Array.isArray(finalMessages) && finalMessages.some((message) => noticeOf(message) === "context")) contextWrapUpTurn ??= turns;
      return sent;
    },
    /** Every assistant message_end, including Pi's handleRunFailure messages for thrown
     * provider/stream errors (which bypass finishTurn). A real provider failure on the last
     * admitted turn ends the run without any further (hard-gated) request, so the provider's
     * error stays the outcome. */
    observe(message: Message): void {
      if (!limits || message.role !== "assistant" || isBudgetRejection(message)) return;
      if (message.stopReason !== "error" && message.stopReason !== "aborted") return;
      providerFailed = true;
      if (limits.maxTurns && turns >= limits.maxTurns) stop("turns");
      else if (contextWrapUpTurn !== undefined && turns >= contextWrapUpTurn) stop("context");
    },
    /** Safe SDK boundary after the turn's dispatched tools have finished. */
    finishTurn(turn: { readonly message: Message; readonly toolResults: readonly unknown[] }, queued: boolean): { action: "end" } | undefined {
      if (!limits) return undefined;
      // Provider failures/aborts keep their own truthful status; they are not budget curtailment.
      if (!isBudgetRejection(turn.message) && (turn.message.stopReason === "error" || turn.message.stopReason === "aborted")) providerFailed = true;
      if (limits.maxTurns && turns >= limits.maxTurns) stop("turns");
      else if (contextWrapUpTurn !== undefined && turns >= contextWrapUpTurn) stop("context");
      if (!stopped) return undefined;
      if (!providerFailed && (turn.toolResults.length || hasToolCalls(turn.message) || queued)) curtailed ??= "limit";
      return { action: "end" };
    },
    /** A queue/extension continuation was refused because the budget is spent. */
    suppress(): boolean {
      if (!stopped) return false;
      if (!providerFailed) curtailed ??= "limit";
      return true;
    },
    outcome(): ChildBudgetStop | undefined {
      if (!limits || !stopped || !curtailed || (providerFailed && curtailed !== "hard-gate")) return undefined;
      const stage = curtailed;
      if (stopped === "turns") return { reason: "turns", stage, error: `Child stopped at its turn limit (${limits.maxTurns} model turns); work may be incomplete.` };
      return { reason: "context", stage, error: stage === "hard-gate"
        ? `Child stopped before a model request that would exceed its context limit (about ${limits.maxContextTokens} tokens); work may be incomplete.`
        : `Child stopped at its context limit (about ${limits.maxContextTokens} tokens) after a final wrap-up turn; work may be incomplete.` };
    },
  };
}
