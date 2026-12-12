import type { HarnessRuntime } from "../runtime/index.ts";
import type { AgentRunner, QueuedInput } from "../sessions/index.ts";

export class ManagedInterruptError extends AggregateError {
  readonly unsent: readonly QueuedInput[];
  constructor(errors: readonly unknown[], unsent: readonly QueuedInput[]) {
    super(errors, "Managed interruption completed with cleanup failures; unsent inputs remain available.");
    this.unsent = unsent;
  }
}

/** One input lock, ID-preserving drafts, and independent cleanup even after partial failure. */
export async function interruptManagedAgent(runtime: HarnessRuntime, runner: AgentRunner): Promise<readonly QueuedInput[]> {
  return runtime.sessions.withInputLock(runner.agentId, async () => {
    const errors: unknown[] = [];
    let queued: readonly QueuedInput[] = [];
    try { queued = await runner.clearQueuedInput(); } catch (error) { errors.push(error); }
    if (queued.length) {
      try { await runtime.sessions.mergeDraft(runner.agentId, queued); } catch (error) { errors.push(error); }
    }
    // Start both cancellations before waiting for Pi, including when draft storage failed.
    const cancellations = Promise.allSettled([
      Promise.resolve().then(() => runtime.approvals.cancelPendingFor(runner.agentId)),
      Promise.resolve().then(() => runtime.commands.cancelFor(runner.agentId)),
    ]);
    let aborted = false;
    try { await runner.abortAndWait(); aborted = true; } catch (error) { errors.push(error); }
    const results = await cancellations;
    for (const result of results) if (result.status === "rejected") errors.push(result.reason);
    if (aborted && results.every((result) => result.status === "fulfilled")) {
      try { await runtime.sessions.recordInterruption(runner.agentId); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new ManagedInterruptError(errors, queued);
    return queued;
  });
}
