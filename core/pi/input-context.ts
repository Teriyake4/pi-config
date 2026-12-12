import { AsyncLocalStorage } from "node:async_hooks";

export interface ManagedInputContext {
  readonly id: string;
  readonly agentId: string;
  readonly runId?: string;
}
export type ManagedInputAbandonReason = "rejected";
export interface ManagedInputLifecycle {
  /** Only the adapter may call this after proving the attempt is definitely unsent. */
  abandon(reason: ManagedInputAbandonReason): Promise<void>;
  /** Forget cleanup closures after actual native persistence, without abandoning the input. */
  complete(): void;
}
interface InputScope {
  readonly input: ManagedInputContext;
  readonly handlers: Set<(reason: ManagedInputAbandonReason) => void | Promise<void>>;
  finalized: boolean;
}
const inputContext = new AsyncLocalStorage<InputScope>();

/** Adapter-owned identity and attempt-local cleanup, never inferred from text or a global ID map. */
export function withManagedInput<T>(input: ManagedInputContext, action: (lifecycle: ManagedInputLifecycle) => T): T {
  if (!input.id || !input.agentId) throw new Error("Managed input requires its exact input and agent IDs.");
  const scope: InputScope = { input: Object.freeze({ id: input.id, agentId: input.agentId, ...(input.runId ? { runId: input.runId } : {}) }), handlers: new Set(), finalized: false };
  let abandoning: Promise<void> | undefined;
  const lifecycle: ManagedInputLifecycle = {
    abandon(reason) {
      abandoning ??= inputContext.run(scope, async () => {
        if (scope.finalized) return;
        scope.finalized = true;
        const handlers = [...scope.handlers]; scope.handlers.clear();
        const results = await Promise.allSettled(handlers.map(async (handler) => handler(reason)));
        const errors = results.filter((result) => result.status === "rejected").map((result) => result.reason);
        if (errors.length) throw new AggregateError(errors, "Managed input abandonment failed.");
      });
      return abandoning;
    },
    complete() { scope.finalized = true; scope.handlers.clear(); },
  };
  return inputContext.run(scope, () => action(lifecycle));
}

export function currentManagedInput(): ManagedInputContext | undefined {
  return inputContext.getStore()?.input;
}

/** Register while preparing this attempt; cleanup must reconcile persistence before releasing a claim. */
export function registerManagedInputAbandon(handler: (reason: ManagedInputAbandonReason) => void | Promise<void>): () => void {
  const scope = inputContext.getStore();
  if (!scope || scope.finalized) throw new Error("Managed input cleanup requires an active input attempt.");
  scope.handlers.add(handler);
  return () => { scope.handlers.delete(handler); };
}
