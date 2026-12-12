import { randomUUID } from "node:crypto";
import { ContractError } from "../errors.ts";
import { assertChildLaunch } from "../runtime/scopes.ts";
import type { HarnessRuntime } from "../runtime/index.ts";
import type { PolicyRevisionFence, PolicySnapshot } from "../policy/index.ts";
import { isPolicyAttenuated } from "../policy/rules.ts";
import type {
  AgentRecord, AgentRun, AgentRunner, ChildTask, InputIntent, InputMessage, InputReceipt, PendingApproval, QueueInputAdmission, RunOutcome, SpawnMode,
} from "../sessions/index.ts";
import type { AgentId, Cancellation, GroupId, Revision } from "../types.ts";
import type { ChangeSelection, WorkspaceSnapshot } from "../workspace/index.ts";

export type SubagentServices = Pick<HarnessRuntime,
  "scope" | "sessions" | "workspace" | "policy" | "runners" | "approvals" | "commands" | "journal">;

export interface ChildResult {
  readonly childId: AgentId;
  readonly outcome?: RunOutcome;
  /** Includes startup/capture failures that cannot themselves be persisted as an outcome. */
  readonly error?: string;
  readonly runId?: string;
  readonly receipt?: InputReceipt;
}
export interface GroupResult {
  readonly groupId: GroupId;
  readonly childIds: readonly AgentId[];
  readonly results?: readonly ChildResult[];
}
export interface SubagentControllerOptions {
  readonly services: SubagentServices;
  /** Reports infrastructure/background errors; never used as a substitute for recordOutcome. */
  readonly reportError: (error: unknown) => void;
  readonly signal?: AbortSignal;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
function requireText(text: string): void {
  if (!text.trim()) throw new ContractError("A child task or follow-up must not be empty.");
}

/** Match the active run, legacy idle state, observed idle generation, or interrupted outcome. */
/** Run + saved-session identity pinned by a model route at admission. */
export interface PinnedChildRun { readonly run: ChildDispatchFence; readonly session: { readonly id: string; readonly file: string } }
export type ChildDispatchFence = string | null | { readonly idleAfterRunId: string | null } | { readonly interruptedRunId: string };

// Shared by the spawning controller and the root view for this supervisor only.
// Entries are installed and consumed under the same child input lock.
const unattached = new WeakMap<SubagentServices["sessions"], Map<AgentId, string>>();

/** Fence the stop under the input lock. `beforeStop` is an admission guard only;
 * `requireOwned` must validate durable ownership independently of a dialog's lifetime. */
export async function stopChild(services: Pick<SubagentServices, "sessions" | "runners" | "approvals" | "commands">,
  id: string, requireOwned: () => Promise<AgentRecord>, expectedRun?: string, beforeStop?: () => void): Promise<void> {
  const { sessions, runners, approvals, commands } = services;
  const { initial, runner } = await sessions.withInputLock(id, async () => {
    const child = await requireOwned();
    if (child.id !== id) throw new ContractError("Child identity mismatch.");
    if (expectedRun !== undefined && child.activeRunId !== expectedRun) throw new ContractError("The selected child run changed; no interruption was requested.");
    if (!["starting", "running", "waiting-approval"].includes(child.status)) throw new ContractError(`Interrupt is not valid while ${child.status}.`);
    const runId = child.activeRunId;
    if (child.status === "starting" && runId && unattached.get(sessions)?.get(id) === runId) {
      // Startup checks the exact reservation while holding this lock before it can attach.
      beforeStop?.();
      await sessions.recordInterruption(id);
      return { initial: child, runner: undefined };
    }
    const runner = runners.for(id);
    if (runner.agentId !== id) throw new ContractError("Runner identity mismatch.");
    beforeStop?.();
    await sessions.setStatus(id, "stopping");
    return { initial: child, runner };
  });
  if (!runner) return;
  const runId = initial.activeRunId;
  const errors: unknown[] = [];
  try {
    const queued = await runner.clearQueuedInput();
    if (queued.length) await sessions.mergeDraft(id, queued);
  } catch (error) { errors.push(error); }
  const cancelled = await Promise.allSettled([approvals.cancelPendingFor(id), commands.cancelFor(id)]);
  const aborted = await Promise.allSettled([runner.abortAndWait()]);
  for (const result of [...cancelled, ...aborted]) if (result.status === "rejected") errors.push(result.reason);
  if (errors.length) throw new AggregateError(errors, "Cancellation was not fully acknowledged; interruption not recorded.");
  await sessions.withInputLock(id, async () => {
    const child = await requireOwned();
    if (child.id !== initial.id || child.parentId !== initial.parentId || child.workspaceId !== initial.workspaceId ||
        child.workingCopyId !== initial.workingCopyId || child.session.id !== initial.session.id || child.session.file !== initial.session.file) {
      throw new ContractError("Child identity changed during interruption.");
    }
    if (child.status === "stopping" && child.activeRunId === runId) await sessions.recordInterruption(id);
    else if (child.activeRunId || child.status !== "interrupted" || (runId && (await sessions.latestOutcome?.(id))?.runId !== runId)) {
      throw new ContractError("The selected child run changed during interruption.");
    }
  });
}

export class SubagentController {
  private readonly services: SubagentServices;
  private readonly reportError: (error: unknown) => void;
  private readonly background = new Map<string, Promise<readonly ChildResult[]>>();
  private readonly active = new Set<AgentId>();
  private readonly lifetime = new AbortController();
  private readonly signal: AbortSignal;
  private readonly operations = new Set<Promise<unknown>>();
  private closing: Promise<void> | undefined;

  constructor(options: SubagentControllerOptions) {
    this.services = options.services;
    this.signal = options.signal ? AbortSignal.any([options.signal, this.lifetime.signal]) : this.lifetime.signal;
    this.reportError = (error) => { try { options.reportError(error); } catch { /* Reporters cannot reject sibling results. */ } };
  }

  private actor(parentId: AgentId): void {
    this.signal.throwIfAborted();
    if (parentId !== this.services.scope.agentId) throw new ContractError("Operation belongs to another managed agent.");
  }

  async ownedChild(parentId: AgentId, childId: AgentId): Promise<AgentRecord> {
    this.actor(parentId);
    const child = await this.services.sessions.requireAgent(childId);
    if (child.parentId !== parentId) throw new ContractError("Child is not owned by this agent.");
    return child;
  }

  /** Interactive-root controls (not model delegation) may target a descendant, never a peer/root. */
  async controlledChild(childId: AgentId): Promise<AgentRecord> {
    const { scope, sessions } = this.services;
    const child = await sessions.requireAgent(childId);
    const seen = new Set<string>();
    let cursor = child;
    while (cursor.parentId !== undefined && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      if (cursor.parentId === scope.agentId) return child;
      cursor = await sessions.requireAgent(cursor.parentId);
    }
    throw new ContractError("Agent is not a controlled descendant.");
  }

  private async modelDispatch<T>(actor: string, signal: AbortSignal, action: (enter: () => void) => Promise<T>): Promise<T> {
    const { sessions, scope } = this.services;
    let entered = false;
    const operation = async () => {
      const locked = () => sessions.withInputLock(actor, async () => {
        signal.throwIfAborted();
        const current = await sessions.requireAgent(actor);
        if (current.level >= 3) throw new ContractError("Level 3 agents cannot delegate.");
        if (current.status === "stopping" || current.status === "interrupted" ||
            (actor !== scope.rootAgentId && (current.parentId !== scope.rootAgentId || current.level !== 2))) {
          throw new ContractError("Delegating actor stopped or changed ancestry.");
        }
        signal.throwIfAborted();
        return action(() => { signal.throwIfAborted(); entered = true; });
      });
      signal.throwIfAborted();
      return actor === scope.rootAgentId ? locked() : sessions.withInputLock(scope.rootAgentId, async () => {
        signal.throwIfAborted();
        return locked();
      });
    };
    let cancel!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      cancel = () => { if (!entered) reject(signal.reason); };
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) cancel();
    });
    try { return await Promise.race([operation(), cancelled]); }
    finally { signal.removeEventListener("abort", cancel); }
  }

  private trackOperation<T>(operation: Promise<T>): Promise<T> {
    this.operations.add(operation);
    void operation.finally(() => { this.operations.delete(operation); }).catch(() => {});
    return operation;
  }

  spawnGroup(parentId: AgentId, tasks: readonly ChildTask[], mode: SpawnMode = "blocking", cancellation?: Cancellation, atDispatch?: () => Promise<void>): Promise<GroupResult> {
    return this.trackOperation(this.spawn(parentId, tasks, mode, cancellation, atDispatch));
  }

  private async spawn(parentId: AgentId, tasks: readonly ChildTask[], mode: SpawnMode, cancellation?: Cancellation, atDispatch?: () => Promise<void>): Promise<GroupResult> {
    this.actor(parentId);
    const work = { signal: AbortSignal.any([this.signal, ...(mode === "blocking" && cancellation?.signal ? [cancellation.signal] : [])]) };
    if (mode !== "blocking" && mode !== "async") throw new ContractError("Unknown spawn mode.");
    if (!tasks.length) throw new ContractError("A group requires at least one task.");
    const capturedTasks = structuredClone(tasks);
    for (const task of capturedTasks) requireText(task.task);
    const { sessions, workspace, policy } = this.services;
    const dispatchSignal = AbortSignal.any([work.signal, ...(cancellation?.signal ? [cancellation.signal] : [])]);
    const prepared = await this.modelDispatch(parentId, dispatchSignal, async enter => {
      enter();
      work.signal.throwIfAborted();
      const parent = await sessions.requireAgent(parentId);
      if (parent.level >= 3) throw new ContractError("Level 3 agents cannot spawn children.");
      const ceiling = structuredClone(await policy.effective(parentId));
      const creationCeiling = await workspace.policyFor(parentId);
      if (ceiling.revision !== parent.policyRevision || !isPolicyAttenuated(ceiling, creationCeiling)) throw new ContractError("Parent policy binding is stale or exceeds its workspace creation ceiling.");
      const base = await workspace.snapshotPermittedState(parentId, { signal: dispatchSignal });
      if (base.copyId !== parent.workingCopyId) throw new ContractError("Parent snapshot belongs to another copy.");
      cancellation?.signal?.throwIfAborted();
      await atDispatch?.();
      cancellation?.signal?.throwIfAborted();
      work.signal.throwIfAborted();
      const group = await sessions.registerGroup(parentId, capturedTasks, mode, { signal: dispatchSignal, base: { snapshot: base, policyRevision: ceiling.revision } });
      if (group.parentId !== parentId || group.mode !== mode || group.childIds.length !== tasks.length ||
          new Set(group.childIds).size !== group.childIds.length) throw new ContractError("Invalid registered group.");
      return { parent, ceiling, base, group };
    });
    const { parent, ceiling, base, group } = prepared;
    const copies = new Set<string>([base.copyId]);
    const pending = unattached.get(sessions) ?? new Map<AgentId, string>();
    unattached.set(sessions, pending);
    // Each branch catches its own errors, including failures before a run ID can be allocated.
    const completion = Promise.all(group.childIds.map((id) => this.capture(id, mode === "async", async (run) => {
      const launch = await sessions.withInputLock(id, async () => {
        if (pending.get(id) === run.id) pending.delete(id);
        work.signal.throwIfAborted();
        const child = await this.ownedChild(parentId, id);
        if (child.activeRunId !== run.id || child.status !== "starting") throw new ContractError("Child reservation stopped during startup.");
        const childPolicy = await policy.effective(id);
        await this.validateCeiling(child, childPolicy, ceiling);
        const worktree = child.childOptions?.isolation === "worktree";
        // Prepared-copy caches may return the copy allocated by prepareChild; the kind check below still enforces isolation.
        const copy = worktree ? await workspace.createChildCopy(id, base, childPolicy, { requireDetachedGit: true }) : await workspace.createChildCopy(id, base, childPolicy);
        if (worktree && copy.kind !== "git") throw new ContractError("Worktree isolation was requested but the child copy has no detached Git lineage.");
        if (copy.agentId !== id || copy.workspaceId !== parent.workspaceId || copies.has(copy.id)) {
          throw new ContractError("Children must have separate working copies of the shared base.");
        }
        copies.add(copy.id);
        await sessions.bindChildResources(id, { workingCopyId: copy.id, policyRevision: childPolicy.revision, session: child.session });
        const bound = await sessions.requireAgent(id);
        if (bound.workingCopyId !== copy.id || bound.policyRevision !== childPolicy.revision || bound.profileId !== childPolicy.profileId) {
          throw new ContractError("Child copy/policy is not durably bound; shared session binding support is required.");
        }
        if ((await policy.effective(parentId)).revision !== ceiling.revision) throw new ContractError("Parent policy changed during child startup.");
        const childLaunch = {
          scope: { ...this.services.scope, agentId: id, parentId, workingCopyId: copy.id, policyRevision: childPolicy.revision },
          agent: bound, run, parentCeiling: ceiling,
        };
        assertChildLaunch({ ...this.services.scope, workingCopyId: parent.workingCopyId, policyRevision: parent.policyRevision }, parent, childLaunch);
        const runner = await this.services.runners.startChild(childLaunch, work);
        await sessions.setStatus(id, "running");
        return runner;
      });
      return this.prompt(launch, run, parentId, (await sessions.requireAgent(id)).task, base, work);
    }, () => sessions.withInputLock(id, async () => {
      work.signal.throwIfAborted();
      const run = await sessions.createRun(id, { notifyParent: mode === "async" });
      pending.set(id, run.id);
      return run;
    }))));
    if (mode === "async") {
      this.track(group.id, completion);
      return { groupId: group.id, childIds: group.childIds };
    }
    return { groupId: group.id, childIds: group.childIds, results: await completion };
  }

  private async validateCeiling(child: AgentRecord, policy: PolicySnapshot, ceiling: PolicySnapshot): Promise<void> {
    const inherited = await this.services.sessions.parentPermissionCeiling(child.id);
    if (policy.agentId !== child.id || policy.parentCeilingRevision !== ceiling.revision ||
        inherited?.agentId !== ceiling.agentId || inherited.revision !== ceiling.revision ||
        !isPolicyAttenuated(policy, ceiling) || !isPolicyAttenuated(policy, inherited)) {
      throw new ContractError("Child policy must be attenuated by its persisted parent ceiling.");
    }
  }

  private async prompt(runner: AgentRunner, run: AgentRun, parentId: AgentId, text: string, base?: WorkspaceSnapshot, cancellation?: Cancellation, interactive = false, inputId = `subagents:${run.id}`): Promise<RunOutcome> {
    if (runner.agentId !== run.agentId || runner.kind !== "rpc") throw new ContractError("Child requires its own controlled SDK/RPC runner.");
    const outcome = await runner.promptUntilSettled(run, { id: inputId, text, intent: "followUp" }, cancellation);
    if (outcome.runId !== run.id || outcome.agentId !== run.agentId) throw new ContractError("Runner returned another run's outcome.");
    // The runner port settles on native agent_settled, including retries/queued continuations.
    if (interactive) await this.controlledChild(run.agentId);
    else await this.ownedChild(parentId, run.agentId);
    const proposal = base ? await this.services.workspace.diffFromBase(run.agentId, base) : await this.services.workspace.proposal(run.agentId);
    if (proposal.agentId !== run.agentId || proposal.copyId !== (await this.services.sessions.requireAgent(run.agentId)).workingCopyId) {
      throw new ContractError("Proposal does not belong to the child's persisted copy.");
    }
    return { ...outcome, proposal };
  }

  private capture(childId: AgentId, notifyParent: boolean, action: (run: AgentRun) => Promise<RunOutcome>, create?: () => Promise<AgentRun>, cancellation?: Cancellation): Promise<ChildResult> {
    return this.trackOperation(this.captureRun(childId, notifyParent, action, create, cancellation));
  }

  private async captureRun(childId: AgentId, notifyParent: boolean, action: (run: AgentRun) => Promise<RunOutcome>, create?: () => Promise<AgentRun>, cancellation?: Cancellation): Promise<ChildResult> {
    if (this.active.has(childId)) return { childId, error: "Child already has an active run." };
    this.active.add(childId);
    let run: AgentRun | undefined;
    try {
      run = await (create ? create() : this.services.sessions.createRun(childId, { notifyParent }));
      let outcome: RunOutcome;
      try {
        outcome = await action(run);
      } catch (error) {
        const child = await this.services.sessions.requireAgent(childId);
        outcome = { runId: run.id, agentId: childId, status: this.signal.aborted || cancellation?.signal?.aborted || child.status === "interrupted" ? "interrupted" : "failed", summary: message(error), error: message(error) };
      }
      await this.services.sessions.withInputLock(childId, async () => {
        const child = await this.services.sessions.requireAgent(childId);
        if (child.activeRunId === run!.id && child.status === "stopping") {
          // The stop owner must retain the fence until SDK/command cancellation is acknowledged.
          outcome = { ...outcome, status: "interrupted" };
          return;
        }
        if (cancellation?.signal?.aborted) outcome = { ...outcome, status: "interrupted" };
        if (child.activeRunId !== run!.id && child.status === "interrupted") {
          // Interrupt/recovery may already have settled this run in the durable supervisor.
          outcome = { ...outcome, status: "interrupted" };
          return;
        }
        await this.services.sessions.recordOutcome(outcome, { notifyParent });
      });
      return { childId, outcome };
    } catch (error) {
      this.reportError(error);
      // Keep internal IDs out of public error text; the run stays structured for trusted callers.
      return { childId, ...(run ? { runId: run.id } : {}), error: message(error) };
    } finally {
      this.active.delete(childId);
    }
  }

  private track(key: string, completion: Promise<readonly ChildResult[]>): void {
    this.background.set(key, completion);
    void completion.finally(() => { this.background.delete(key); }).catch(this.reportError);
  }

  /** For host shutdown/tests; Pi shutdown itself is owned by the host, not this extension. */
  async waitForBackground(): Promise<void> {
    while (this.background.size) await Promise.all(this.background.values());
  }

  followUp(parentId: AgentId, childId: AgentId, text: string, mode: SpawnMode = "blocking", resume = false, cancellation?: Cancellation, atDispatch?: () => Promise<void>): Promise<ChildResult> {
    return this.trackOperation(this.follow(parentId, childId, text, mode, resume, cancellation, false, "followUp", randomUUID(), undefined, atDispatch));
  }

  /** Model route: queue a message into the owned child's exact active run; never starts a run. */
  steer(parentId: AgentId, childId: AgentId, text: string, cancellation?: Cancellation, atDispatch?: () => Promise<void>, pinned?: PinnedChildRun): Promise<ChildResult> {
    return this.trackOperation(this.follow(parentId, childId, text, "blocking", false, cancellation, false, "steer", randomUUID(), pinned?.run, atDispatch, "active", pinned?.session));
  }

  /** Model route: continue a settled owned child's saved conversation; never queues into an active run. */
  resume(parentId: AgentId, childId: AgentId, text: string, mode: SpawnMode = "blocking", cancellation?: Cancellation, atDispatch?: () => Promise<void>, pinned?: PinnedChildRun): Promise<ChildResult> {
    return this.trackOperation(this.follow(parentId, childId, text, mode, true, cancellation, false, "followUp", randomUUID(), pinned?.run, atDispatch, "settled", pinned?.session));
  }

  /** Trusted user route only. The caller must be the owning root and keep this controller session-bound. */
  async sendToDescendant(childId: AgentId, input: InputMessage, expectedRun?: ChildDispatchFence, cancellation?: Cancellation): Promise<InputReceipt> {
    if (this.services.scope.agentId !== this.services.scope.rootAgentId) throw new ContractError("Only the root user can prompt descendants.");
    cancellation?.signal?.throwIfAborted();
    const child = await this.controlledChild(childId);
    const result = await this.trackOperation(this.follow(child.parentId!, childId, input.text, "async", true, cancellation, true, input.intent, input.id, expectedRun));
    if (result.error || !result.receipt) throw new ContractError(result.error ?? "Child input was not accepted.");
    return result.receipt;
  }

  private async follow(parentId: AgentId, childId: AgentId, text: string, mode: SpawnMode, resume: boolean, cancellation?: Cancellation, interactive = false, intent: InputIntent = "followUp", inputId: string = randomUUID(), expectedRun?: ChildDispatchFence, atDispatch?: () => Promise<void>, expect?: "active" | "settled", expectedSession?: { readonly id: string; readonly file: string }): Promise<ChildResult> {
    requireText(text);
    cancellation?.signal?.throwIfAborted();
    const getChild = async (): Promise<AgentRecord> => {
      const child = interactive ? await this.controlledChild(childId) : await this.ownedChild(parentId, childId);
      if (child.parentId !== parentId) throw new ContractError("Child parent binding changed.");
      return child;
    };
    await getChild();
    if (mode !== "blocking" && mode !== "async") throw new ContractError("Unknown spawn mode.");
    cancellation?.signal?.throwIfAborted();
    // An async caller can cancel dispatch, not a reserved run. Controller lifetime still owns the run.
    const work = { signal: AbortSignal.any([this.signal, ...(mode === "blocking" && cancellation?.signal ? [cancellation.signal] : [])]) };
    const dispatch = { signal: AbortSignal.any([work.signal, ...(cancellation?.signal ? [cancellation.signal] : [])]) };
    const authorizeDispatch = async () => {
      dispatch.signal.throwIfAborted();
      if (atDispatch) await atDispatch();
      dispatch.signal.throwIfAborted();
    };
    const { sessions, workspace, policy, runners } = this.services;
    const validate = async (child: AgentRecord): Promise<readonly PolicyRevisionFence[]> => {
      const [copy, effective, parent, inherited, creationCeiling] = await Promise.all([
        workspace.currentWorkingCopy(childId), policy.effective(childId), policy.effective(parentId),
        sessions.parentPermissionCeiling(childId), workspace.policyFor(childId),
      ]);
      if (copy.id !== child.workingCopyId || copy.agentId !== childId || effective.agentId !== childId || effective.revision !== child.policyRevision ||
          !inherited || inherited.agentId !== parentId || parent.agentId !== parentId ||
          !isPolicyAttenuated(effective, inherited) || !isPolicyAttenuated(effective, parent) || !isPolicyAttenuated(effective, creationCeiling)) {
        throw new ContractError("Saved child resources or current delegation ceiling do not match.");
      }
      const parentRecord = await sessions.requireAgent(parentId);
      if (parentRecord.policyRevision !== parent.revision) throw new ContractError("Current parent policy binding is stale.");
      const revisions = [{ agentId: effective.agentId, revision: effective.revision }, { agentId: parent.agentId, revision: parent.revision }];
      if (parentRecord.parentId) {
        const ancestor = await sessions.requireAgent(parentRecord.parentId);
        const ancestorPolicy = await policy.effective(ancestor.id);
        if (ancestorPolicy.agentId !== ancestor.id || ancestorPolicy.revision !== ancestor.policyRevision ||
            !isPolicyAttenuated(parent, ancestorPolicy) || !isPolicyAttenuated(effective, ancestorPolicy)) {
          throw new ContractError("Current root policy no longer permits this descendant's authority.");
        }
        revisions.push({ agentId: ancestorPolicy.agentId, revision: ancestorPolicy.revision });
      }
      return revisions;
    };
    let runner: AgentRunner;
    let launched!: (result: ChildResult) => void;
    const acceptance = new Promise<ChildResult>((resolve) => { launched = resolve; });
    const underChildLock = (enter?: () => void) => sessions.withInputLock(childId, async (): Promise<{ result: ChildResult } | { done: Promise<ChildResult> } | { prepareQueue: () => Promise<ChildResult> }> => {
      dispatch.signal.throwIfAborted();
      enter?.();
      const child = await getChild();
      dispatch.signal.throwIfAborted();
      const checkFence = async (agent: AgentRecord): Promise<void> => {
        if (agent.status === "starting" || agent.status === "stopping") throw new ContractError(`Child input is unavailable while ${agent.status}.`);
        if (expectedSession && (agent.session.id !== expectedSession.id || agent.session.file !== expectedSession.file)) throw new ContractError("The selected child session changed before dispatch.");
        if (expectedRun === undefined) return;
        if (expectedRun && typeof expectedRun === "object") {
          if ("idleAfterRunId" in expectedRun) {
            if (!agent.activeRunId && (agent.lastRunId ?? null) === expectedRun.idleAfterRunId) return;
          } else {
            const latest = await sessions.latestOutcome?.(childId);
            if (!agent.activeRunId && agent.status === "interrupted" && latest?.runId === expectedRun.interruptedRunId && latest.status === "interrupted") return;
          }
        } else if ((agent.activeRunId ?? null) === expectedRun) return;
        throw new ContractError("The selected child run changed before dispatch.");
      };
      await checkFence(child);
      const activeRun = ["running", "waiting-approval"].includes(child.status) && !!child.activeRunId;
      if (expect === "active" && !activeRun) throw new ContractError(`Agent is not running (${child.status}); use the agent tool with resume to continue it.`);
      if (expect === "settled" && activeRun) throw new ContractError("Agent is still running; use steer_subagent to message it.");
      if (activeRun && child.activeRunId) {
        await validate(child);
        const active = runners.for(childId);
        if (active.agentId !== childId || !active.queueForRun) throw new ContractError("The current runner cannot safely queue input for this active run. Retry after settlement.");
        await authorizeDispatch();
        // Recheck the exact run after the awaited proof consumption, immediately before enqueue.
        const queued = await getChild();
        await checkFence(queued);
        if (queued.activeRunId !== child.activeRunId || !["running", "waiting-approval"].includes(queued.status)) throw new ContractError("The selected child run changed before enqueue.");
        const runId = child.activeRunId;
        const input = { id: inputId, intent, text };
        const result = (receipt: InputReceipt): ChildResult => {
          if (receipt.id !== inputId || receipt.agentId !== childId || (receipt.disposition !== "queued" && receipt.disposition !== "handled")) throw new ContractError("Unexpected child queue receipt.");
          return { childId, runId, receipt };
        };
        if (interactive && active.queueForRunWithAdmission) {
          const withCurrentRevisions = policy.withCurrentRevisions?.bind(policy);
          if (!withCurrentRevisions) throw new ContractError("Policy broker cannot fence interactive child queue admission.");
          const prepare = active.queueForRunWithAdmission.bind(active);
          const admit: QueueInputAdmission = commit => sessions.withInputLock(childId, async () => {
            dispatch.signal.throwIfAborted();
            const current = await getChild();
            await checkFence(current);
            if (current.activeRunId !== runId || !["running", "waiting-approval"].includes(current.status)) throw new ContractError("The selected child run changed before enqueue.");
            if (current.session.id !== child.session.id || current.session.file !== child.session.file ||
                current.workspaceId !== child.workspaceId || current.workingCopyId !== child.workingCopyId ||
                current.model.id !== child.model.id || current.model.provider !== child.model.provider || current.policyRevision !== child.policyRevision) {
              throw new ContractError("The selected child's resources or authority changed during input preparation.");
            }
            const revisions = await validate(current);
            dispatch.signal.throwIfAborted();
            let accepted: ReturnType<typeof commit> | undefined;
            // Preserve input → policy lock ordering, and keep observers out of the guard.
            await withCurrentRevisions(revisions, () => {
              dispatch.signal.throwIfAborted();
              accepted = commit();
            });
            if (!accepted) throw new ContractError("Policy broker did not admit the child input.");
            accepted.publish();
            return accepted.receipt;
          });
          return { prepareQueue: async () => result(await prepare(runId, input, dispatch, admit)) };
        }
        return { result: result(await active.queueForRun(runId, input, dispatch)) };
      }
      if (child.status === "interrupted" && !resume) throw new ContractError("Interrupted children require explicit resume.");
      if (child.status !== "interrupted") await sessions.requireIdleChild(parentId, childId);
      await validate(child);
      const direct = parentId === this.services.scope.agentId;
      const reopen = direct ? runners.openExistingSession : runners.openControlledDescendant;
      if (!reopen) throw new ContractError("This host cannot reopen a nested descendant from the root.");
      runner = await reopen.call(runners, childId, dispatch);
      if (runner.agentId !== childId || runner.kind !== "rpc") throw new ContractError("Child runner identity mismatch.");
      const reopened = await getChild();
      if (reopened.session.id !== child.session.id || reopened.session.file !== child.session.file || reopened.workingCopyId !== child.workingCopyId) throw new ContractError("Saved child resources changed during reopen.");
      await validate(reopened);
      await checkFence(await getChild());
      if (this.active.has(childId)) throw new ContractError("Child is still settling its previous run.");
      await authorizeDispatch();
      // Recheck the settled fence after the awaited proof consumption, immediately before reservation.
      await checkFence(await getChild());
      const reserved = await sessions.createRun(childId, { notifyParent: mode === "async" });
      await sessions.setStatus(childId, "running");
      if (!interactive) launched({ childId, runId: reserved.id });
      let handled: InputReceipt | undefined;
      const done = this.capture(childId, mode === "async", async (run) => {
        // An interactive editor must keep its draft until the exact input is
        // persisted, not merely reserved or in SDK preflight.
        const off = interactive ? runner.events.subscribe("input", event => {
          if (event.agentId === childId && event.inputId === inputId && event.state === "delivered") {
            launched({ childId, runId: run.id, receipt: { id: inputId, agentId: childId, disposition: "started" } });
          }
        }) : undefined;
        const offSettled = interactive ? runner.events.subscribe("settled", event => {
          const receipt = event.handledInput;
          if (event.agentId === childId && event.runId === run.id && !event.aborted &&
              receipt?.disposition === "handled" && receipt.id === inputId && receipt.agentId === childId) handled = receipt;
        }) : undefined;
        try {
          work.signal.throwIfAborted();
          const current = await getChild();
          if (current.activeRunId !== run.id || current.status !== "running") throw new ContractError("Child reservation stopped before prompt.");
          work.signal.throwIfAborted();
          return await this.prompt(runner, run, parentId, text, undefined, work, interactive, inputId);
        } finally {
          off?.(); offSettled?.();
          if (work.signal.aborted) await Promise.all([
            this.services.approvals.cancelPendingFor(childId), this.services.commands.cancelFor(childId),
          ]);
        }
      }, async () => reserved, work).then(result =>
        handled && result.outcome?.status === "completed" ? { ...result, runId: reserved.id, receipt: handled } : result);
      return { done };
    });
    // Interactive hook preparation runs after unlock; model dispatch retains actor → direct child ordering.
    const completion = (interactive ? underChildLock() : this.modelDispatch(parentId, dispatch.signal, underChildLock)).then(value => {
      if ("prepareQueue" in value) return value.prepareQueue();
      return "result" in value ? value.result : value.done;
    }).catch((error: unknown) => ({ childId, error: message(error) }));
    if (mode === "blocking") return completion;
    this.track(`followup:${inputId}`, completion.then((result) => [result]));
    return Promise.race([acceptance, completion]);
  }

  /** Stop only work owned by this controller; native Pi and its root queue remain Pi-owned. */
  dispose(): Promise<void> {
    this.closing ??= (async () => {
      this.lifetime.abort();
      // Runner cancellation travels through each run's signal, including async startup.
      while (this.operations.size) await Promise.allSettled([...this.operations]);
      await this.waitForBackground();
    })();
    return this.closing;
  }

  async interrupt(childId: AgentId): Promise<void> {
    this.signal.throwIfAborted();
    await this.controlledChild(childId);
    await stopChild(this.services, childId, () => this.controlledChild(childId));
  }

  async resolveApproval(approval: PendingApproval, decision: "approve" | "deny"): Promise<void> {
    await this.controlledChild(approval.binding.agentId);
    await this.services.approvals.resolve(this.services.scope.agentId, approval.id, approval.binding, decision);
  }

  async mergeChild(parentId: AgentId, childId: AgentId, revision: Revision, selection: ChangeSelection): Promise<string> {
    await this.ownedChild(parentId, childId);
    const { sessions, workspace, journal } = this.services;
    return sessions.withInputLock(childId, async () => {
      await sessions.requireIdleChild(parentId, childId);
      const initial = await workspace.preparePublish(childId, revision, selection, "child-merge");
      return workspace.withPublishLock(initial.targetId, async () => {
        const plan = await workspace.preparePublish(childId, revision, selection, "child-merge");
        if (plan.kind !== "child-merge" || plan.agentId !== childId || plan.targetId !== initial.targetId || plan.proposalRevision !== revision) {
          throw new ContractError("Invalid child-merge publication plan.");
        }
        const transaction = await journal.recordPending(plan);
        await workspace.applyOrRecover(transaction);
        await journal.commitAndUpdateReviewBaseline(childId, transaction.id, { rebaseStagedDraft: false });
        return transaction.id;
      });
    });
  }
}
