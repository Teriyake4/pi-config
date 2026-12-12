import { fingerprintJson } from "../../core/policy/bindings.ts";
import type { HarnessRuntime } from "../../core/runtime/index.ts";
import type { AgentRecord } from "../../core/sessions/index.ts";
import type { AgentId, JournalId } from "../../core/types.ts";
import { ReviewError } from "../../core/review/contract.ts";
import type { EditReviewPorts } from "../../core/review/contract.ts";
import type {
  ChangeSelection, LiveHunkSnapshot, Proposal, PublishPlan, PublishTransaction, WorkingCopy,
} from "../../core/workspace/index.ts";

export { ReviewError };
export type { EditReviewPorts };

export type ReviewMode = "review" | "skip";
export interface ReviewMutationOutcome {
  readonly kind: "committed" | "recovery-required";
  readonly journalIds: readonly JournalId[];
}
export type ReviewMutationReporter = (outcome: ReviewMutationOutcome) => void;

function reportJournal(report: ReviewMutationReporter | undefined, kind: ReviewMutationOutcome["kind"], id: JournalId): void {
  try { void Promise.resolve(report?.({ kind, journalIds: [id] })).catch(() => {}); }
  catch { /* Reporting cannot change the result of a journal mutation. */ }
}
export interface ReviewSnapshot {
  readonly proposal: Proposal;
  readonly selection: ChangeSelection;
  readonly stale: boolean;
}
export interface RecoveryState {
  readonly transactions: readonly PublishTransaction[];
  readonly uncertainty: string | undefined;
}
export interface TaskBoundary {
  readonly aborted: boolean;
  readonly isSafe: () => boolean;
  readonly waitForSettlement?: () => Promise<void>;
}

function canceled(message: string, cause: unknown): Error {
  const error = new Error(message, { cause });
  error.name = "AbortError";
  return error;
}

export interface ReviewScope extends ReviewSnapshot {
  /** Only changes whose origin is proposal.agentId are live; descendants remain staged. */
  readonly liveRoot?: true;
  readonly path?: string;
  readonly origins: Readonly<Record<string, AgentId>>;
  readonly unavailable: readonly AgentId[];
  /** Display names of `unavailable`, same order ("unnamed agent" when absent); never IDs. */
  readonly unavailableNames?: readonly string[];
  readonly identity: string;
  readonly generation: number;
  readonly proposals: readonly Proposal[];
  readonly epochs: Readonly<Record<AgentId, number>>;
}

const pathsOf = (change: Proposal["changes"][number]) => [...new Set(change.before.map(({ file }) => JSON.stringify(file)))];
const whole = (proposal: Proposal): ChangeSelection => proposal.changes.map(({ id }) => ({ changeId: id, scope: { kind: "whole" } }));

interface View {
  proposal: Proposal;
  selection: ChangeSelection;
  stale: boolean;
}
interface Task {
  id: number;
  modeVersion: number;
  armed: boolean;
  baseline?: Promise<{ proposal: Proposal; policy: string; runId: string | undefined } | undefined>;
  outcome?: "completed" | "aborted" | "error";
}

/** Feature state only. Core owns diffing, selection application, conflicts and all IO. */
export class EditReviewController {
  private readonly runtime: HarnessRuntime;
  private readonly ports: EditReviewPorts;
  private readonly views = new Map<AgentId, View>();
  private readonly liveHunks = new WeakMap<ReviewScope, Map<string, LiveHunkSnapshot>>();
  private readonly epochs = new Map<AgentId, number>();
  private readonly history = new Map<AgentId, JournalId[]>();
  private readonly uncertainty = new Map<AgentId, string>();
  private readonly busy = new Set<AgentId>();
  private readonly listeners = new Set<() => void>();
  private readonly unsubscribe: (() => void)[];
  private currentMode: ReviewMode = "review";
  private modeVersion = 0;
  private generation = 0;
  private task: Task | undefined;
  private disposed = false;

  constructor(runtime: HarnessRuntime, ports: EditReviewPorts = {}) {
    this.runtime = runtime;
    this.ports = ports;
    this.unsubscribe = [
      runtime.events.subscribe("workspace.changed", (event) => this.invalidate(event.agentId)),
      runtime.events.subscribe("policy.changed", (event) => this.invalidate(event.agentId)),
    ];
  }

  get agentId(): AgentId { return this.runtime.scope.agentId; }
  get mode(): ReviewMode { return this.currentMode; }
  get canRecover(): boolean { return this.ports.recover !== undefined; }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  private changed(): void {
    // UI observers must never turn a committed publication into a failed transaction.
    for (const listener of this.listeners) { try { listener(); } catch { /* Detached UI. */ } }
  }
  private requireOpen(): void { if (this.disposed || this.ports.signal?.aborted) throw new ReviewError("Edit review is closed."); }
  private invalidate(agentId: AgentId): void {
    this.epochs.set(agentId, (this.epochs.get(agentId) ?? 0) + 1);
    const view = this.views.get(agentId);
    if (view) view.stale = true;
    this.changed();
  }

  setMode(mode: ReviewMode): void {
    this.requireOpen();
    if (mode === "skip" && this.runtime.scope.parentId) {
      throw new ReviewError("Child drafts require parent review; Skip mode cannot merge itself into its parent.");
    }
    this.currentMode = mode;
    this.modeVersion++;
    this.changed();
  }

  /** Enabling skip mode never publishes an already-running or previous task. */
  async taskStarted(): Promise<void> {
    this.requireOpen();
    // Pi may start another low-level loop for retries/queued continuations before settlement.
    if (this.task) { delete this.task.outcome; return; }
    const task: Task = { id: ++this.generation, modeVersion: this.modeVersion, armed: this.mode === "skip" };
    this.task = task;
    if (!task.armed) return;
    task.baseline = (async () => {
      await this.context(this.agentId);
      await this.requireScopeRecovered();
      return { proposal: await this.runtime.workspace.proposal(this.agentId),
        policy: fingerprintJson(await this.runtime.policy.effective(this.agentId)), runId: await this.focusedRunId() };
    })().catch(() => undefined);
    await task.baseline;
  }
  taskBeforeSettle(outcome: "completed" | "aborted" | "error"): void {
    if (this.task) this.task.outcome = outcome;
  }
  async taskSettled(boundary: TaskBoundary): Promise<JournalId | undefined> {
    const task = this.task;
    this.task = undefined;
    const safe = (): boolean => !this.disposed && this.generation === task?.id &&
      task.modeVersion === this.modeVersion && this.mode === "skip" && boundary.isSafe();
    if (!task?.armed || boundary.aborted || task.outcome !== "completed" || !safe()) return;
    await boundary.waitForSettlement?.();
    const start = await task.baseline;
    if (!safe()) return;
    if (!start) throw new ReviewError("Skip mode left the draft pending: could not verify the run-start snapshot. Inspect /review recovery or review the draft explicitly.");
    const baseline = start.proposal;
    const { proposal } = await this.refresh();
    if (start.policy !== fingerprintJson(await this.runtime.policy.effective(this.agentId)) || baseline.copyId !== proposal.copyId || baseline.baselineRevision !== proposal.baselineRevision) {
      throw new ReviewError("Skip mode left the draft pending: the working copy or review baseline changed during the task.");
    }
    const old = new Set(baseline.changes.map(({ id }) => id));
    const oldPaths = new Set(baseline.changes.flatMap(pathsOf));
    const newChanges = proposal.changes.filter(({ id }) => !old.has(id));
    if (baseline.changes.some(({ id }) => !proposal.changes.some((change) => change.id === id)) ||
        newChanges.some((change) => pathsOf(change).some((path) => oldPaths.has(path)))) {
      throw new ReviewError("Skip mode left the draft pending: this task overlapped older pending edits. Review them explicitly.");
    }
    if (!newChanges.length || !safe()) return;
    this.select(whole({ ...proposal, changes: newChanges }));
    return this.publishSelection(this.agentId, "yolo", safe, start);
  }

  resetSession(preserveMode = false): void {
    this.generation++;
    this.task = undefined;
    this.views.clear();
    this.history.clear();
    if (!preserveMode) this.currentMode = "review";
    this.modeVersion++;
    // Uncertain durable writes survive a Pi session switch until explicitly checked.
    this.changed();
  }
  dispose(): void {
    if (this.disposed) return;
    this.resetSession();
    this.disposed = true;
    for (const unsubscribe of this.unsubscribe) unsubscribe();
    this.listeners.clear();
  }

  private async context(agentId: AgentId): Promise<{ copy: WorkingCopy; child: boolean }> {
    this.requireOpen();
    let copy = await this.runtime.workspace.currentWorkingCopy(this.agentId);
    if (copy.agentId !== this.agentId || copy.id !== this.runtime.scope.workingCopyId) {
      throw new ReviewError("Working-copy identity changed; reopen review in the current session.");
    }
    if (agentId === this.agentId) return { copy, child: false };
    const agents = await this.runtime.sessions.listAgents(this.runtime.scope.rootAgentId);
    const chain = this.chain(agents, agentId);
    if (!chain.length) throw new ReviewError("Proposal origin is not an owned descendant.");
    for (const origin of chain) copy = (await this.childBinding(copy, origin)).copy;
    return { copy, child: true };
  }

  private async childBinding(parent: WorkingCopy, origin: AgentRecord): Promise<{ agent: AgentRecord; copy: WorkingCopy }> {
    const agent = await this.runtime.sessions.requireIdleChild(origin.parentId!, origin.id);
    const copy = await this.runtime.workspace.currentWorkingCopy(agent.id);
    if (agent.id !== origin.id || agent.parentId !== parent.agentId || agent.workingCopyId !== origin.workingCopyId ||
        copy.id !== agent.workingCopyId || copy.agentId !== agent.id || copy.workspaceId !== parent.workspaceId || agent.workspaceId !== parent.workspaceId ||
        copy.roots.some((root) => !parent.roots.some((mapping) => root.id === mapping.id && root.publishDirectory === mapping.stagedDirectory))) {
      throw new ReviewError(`Proposal origin ${origin.id} has a stale copy or invalid staging boundary.`);
    }
    return { agent, copy };
  }

  private chain(agents: readonly AgentRecord[], agentId: AgentId): AgentRecord[] {
    const chain: AgentRecord[] = [];
    const seen = new Set([this.agentId]);
    for (let id = agentId; id !== this.agentId;) {
      const matches = agents.filter((entry) => entry.id === id);
      if (seen.has(id) || matches.length !== 1) throw new ReviewError("Missing or ambiguous proposal ownership.");
      seen.add(id);
      const agent = matches[0]!;
      if (!agent.parentId) return [];
      chain.push(agent);
      id = agent.parentId;
    }
    return chain.reverse();
  }

  private async reserve<T>(ids: readonly AgentId[], action: () => Promise<T>, signal = this.ports.signal): Promise<T> {
    return this.runtime.sessions.withReviewReservation(ids, async () => {
      signal?.throwIfAborted();
      this.requireOpen();
      return action();
    }, signal);
  }

  private async focusedRunId(): Promise<string | undefined> {
    const owner = (await this.runtime.sessions.listAgents(this.runtime.scope.rootAgentId)).find(({ id }) => id === this.agentId);
    if (!owner || owner.workingCopyId !== this.runtime.scope.workingCopyId) throw new ReviewError("Focused review has a stale session binding.");
    return owner.lastRunId ?? owner.activeRunId;
  }

  private async scopeIds(): Promise<AgentId[]> {
    const agents = await this.runtime.sessions.listAgents(this.runtime.scope.rootAgentId);
    return [this.agentId, ...agents.filter(({ id }) => id !== this.agentId && this.chain(agents, id).length).map(({ id }) => id)];
  }

  private async reserveScope<T>(action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const ids = (await this.scopeIds()).sort();
    return this.reserve(ids, async () => {
      if (JSON.stringify((await this.scopeIds()).sort()) !== JSON.stringify(ids)) throw new ReviewError("Review ownership changed; reopen review.");
      return action();
    }, signal);
  }

  private async reserveOrigin<T>(id: AgentId, action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (id === this.agentId) return this.reserve([id], action, signal);
    const agents = await this.runtime.sessions.listAgents(this.runtime.scope.rootAgentId);
    const chain = this.chain(agents, id);
    if (!chain.length) throw new ReviewError("Proposal origin is not an owned descendant.");
    return this.reserve([this.agentId, ...chain.map((agent) => agent.id)], action, signal);
  }

  async scope(path?: string): Promise<ReviewScope> {
    const generation = this.generation;
    const own = await this.context(this.agentId);
    const agents = await this.runtime.sessions.listAgents(this.runtime.scope.rootAgentId);
    const unavailable: AgentId[] = [];
    const proposals: Proposal[] = [];
    const owner = agents.find(({ id }) => id === this.agentId);
    if (!owner || owner.workingCopyId !== own.copy.id || owner.workspaceId !== own.copy.workspaceId || owner.parentId !== this.runtime.scope.parentId) {
      throw new ReviewError("Focused review has a stale copy or ownership binding.");
    }
    const stamps: unknown[] = [owner];
    const epochs = new Map<AgentId, number>();
    const descendants = agents.filter(({ id }) => id !== this.agentId).map(({ id }) => ({ id, chain: this.chain(agents, id) }))
      .filter(({ chain }) => chain.length).sort((a, b) => a.chain.length - b.chain.length || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const { id, chain } of [{ id: this.agentId, chain: [] }, ...descendants]) {
      if (chain.some((origin) => origin.activeRunId || !["idle", "interrupted", "completed", "failed"].includes(origin.status))) {
        unavailable.push(id);
        continue;
      }
      const epoch = this.epochs.get(id) ?? 0;
      let copy = own.copy;
      for (const origin of chain) {
        const binding = await this.childBinding(copy, origin);
        stamps.push(binding.agent);
        copy = binding.copy;
      }
      const proposal = await this.runtime.workspace.proposal(id);
      const policy = await this.runtime.policy.effective(id);
      if (proposal.agentId !== id || proposal.copyId !== copy.id || proposal.baselineRevision !== copy.baselineRevision || epoch !== (this.epochs.get(id) ?? 0)) {
        throw new ReviewError("Proposal changed while opening review; retry.");
      }
      stamps.push([id, copy, proposal.revision, fingerprintJson(policy), epoch]);
      epochs.set(id, epoch);
      proposals.push(proposal);
    }
    if (generation !== this.generation || [...epochs].some(([id, epoch]) => (this.epochs.get(id) ?? 0) !== epoch)) {
      throw new ReviewError("Proposal or session changed while opening review; retry.");
    }
    this.requireOpen();
    const origins: Record<string, AgentId> = {};
    const files = new Set<string>();
    const changes = proposals.flatMap((proposal) => proposal.changes.flatMap((change) => {
      const matches = change.before.filter(({ file }) => path === undefined || file.path === path || `./${file.path}` === path);
      if (!matches.length) return [];
      if (path !== undefined) for (const { file } of matches) files.add(JSON.stringify(file));
      const id = JSON.stringify([proposal.agentId, change.id]);
      origins[id] = proposal.agentId;
      return [{ ...change, id }];
    }));
    if (files.size > 1) throw new ReviewError("Path matches more than one workspace root; review from the full panel.");
    return structuredClone({ ...(path === undefined ? {} : { path }), ...(own.copy.reviewMode === "live" ? { liveRoot: true as const } : {}), origins, unavailable,
      unavailableNames: unavailable.map((id) => agents.find((agent) => agent.id === id)?.name || "unnamed agent"), generation, proposals,
      identity: JSON.stringify([path, stamps, unavailable]), epochs: Object.fromEntries(epochs), proposal: { ...proposals[0]!, changes }, selection: [], stale: false });
  }

  isScopeCurrent(scope: ReviewScope): boolean {
    return !this.disposed && this.generation === scope.generation && Object.entries(scope.epochs).every(([id, epoch]) => (this.epochs.get(id) ?? 0) === epoch);
  }

  private assertLiveAction(safe: () => boolean, generation: number, signal?: AbortSignal): void {
    this.requireOpen();
    signal?.throwIfAborted();
    if (!safe() || this.generation !== generation) throw new ReviewError("Task or session changed; reopen live review.");
  }

  private assertLiveScope(scope: ReviewScope, safe: () => boolean, signal?: AbortSignal): void {
    this.assertLiveAction(safe, scope.generation, signal);
    if (!this.isScopeCurrent(scope)) throw new ReviewError("Live review scope changed; reopen review.");
  }

  private async checkLiveScope(scope: ReviewScope, safe: () => boolean, signal?: AbortSignal): Promise<void> {
    this.assertLiveAction(safe, scope.generation, signal);
    if (!scope.liveRoot || this.runtime.scope.parentId || scope.unavailable.length || !this.isScopeCurrent(scope)) {
      throw new ReviewError("Live review requires a current, settled root scope.");
    }
    const fresh = await this.scope(scope.path);
    this.assertLiveAction(safe, scope.generation, signal);
    if (!fresh.liveRoot || fresh.unavailable.length || fresh.identity !== scope.identity || !this.isScopeCurrent(scope) ||
        JSON.stringify(fresh.proposal) !== JSON.stringify(scope.proposal) || JSON.stringify(fresh.origins) !== JSON.stringify(scope.origins)) {
      throw new ReviewError("Live review scope changed; reopen review.");
    }
  }

  private liveChangeId(scope: ReviewScope, changeId: string): string {
    if (scope.origins[changeId] !== this.agentId || !scope.proposal.changes.some(change => change.id === changeId)) {
      throw new ReviewError("Select an owned live change from the displayed scope.");
    }
    const [agentId, rawId] = JSON.parse(changeId) as [AgentId, string];
    if (agentId !== this.agentId) throw new ReviewError("Live change ownership does not match the scope.");
    return rawId;
  }

  async readLiveHunk(scope: ReviewScope, changeId: string, hunkId: string, safe: () => boolean, signal = this.ports.signal): Promise<string> {
    const read = this.runtime.workspace.readLiveHunk;
    if (!read) throw new ReviewError("This workspace does not support live snippet editing.");
    return this.reserveScope(async () => {
      await this.checkLiveScope(scope, safe, signal);
      await this.requireScopeRecovered();
      const snapshot = await read(this.agentId, scope.proposal.revision, this.liveChangeId(scope, changeId), hunkId);
      await this.checkLiveScope(scope, safe, signal);
      const snapshots = this.liveHunks.get(scope) ?? new Map<string, LiveHunkSnapshot>();
      snapshots.set(JSON.stringify([changeId, hunkId]), snapshot);
      this.liveHunks.set(scope, snapshots);
      return snapshot.content;
    }, signal);
  }

  async saveLiveHunk(scope: ReviewScope, changeId: string, hunkId: string, content: string, safe: () => boolean, signal = this.ports.signal, report?: ReviewMutationReporter): Promise<JournalId | undefined> {
    const prepare = this.runtime.workspace.prepareLiveHunkEdit;
    const snapshot = this.liveHunks.get(scope)?.get(JSON.stringify([changeId, hunkId]));
    if (!prepare || !snapshot) throw new ReviewError("Open the current live snippet before saving it.");
    const assertSafe = () => this.assertLiveScope(scope, safe, signal);
    return this.reserveScope(async () => {
      await this.requireScopeRecovered();
      const plan = async () => {
        await this.checkLiveScope(scope, safe, signal);
        return prepare(this.agentId, scope.proposal.revision, this.liveChangeId(scope, changeId), hunkId, snapshot, content);
      };
      const initial = await plan();
      if (!initial) { assertSafe(); return undefined; }
      return this.publish(this.agentId, async () => {
        const current = await plan();
        if (!current || JSON.stringify(current) !== JSON.stringify(initial)) throw new ReviewError("Live snippet changed before publication.");
        return current;
      }, false, scope.generation, assertSafe, signal, report);
    }, signal);
  }

  async applyLiveDecision(scope: ReviewScope, keep: ChangeSelection, reject: ChangeSelection, safe: () => boolean, signal = this.ports.signal, report?: ReviewMutationReporter): Promise<readonly JournalId[]> {
    const prepare = this.runtime.workspace.prepareLiveDecision;
    if (!prepare) throw new ReviewError("This workspace does not support live decisions.");
    const selection = (items: ChangeSelection): ChangeSelection => items.map(item => ({ ...item, changeId: this.liveChangeId(scope, item.changeId) }));
    const assertSafe = () => this.assertLiveScope(scope, safe, signal);
    return this.reserveScope(async () => {
      await this.requireScopeRecovered();
      let routed: string | undefined;
      const id = await this.publish(this.agentId, async () => {
        await this.checkLiveScope(scope, safe, signal);
        const plan = await prepare(this.agentId, scope.proposal.revision, selection(keep), selection(reject));
        const fingerprint = fingerprintJson(plan);
        if (routed !== undefined && routed !== fingerprint) throw new ReviewError("Live destination changed before publication; retry the decision.");
        routed = fingerprint;
        return plan;
      }, false, scope.generation, assertSafe, signal, report);
      return [id];
    }, signal);
  }

  async undoLiveDecision(safe: () => boolean, signal = this.ports.signal, report?: ReviewMutationReporter): Promise<JournalId | undefined> {
    const latest = this.runtime.journal.latestLiveDecision;
    const prepare = this.runtime.workspace.prepareLiveDecisionUndo;
    if (!latest || !prepare) throw new ReviewError("This workspace does not support undoing live decisions.");
    const generation = this.generation;
    const assertSafe = () => this.assertLiveAction(safe, generation, signal);
    return this.reserveScope(async () => {
      assertSafe();
      await this.requireScopeRecovered();
      const scope = await this.scope();
      await this.checkLiveScope(scope, safe, signal);
      const entry = await latest(this.agentId);
      if (!entry) { assertSafe(); return undefined; }
      let routed: string | undefined;
      return this.publish(this.agentId, async () => {
        await this.checkLiveScope(scope, safe, signal);
        if ((await latest(this.agentId))?.id !== entry.id) throw new ReviewError("The latest live decision changed; retry undo.");
        const plan = await prepare(this.agentId, entry.id);
        const fingerprint = fingerprintJson(plan);
        if (routed !== undefined && routed !== fingerprint) throw new ReviewError("Live destination changed before publication; retry undo.");
        routed = fingerprint;
        return plan;
      }, false, generation, () => this.assertLiveScope(scope, safe, signal), signal, report);
    }, signal);
  }

  async applyScope(scope: ReviewScope, selection: ChangeSelection, action: "accept" | "reject", safe: () => boolean, signal = this.ports.signal, report?: ReviewMutationReporter): Promise<readonly JournalId[]> {
    if (scope.liveRoot && selection.length && selection.every(item => scope.origins[item.changeId] === this.agentId)) {
      return this.applyLiveDecision(scope, action === "accept" ? selection : [], action === "reject" ? selection : [], safe, signal, report);
    }
    if (!selection.length || new Set(selection.map(({ changeId }) => changeId)).size !== selection.length) throw new ReviewError("Select pending changes first.");
    const groups = new Map<AgentId, ChangeSelection[number][]>();
    const touched = new Set<string>();
    for (const selected of selection) {
      const origin = scope.origins[selected.changeId];
      const change = scope.proposal.changes.find(({ id }) => id === selected.changeId);
      if (!origin || !change) throw new ReviewError("Selection is not part of the confirmed scope.");
      for (const path of pathsOf(change)) {
        if (touched.has(path)) throw new ReviewError("Selected proposals overlap across origins; review and resolve them separately.");
        touched.add(path);
      }
      const group = groups.get(origin) ?? [];
      const [, changeId] = JSON.parse(selected.changeId) as [AgentId, string];
      group.push({ ...selected, changeId });
      groups.set(origin, group);
    }
    if (action === "accept" && groups.has(this.agentId) && this.runtime.scope.parentId) throw new ReviewError("Your parent must accept proposals from this draft.");
    if (scope.unavailable.length) throw new ReviewError("Wait for active descendants to settle before changing this scope.");
    const journals: JournalId[] = [];
    try {
      return await this.reserve(scope.proposals.map(({ agentId }) => agentId), () => this.runtime.workspace.withPublishLock("review-scope", async () => {
        const assertSafe = (): void => {
          signal?.throwIfAborted();
          this.requireOpen();
          if (!safe() || this.generation !== scope.generation) throw new ReviewError("Task/session changed; confirm again.");
        };
        assertSafe();
        if ((await this.scope(scope.path)).identity !== scope.identity) throw new ReviewError("Pending snapshot changed; reopen review and confirm again.");
        const prepare = async (id: AgentId, items: ChangeSelection): Promise<PublishPlan> => {
          const snapshot = scope.proposals.find((entry) => entry.agentId === id)!;
          const fresh = await this.runtime.workspace.proposal(id);
          if (fresh.copyId !== snapshot.copyId || fresh.revision !== snapshot.revision || fresh.baselineRevision !== snapshot.baselineRevision) {
            throw new ReviewError("Pending snapshot changed; reopen review and confirm again.");
          }
          if (scope.liveRoot && id === this.agentId) {
            const prepareLive = this.runtime.workspace.prepareLiveDecision;
            if (!prepareLive) throw new ReviewError("This workspace does not support live decisions.");
            return prepareLive(id, snapshot.revision, action === "accept" ? items : [], action === "reject" ? items : []);
          }
          if (action === "reject") {
            if (!this.runtime.workspace.prepareReject) throw new ReviewError("Staged rejection is not supported by this workspace.");
            return this.runtime.workspace.prepareReject(id, snapshot.revision, items);
          }
          const plan = await this.runtime.workspace.preparePublish(id, snapshot.revision, items, id === this.agentId ? "accept" : "child-merge");
          this.preserveModes(plan);
          return plan;
        };
        for (const proposal of scope.proposals) await this.requireRecovered(proposal.agentId);
        const operations = scope.proposals.flatMap(({ agentId }) => {
          const items = groups.get(agentId);
          return items ? [{ id: agentId, items }] : [];
        });
        const plans = new Map<AgentId, string>();
        for (const { id, items } of operations) plans.set(id, JSON.stringify(await prepare(id, items)));
        // Apply parents before children. A child merge can create a new parent proposal;
        // that new proposal was not part of this confirmation and must not be published here.
        for (const { id, items } of operations) {
          journals.push(await this.publish(id, async () => {
            assertSafe();
            const plan = await prepare(id, items);
            if (JSON.stringify(plan) !== plans.get(id)) throw new ReviewError("Publication destination changed; confirm again.");
            return plan;
          }, false, scope.generation, assertSafe, signal, report));
        }
        return journals;
      }, signal), signal);
    } catch (error) {
      if (journals.length) throw new ReviewError(`Only part of the scope was applied. Completed journals: ${journals.join(", ")}. ${error instanceof Error ? error.message : error}`);
      throw error;
    }
  }

  private preserveModes(plan: PublishPlan): void {
    if (plan.writes.some(({ version }, i) => {
      const before = plan.expected[i]?.version;
      return before && before.kind !== "absent" && version.kind !== "absent" && before.mode !== version.mode;
    })) throw new ReviewError("Review cannot change the mode of existing files. Select content hunks instead.");
  }

  async latestUndo(): Promise<{ entry: PublishTransaction; plan: PublishPlan; generation: number; scopeIdentity: string } | undefined> {
    await this.requireScopeRecovered();
    if (!this.runtime.journal.latestAppliedPublication) throw new ReviewError("This workspace does not support authoritative latest undo.");
    const generation = this.generation;
    const entry = await this.runtime.journal.latestAppliedPublication(this.agentId);
    if (!entry) return undefined;
    if (this.runtime.scope.parentId) throw new ReviewError("Undo from the parent that reviewed the child proposal.");
    let plan: PublishPlan;
    try { plan = await this.runtime.workspace.prepareUndo(this.agentId, entry.id); }
    catch (error) {
      throw new ReviewError(`Cannot undo ${entry.id}: ${error instanceof Error ? error.message : error}. Inspect the affected files and /review recovery; nothing was overwritten.`);
    }
    const touched = new Set(plan.writes.map(({ file }) => JSON.stringify(file)));
    const pending = await this.scope();
    if (pending.unavailable.length) throw new ReviewError("Wait for active descendants to settle before undo.");
    if (!pending.liveRoot && pending.proposal.changes.some((change) => pathsOf(change).some((path) => touched.has(path)))) {
      throw new ReviewError("Undo overlaps unapplied proposals. Review those proposals before undoing.");
    }
    if (!pending.liveRoot && plan.expected.some((image, i) => JSON.stringify(image.version) === JSON.stringify(plan.writes[i]?.version))) {
      throw new ReviewError("Undo target is stale or already restored. Inspect the workspace and /review recovery; no files were changed.");
    }
    return { entry, plan, generation, scopeIdentity: pending.identity };
  }

  async undoConfirmed(snapshot: NonNullable<Awaited<ReturnType<EditReviewController["latestUndo"]>>>, safe: () => boolean, signal = this.ports.signal, report?: ReviewMutationReporter): Promise<JournalId> {
    const assertSafe = (): void => {
      signal?.throwIfAborted();
      if (!safe() || this.generation !== snapshot.generation) throw new ReviewError("Task/session changed; confirm undo again.");
    };
    return this.reserveScope(() => this.publish(this.agentId, async () => {
      assertSafe();
      const latest = await this.latestUndo();
      if (latest?.entry.id !== snapshot.entry.id || latest.scopeIdentity !== snapshot.scopeIdentity || JSON.stringify(latest.plan) !== JSON.stringify(snapshot.plan)) {
        throw new ReviewError("Latest publication or its targets changed; confirm undo again. Inspect /review recovery if a transaction is incomplete.");
      }
      if (latest.plan.kind !== "live-review") this.preserveModes(latest.plan);
      return latest.plan;
    }, snapshot.plan.kind === "undo", snapshot.generation, assertSafe, signal, report), signal);
  }

  async refresh(agentId: AgentId = this.agentId): Promise<ReviewSnapshot> {
    const generation = this.generation;
    const epoch = this.epochs.get(agentId) ?? 0;
    const { copy } = await this.context(agentId);
    const proposal = await this.runtime.workspace.proposal(agentId);
    this.requireOpen();
    if (generation !== this.generation) throw new ReviewError("Task/session changed during refresh; refresh again.");
    if (proposal.agentId !== agentId || proposal.copyId !== copy.id) throw new ReviewError("Proposal identity mismatch.");
    this.views.set(agentId, {
      proposal: structuredClone(proposal), selection: [], stale: epoch !== (this.epochs.get(agentId) ?? 0),
    });
    this.changed();
    return this.snapshot(agentId);
  }
  snapshot(agentId: AgentId = this.agentId): ReviewSnapshot {
    return structuredClone(this.view(agentId));
  }
  private view(agentId: AgentId): View {
    this.requireOpen();
    const view = this.views.get(agentId);
    if (!view) throw new ReviewError("Open /review and refresh the proposal first.");
    return view;
  }
  select(selection: ChangeSelection, agentId: AgentId = this.agentId): void {
    const view = this.view(agentId);
    const seen = new Set<string>();
    for (const selected of selection) {
      const change = view.proposal.changes.find((item) => item.id === selected.changeId);
      if (!change || seen.has(selected.changeId)) throw new ReviewError("Unknown or duplicate change selection.");
      seen.add(selected.changeId);
      if (selected.scope.kind === "hunks") {
        const ids = selected.scope.hunkIds;
        if (change.binary || change.kind === "rename" || !ids.length || new Set(ids).size !== ids.length ||
            ids.some((id) => !change.hunks.some((hunk) => hunk.id === id))) {
          throw new ReviewError("Invalid hunk selection; binary files and renames require a whole change.");
        }
      }
    }
    view.selection = structuredClone(selection);
    this.changed();
  }
  selectAll(agentId: AgentId = this.agentId): void {
    this.select(this.view(agentId).proposal.changes.map((change) => ({ changeId: change.id, scope: { kind: "whole" } })), agentId);
  }
  knownJournalIds(agentId: AgentId = this.agentId): readonly JournalId[] {
    return [...(this.history.get(agentId) ?? [])].reverse();
  }

  async recovery(agentId: AgentId = this.agentId, explicitRecheck = false): Promise<RecoveryState> {
    await this.context(agentId);
    const transactions = await this.runtime.journal.listIncomplete(agentId);
    if (explicitRecheck && transactions.length === 0) this.uncertainty.delete(agentId);
    return { transactions: structuredClone(transactions), uncertainty: this.uncertainty.get(agentId) };
  }
  async scopedRecovery(recheck = false): Promise<RecoveryState[]> {
    return Promise.all((await this.scopeIds()).map(async (id) => {
      const transactions = await this.runtime.journal.listIncomplete(id);
      if (recheck && !transactions.length) this.uncertainty.delete(id);
      return { transactions, uncertainty: this.uncertainty.get(id) };
    }));
  }

  /** Called only after a user selects and confirms a specific incomplete journal entry. */
  async recoverTransaction(journalId: JournalId, agentId: AgentId = this.agentId, expected?: PublishTransaction, safe = () => true, signal = this.ports.signal): Promise<Pick<PublishTransaction, "id" | "recoveryReason"> & { status: "applied" | "rolled-back" }> {
    this.requireOpen();
    const recover = this.ports.recover;
    if (!recover) throw new ReviewError("Recovery is not wired: no writes were retried.");
    if (this.busy.has(agentId)) throw new ReviewError("A publication for this agent is already in progress.");
    this.busy.add(agentId);
    const generation = this.generation;
    let recovering = false;
    try {
      return await this.reserveOrigin(agentId, () => this.runtime.workspace.withPublishLock("review-recovery", async () => {
        await this.context(agentId);
        const incomplete = await this.runtime.journal.listIncomplete(agentId);
        const entry = incomplete.find((candidate) => candidate.id === journalId && candidate.plan.agentId === agentId);
        if (!entry || (expected && JSON.stringify(expected) !== JSON.stringify(entry))) throw new ReviewError("Recovery state changed; confirm the current journal again.");
        if (agentId === this.agentId && this.runtime.scope.parentId && entry.plan.kind !== "reject") throw new ReviewError("Recover this transaction from the parent that reviewed the child draft.");
        this.requireOpen();
        signal?.throwIfAborted();
        if (generation !== this.generation || !safe()) throw new ReviewError("Task/session changed before recovery.");
        recovering = true;
        const applied = await recover(agentId, journalId, signal ? { signal } : undefined, expected);
        if (applied.id !== journalId || applied.plan.agentId !== agentId || (applied.status !== "applied" && applied.status !== "rolled-back")) {
          throw new ReviewError("Recovery did not resolve the selected transaction; inspect backend state.");
        }
        if (applied.status === "applied") this.remember(agentId, journalId);
        this.uncertainty.delete(agentId);
        return { id: journalId, status: applied.status,
          ...(applied.status === "rolled-back" && applied.recoveryReason ? { recoveryReason: applied.recoveryReason } : {}) };
      }, signal), signal);
    } catch (error) {
      if (recovering) {
        this.uncertainty.set(agentId, error instanceof Error ? error.message : String(error));
        if (signal?.aborted) throw canceled(`Recovery stopped. Journal ${journalId} may have partial writes; inspect /review recovery.`, error);
      }
      throw error;
    } finally {
      this.invalidate(agentId);
      this.busy.delete(agentId);
    }
  }
  async checkStartup(): Promise<RecoveryState> {
    // A child can report its own incomplete operations, but cannot publish itself.
    this.requireOpen();
    const transactions = await this.runtime.journal.listIncomplete(this.agentId);
    this.requireOpen();
    return { transactions: structuredClone(transactions), uncertainty: this.uncertainty.get(this.agentId) };
  }
  private async requireScopeRecovered(): Promise<void> {
    const states = await this.scopedRecovery();
    if (states.some((state) => state.transactions.length || state.uncertainty)) {
      throw new ReviewError("Unresolved edit transaction. Inspect /review recovery; no writes were retried.");
    }
  }

  private async requireRecovered(agentId: AgentId): Promise<void> {
    const incomplete = await this.runtime.journal.listIncomplete(agentId);
    if (incomplete.length || this.uncertainty.has(agentId)) {
      throw new ReviewError("Publication blocked: unresolved/uncertain transaction. Use /review recovery; do not repeat the write.");
    }
  }

  async accept(agentId: AgentId = this.agentId): Promise<JournalId> {
    return this.publishSelection(agentId, "accept", () => true);
  }
  private async publishSelection(agentId: AgentId, requestedKind: "accept" | "yolo", safe: () => boolean, taskStart?: { policy: string; runId: string | undefined }): Promise<JournalId> {
    if (agentId === this.agentId && this.runtime.scope.parentId) throw new ReviewError("Your parent must accept proposals from this draft.");
    const snapshot = this.snapshot(agentId);
    if (snapshot.stale) throw new ReviewError("Proposal is stale; refresh before accepting.");
    if (!snapshot.selection.length) throw new ReviewError("Select at least one change or hunk.");
    const generation = this.generation;
    const publish = () => this.publish(agentId, async (copy, child) => {
      const assertFresh = (): void => {
        this.requireOpen();
        if (generation !== this.generation || !safe()) throw new ReviewError("Task/session boundary changed; not published.");
        const view = this.view(agentId);
        if (view.stale || view.proposal.copyId !== snapshot.proposal.copyId ||
            view.proposal.revision !== snapshot.proposal.revision || view.proposal.baselineRevision !== snapshot.proposal.baselineRevision) {
          throw new ReviewError("Proposal is stale; refresh before accepting.");
        }
      };
      assertFresh();
      const current = await this.runtime.workspace.proposal(agentId);
      if (current.copyId !== copy.id || current.agentId !== agentId || current.revision !== snapshot.proposal.revision ||
          current.baselineRevision !== snapshot.proposal.baselineRevision) {
        this.invalidate(agentId);
        throw new ReviewError("Proposal is stale; refresh before accepting.");
      }
      if (requestedKind === "yolo") {
        await this.requireScopeRecovered();
        if (!taskStart || taskStart.runId !== await this.focusedRunId() || taskStart.policy !== fingerprintJson(await this.runtime.policy.effective(agentId))) {
          throw new ReviewError("Skip left the draft pending: run or policy changed during the task.");
        }
        const selected = current.changes.filter(({ id }) => snapshot.selection.some(({ changeId }) => changeId === id));
        const touched = new Set(selected.flatMap(pathsOf));
        if (selected.some(({ contributors }) => contributors?.length)) throw new ReviewError("Skip cannot publish descendant contributions; review them explicitly.");
        for (const id of await this.scopeIds()) {
          if (id === agentId) continue;
          if ((await this.runtime.workspace.proposal(id)).changes.some((change) => pathsOf(change).some((path) => touched.has(path)))) {
            throw new ReviewError("Skip left the draft pending: a descendant proposal overlaps this task.");
          }
        }
      }
      const kind = child ? "child-merge" : requestedKind;
      const plan = await this.runtime.workspace.preparePublish(agentId, snapshot.proposal.revision, snapshot.selection, kind);
      this.preserveModes(plan);
      assertFresh();
      const liveKeep = copy.reviewMode === "live" && plan.kind === "live-review" && plan.liveReview?.intent.kind === "decision" && !child;
      if ((!liveKeep && plan.kind !== kind) || plan.proposalRevision !== snapshot.proposal.revision || plan.undoOf !== undefined) {
        throw new ReviewError("Publisher returned a mismatched proposal plan.");
      }
      return plan;
    }, false, generation, () => {
      const view = this.view(agentId);
      if (!safe() || view.stale || view.proposal.copyId !== snapshot.proposal.copyId ||
          view.proposal.revision !== snapshot.proposal.revision || view.proposal.baselineRevision !== snapshot.proposal.baselineRevision) {
        throw new ReviewError("Proposal/task boundary changed; refresh before accepting.");
      }
    });
    return requestedKind === "yolo" ? this.reserveScope(publish) : this.reserveOrigin(agentId, publish);
  }

  async undo(journalId: JournalId, agentId: AgentId = this.agentId): Promise<JournalId> {
    if (!journalId.trim()) throw new ReviewError("Choose an applied journal ID to undo.");
    const generation = this.generation;
    return this.reserveOrigin(agentId, () => this.publish(agentId, async (copy) => {
      const entry = await this.runtime.journal.requireAppliedEntry(agentId, journalId);
      if (entry.id !== journalId || entry.plan.agentId !== agentId || entry.status !== "applied") {
        throw new ReviewError("Undo requires an applied journal entry for this agent.");
      }
      const plan = await this.runtime.workspace.prepareUndo(agentId, journalId);
      const kindMatches = copy.reviewMode === "live" ? plan.kind === "live-review" && plan.liveReview?.intent.kind === "undo" : plan.kind === "undo";
      if (!kindMatches || plan.undoOf !== journalId) {
        throw new ReviewError("Publisher returned a mismatched undo plan.");
      }
      return plan;
    }, true, generation));
  }

  private async publish(
    agentId: AgentId,
    prepare: (copy: WorkingCopy, child: boolean) => Promise<PublishPlan>,
    rebaseStagedDraft: boolean,
    generation: number,
    beforeRecord: () => void = () => {},
    signal = this.ports.signal,
    report?: ReviewMutationReporter,
  ): Promise<JournalId> {
    this.requireOpen();
    if (this.busy.has(agentId)) throw new ReviewError("A publication for this agent is already in progress.");
    this.busy.add(agentId);
    let transaction: PublishTransaction | undefined;
    try {
      const { copy } = await this.context(agentId);
      if (!copy.roots.length) throw new ReviewError("Working copy has no publish target.");
      await this.requireRecovered(agentId);
      // Target IDs are opaque (including multi-root plans). This read-only routing preflight
      // cannot publish; the authoritative preflight is repeated inside that target's lock.
      const routing = await prepare(copy, agentId !== this.agentId);
      if (!routing.targetId) throw new ReviewError("Publisher returned an empty publish target.");
      return await this.runtime.workspace.withPublishLock(routing.targetId, async () => {
        const current = await this.context(agentId);
        if (current.copy.id !== copy.id || JSON.stringify(current.copy.roots) !== JSON.stringify(copy.roots)) {
          throw new ReviewError("Publish destination changed while waiting for its lock.");
        }
        await this.requireRecovered(agentId);
        const plan = await prepare(current.copy, current.child);
        this.requireOpen();
        if (generation !== this.generation) throw new ReviewError("Task/session changed before publication.");
        if (plan.agentId !== agentId || plan.copyId !== copy.id || plan.targetId !== routing.targetId || !plan.writes.length) {
          throw new ReviewError("Publisher returned an invalid destination/working-copy plan.");
        }
        signal?.throwIfAborted();
        beforeRecord();
        let applyStarted = false;
        try {
          const pending = await this.runtime.journal.recordPending(plan, signal);
          if (pending.status !== "pending" || JSON.stringify(pending.plan) !== JSON.stringify(plan)) {
            throw new ReviewError("Journal did not return the requested pending transaction.");
          }
          transaction = pending;
          this.requireOpen();
          if (generation !== this.generation) throw new ReviewError("Task/session changed after journaling; explicit recovery is required.");
          signal?.throwIfAborted();
          const ready = await this.context(agentId);
          if (ready.copy.id !== copy.id || JSON.stringify(ready.copy.roots) !== JSON.stringify(copy.roots)) {
            throw new ReviewError("Working-copy identity changed after journaling; inspect /review recovery.");
          }
          this.requireOpen();
          if (generation !== this.generation) throw new ReviewError("Task/session changed after journaling; explicit recovery is required.");
          beforeRecord();
          signal?.throwIfAborted();
          applyStarted = true;
          await this.runtime.workspace.applyOrRecover(transaction, signal ? { signal } : undefined);
          signal?.throwIfAborted();
          await this.runtime.journal.commitAndUpdateReviewBaseline(agentId, transaction.id, { rebaseStagedDraft, ...(signal ? { signal } : {}) });
          reportJournal(report, "committed", transaction.id);
          this.remember(agentId, transaction.id);
          this.invalidate(agentId);
          return transaction.id;
        } catch (error) {
          if ((signal?.aborted || report) && transaction) {
            // An interrupt after the durable decision cannot unpublish it.
            const applied = await this.runtime.journal.requireAppliedEntry(agentId, transaction.id).catch(() => undefined);
            if (applied?.id === transaction.id && applied.status === "applied") {
              reportJournal(report, "committed", applied.id);
              if (!signal?.aborted) throw error;
              this.remember(agentId, applied.id);
              this.invalidate(agentId);
              return applied.id;
            }
          }
          if (signal?.aborted && !transaction && (error === signal.reason || (error instanceof Error && error.name === "AbortError"))) throw error;
          if (copy.reviewMode === "live" && transaction) {
            const incomplete = await this.runtime.journal.listIncomplete(agentId).catch(() => undefined);
            if (incomplete && !incomplete.some(({ id }) => id === transaction!.id)) {
              this.invalidate(agentId);
              throw error;
            }
          }
          const reason = error instanceof Error ? error.message : String(error);
          this.uncertainty.set(agentId, reason);
          this.invalidate(agentId);
          if (transaction) {
            try {
              await this.runtime.journal.requireRecovery(transaction.id, reason, signal ? { signal } : undefined);
              const incomplete = copy.reviewMode === "live" ? await this.runtime.journal.listIncomplete(agentId).catch(() => undefined) : undefined;
              if (incomplete && !incomplete.some(({ id }) => id === transaction!.id)) this.uncertainty.delete(agentId);
              else reportJournal(report, "recovery-required", transaction.id);
            } catch {
              // A failed mark is not proof. Report only if this exact journal is still incomplete.
              if (report) {
                const incomplete = await this.runtime.journal.listIncomplete(agentId).catch(() => []);
                if (incomplete.some(({ id, status }) => id === transaction!.id && (status === "pending" || status === "recovery-required"))) {
                  reportJournal(report, "recovery-required", transaction.id);
                }
              }
            }
          }
          if (signal?.aborted) throw canceled(!transaction
            ? "Review stopped while recording its journal; inspect /review recovery."
            : applyStarted
              ? `Review stopped before commit. Journal ${transaction.id} may have partial writes; inspect /review recovery.`
              : `Review stopped before apply. No new file writes were started. Inspect journal ${transaction.id} in /review recovery.`, error);
          throw error;
        }
      }, signal);
    } finally {
      this.busy.delete(agentId);
    }
  }
  private remember(agentId: AgentId, journalId: JournalId): void {
    const ids = this.history.get(agentId) ?? [];
    if (!ids.includes(journalId)) ids.push(journalId);
    this.history.set(agentId, ids);
  }
}

export function createEditReviewController(runtime: HarnessRuntime, ports: EditReviewPorts = {}): EditReviewController {
  return new EditReviewController(runtime, ports);
}
