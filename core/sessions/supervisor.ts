import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { dirname, isAbsolute } from "node:path";
import { ContractError } from "../errors.ts";
import { createKeyedLock } from "../locks.ts";
import { fingerprintJson } from "../policy/bindings.ts";
import type { PolicySnapshot } from "../policy/index.ts";
import { intersectRules, isPolicyAttenuated, restrict, validatePolicy } from "../policy/rules.ts";
import { installedPolicyRevision } from "../policy/service.ts";
import type { AtomicJsonStore, TransactionalStore } from "../store/index.ts";
import { withFileLock } from "../store/files.ts";
import type { AgentId, JsonObject, RunId, SessionReference, WorkingCopyId } from "../types.ts";
import type { WorkspaceSnapshot } from "../workspace/index.ts";
import type { AgentGroup, AgentRecord, AgentRun, AgentStatus, ChildTask, ConsumeReceipt, GroupRegistrationOptions, PendingResult, QueuedInput, RunOutcome, SessionSupervisor } from "./index.ts";
import { emit, namespace, nonempty, object } from "./metadata.ts";
import { attenuateChildOptions, CHILD_NAME_MAX, normalizeChildOptions, RESERVED_CHILD_NAMES, validateChildName, validateStoredChildOptions } from "./child-options.ts";
import type { ChildOptions } from "./child-options.ts";
import type { BackendEvents } from "./metadata.ts";

const activeStatuses: readonly AgentStatus[] = ["starting", "running", "waiting-approval", "stopping"];
const idleStatuses: readonly AgentStatus[] = ["idle", "interrupted", "completed", "failed"];
const statuses = [...activeStatuses, ...idleStatuses];
const storeMutationLocks = new WeakMap<TransactionalStore<JsonObject>, ReturnType<typeof createKeyedLock>>();
const activeMutations = new AsyncLocalStorage<ReadonlyMap<string | TransactionalStore<JsonObject>, { live: boolean }>>();
const isIdle = (agent: AgentRecord): boolean => !agent.activeRunId && idleStatuses.includes(agent.status);
interface RunRow { run: AgentRun; outcome?: RunOutcome; notifyParent?: boolean }
interface DeliveryRow { pending: PendingResult; piEntryId?: string; consumed?: true | string }
interface SessionState {
  schemaVersion: 1;
  agents: AgentRecord[];
  groups: AgentGroup[];
  runs: RunRow[];
  ceilings: { agentId: AgentId; snapshot: PolicySnapshot }[];
  drafts: { agentId: AgentId; inputs: QueuedInput[] }[];
  deliveries: DeliveryRow[];
}

export interface ChildPreparation {
  readonly id: AgentId;
  readonly parent: AgentRecord;
  readonly task: ChildTask;
  readonly level: 2 | 3;
  readonly ceiling: PolicySnapshot;
  /** Normalized and attenuated by the parent's persisted options; never widens authority. */
  readonly childOptions?: ChildOptions;
}
export interface ChildResources {
  readonly workingCopyId: WorkingCopyId;
  readonly session: SessionReference;
  /** Already installed in the central policy service by the host callback. */
  readonly policy: PolicySnapshot;
}
export interface SupervisorOptions extends BackendEvents {
  readonly store: TransactionalStore<JsonObject> & Pick<AtomicJsonStore<JsonObject>, "transaction">;
  readonly policyFor: (agentId: AgentId) => Promise<PolicySnapshot>;
  /** Resolve one exact base before allocating resources for any sibling. */
  readonly prepareGroupBase?: (parent: AgentRecord, requireDetachedGit: boolean, registration?: GroupRegistrationOptions) => Promise<WorkspaceSnapshot>;
  /** Allocate an independent staged copy and persistent Pi session, and resolve/install its policy. Called concurrently for siblings. */
  readonly prepareChild: (input: ChildPreparation, base?: WorkspaceSnapshot, signal?: AbortSignal) => Promise<ChildResources>;
  /** Roll back an unregistered allocation, even if preparation failed before returning its handle. */
  readonly discardChild?: (input: ChildPreparation, resources?: ChildResources) => Promise<void>;
  readonly cancelApprovals?: (agentId: AgentId) => Promise<void>;
  readonly now?: () => string;
}
export interface ConcreteSessionSupervisor extends SessionSupervisor {
  /** Host/profile activation hook; does not grant permissions itself. */
  updatePolicy(agentId: AgentId, policy: PolicySnapshot): Promise<void>;
}

function validateAgent(value: unknown): asserts value is AgentRecord {
  if (!object(value) || ["id", "workspaceId", "workingCopyId", "profileId", "policyRevision", "updatedAt"].some((key) => !nonempty(value[key])) ||
    ![1, 2, 3].includes(value.level as number) || typeof value.task !== "string" || !statuses.includes(value.status as AgentStatus) ||
    !object(value.model) || !nonempty(value.model.provider) || !nonempty(value.model.id) || !object(value.session) || !nonempty(value.session.id) || !(nonempty(value.session.file) || (value.session.kind === "memory" && value.session.file === undefined && value.parentId === undefined)) ||
    (value.parentId !== undefined && !nonempty(value.parentId)) || (value.activeRunId !== undefined && !nonempty(value.activeRunId)) ||
        (value.lastRunId !== undefined && !nonempty(value.lastRunId))) throw new ContractError("Invalid agent record.");
  if (value.name !== undefined) validateChildName(value.name);
  if (value.description !== undefined && typeof value.description !== "string") throw new ContractError("Invalid agent record.");
  if (value.childOptions !== undefined) validateStoredChildOptions(value.childOptions);
}
function treeRoot(agents: readonly AgentRecord[], agent: AgentRecord): AgentId {
  let cursor = agent;
  for (let depth = 0; cursor.parentId && depth < 4; depth++) cursor = agents.find((item) => item.id === cursor.parentId) ?? cursor;
  return cursor.id;
}
function assertUniqueNames(agents: readonly AgentRecord[]): void {
  const seen = new Set<string>();
  for (const agent of agents) {
    if (agent.name === undefined) continue;
    const key = JSON.stringify([treeRoot(agents, agent), agent.name]);
    if (seen.has(key)) throw new ContractError(`Duplicate agent name "${agent.name}" in this tree.`);
    seen.add(key);
  }
}
/** Normalize a ChildTask for non-tool callers too; rejects unknown or unsafe fields. */
export function normalizeChildTask(input: ChildTask): ChildTask {
  if (!object(input)) throw new ContractError("Invalid child task.");
  const allowed = ["task", "model", "profileId", "name", "autoName", "description", "inheritContext", "skills", "isolation", "maxTurns", "maxContextTokens"];
  if (Object.keys(input).some((key) => !allowed.includes(key))) throw new ContractError("Unexpected child task field.");
  const options = normalizeChildOptions(input as unknown as Record<string, unknown>);
  return {
    task: input.task, ...(input.model === undefined ? {} : { model: input.model }), ...(input.profileId === undefined ? {} : { profileId: input.profileId }),
    ...(input.name === undefined ? {} : { name: validateChildName(input.name) }),
    ...(input.autoName === undefined ? {} : { autoName: validateChildName(input.autoName) }),
    ...(input.description === undefined ? {} : { description: childDescription(input.description) }), ...options,
  };
}
function childDescription(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 200) throw new ContractError("Invalid child description.");
  return value;
}
/** First free name for `base` among `taken`: base, base-2, base-3… clamped to the slug limit. */
export function uniqueChildName(base: string, taken: ReadonlySet<string>): string {
  for (let index = 1; ; index++) {
    const suffix = index === 1 ? "" : `-${index}`;
    const stem = base.slice(0, CHILD_NAME_MAX - suffix.length).replace(/-+$/, "");
    const candidate = `${stem}${suffix}`;
    if (!taken.has(candidate) && !RESERVED_CHILD_NAMES.includes(candidate)) return candidate;
  }
}
export function childOptionsOf(task: ChildTask): ChildOptions | undefined {
  const { task: _t, model: _m, profileId: _p, name: _n, autoName: _a, description: _d, ...rest } = task;
  return normalizeChildOptions(rest as Record<string, unknown>);
}
function state(document: JsonObject): SessionState {
  return namespace(document, "sessions", () => ({ schemaVersion: 1 as const, agents: [], groups: [], runs: [], ceilings: [], drafts: [], deliveries: [] }), (value) => {
    if (!object(value) || value.schemaVersion !== 1 || ["agents", "groups", "runs", "ceilings", "drafts", "deliveries"].some((key) => !Array.isArray(value[key]))) {
      throw new ContractError("Invalid session metadata schema.");
    }
    const agents = value.agents as unknown[];
    agents.forEach(validateAgent);
    const typed = agents as AgentRecord[];
    if (new Set(typed.map((agent) => agent.id)).size !== typed.length || new Set(typed.map((agent) => agent.workingCopyId)).size !== typed.length ||
      new Set(typed.map((agent) => agent.session.id)).size !== typed.length || new Set(typed.flatMap((agent) => agent.session.file === undefined ? [] : [agent.session.file])).size !== typed.filter(agent => agent.session.file !== undefined).length) throw new ContractError("Duplicate agent identity, session or working copy.");
    for (const agent of typed) {
      const parent = typed.find((item) => item.id === agent.parentId);
      if (agent.parentId === undefined ? agent.level !== 1 : !parent || parent.level + 1 !== agent.level || parent.workspaceId !== agent.workspaceId) throw new ContractError("Corrupt agent ownership tree.");
    }
    assertUniqueNames(typed);
    const metadata = value as unknown as SessionState;
    const unique = (ids: readonly string[]): boolean => new Set(ids).size === ids.length;
    if (!unique(metadata.ceilings.map((row) => row.agentId))) throw new ContractError("Duplicate inherited ceiling.");
    for (const row of metadata.ceilings) {
      if (!object(row) || !nonempty(row.agentId)) throw new ContractError("Corrupt inherited ceiling.");
      validatePolicy(row.snapshot);
      if (typed.find((agent) => agent.id === row.agentId)?.parentId !== row.snapshot.agentId) throw new ContractError("Ceiling belongs to a different parent.");
    }
    if (typed.some((agent) => agent.parentId && !metadata.ceilings.some((row) => row.agentId === agent.id))) throw new ContractError("Missing inherited ceiling.");
    if (!unique(metadata.groups.map((group) => group.id))) throw new ContractError("Duplicate group.");
    for (const group of metadata.groups) {
      if (!object(group) || !nonempty(group.id) || !typed.some((agent) => agent.id === group.parentId) || !["blocking", "async"].includes(group.mode) ||
        !Array.isArray(group.childIds) || !group.childIds.length || !unique(group.childIds) || group.childIds.some((id) => typed.find((agent) => agent.id === id)?.parentId !== group.parentId)) throw new ContractError("Corrupt group ownership.");
    }
    if (!unique(metadata.runs.map((row) => row.run.id))) throw new ContractError("Duplicate run.");
    for (const row of metadata.runs) {
      if (!object(row) || !object(row.run) || !nonempty(row.run.id) || !nonempty(row.run.agentId) || !nonempty(row.run.startedAt) || !typed.some((agent) => agent.id === row.run.agentId)) throw new ContractError("Corrupt run record.");
      if (row.notifyParent !== undefined && typeof row.notifyParent !== "boolean") throw new ContractError("Corrupt run notification routing.");
      if (row.outcome && (row.outcome.runId !== row.run.id || row.outcome.agentId !== row.run.agentId || !["completed", "interrupted", "failed"].includes(row.outcome.status) || typeof row.outcome.summary !== "string" || typeof row.notifyParent !== "boolean")) throw new ContractError("Corrupt run outcome.");
      if (!row.outcome && typed.find((agent) => agent.id === row.run.agentId)?.activeRunId !== row.run.id) throw new ContractError("Orphaned active run.");
    }
    for (const agent of typed) if (agent.activeRunId && !metadata.runs.some((row) => row.run.id === agent.activeRunId && row.run.agentId === agent.id && !row.outcome)) throw new ContractError("Agent references an invalid active run.");
    if (!unique(metadata.drafts.map((row) => row.agentId))) throw new ContractError("Duplicate draft.");
    for (const row of metadata.drafts) if (!object(row) || !typed.some((agent) => agent.id === row.agentId) || !Array.isArray(row.inputs) || !unique(row.inputs.map((input) => input.id)) || row.inputs.some((input) =>
      !nonempty(input.id) || typeof input.text !== "string" || !["steer", "followUp"].includes(input.intent) || !nonempty(input.queuedAt))) throw new ContractError("Corrupt draft.");
    if (!unique(metadata.deliveries.map((row) => row.pending.deliveryId))) throw new ContractError("Duplicate delivery receipt.");
    for (const row of metadata.deliveries) {
      if (!object(row) || !object(row.pending) || !object(row.pending.outcome) || row.pending.deliveryId !== `result:${row.pending.outcome.runId}` ||
        typed.find((agent) => agent.id === row.pending.outcome.agentId)?.parentId !== row.pending.parentId ||
        (row.piEntryId !== undefined && !nonempty(row.piEntryId)) || (row.consumed !== undefined && row.consumed !== true && !nonempty(row.consumed))) throw new ContractError("Corrupt delivery receipt.");
      const run = metadata.runs.find((item) => item.run.id === row.pending.outcome.runId);
      if (!run?.outcome || !run.notifyParent || fingerprintJson(run.outcome) !== fingerprintJson(row.pending.outcome)) throw new ContractError("Delivery is not bound to a notifying run outcome.");
    }
  });
}
/** state validates the active run row and ownership tree before returning the durable run ID. */
export function activeOwnedChildRunIn(document: JsonObject, rootId: AgentId, childId: AgentId): RunId | undefined {
  if (document.sessions === undefined) return undefined;
  const { agents } = state(document);
  const child = agents.find(agent => agent.id === childId);
  if (!child?.parentId || (child.status !== "running" && child.status !== "waiting-approval")) return undefined;
  let owner = child;
  while (owner.parentId) owner = agents.find(agent => agent.id === owner.parentId)!;
  return owner.id === rootId ? child.activeRunId : undefined;
}

function draftInputs(inputs: readonly QueuedInput[]): QueuedInput[] {
  const saved = structuredClone([...inputs]);
  if (saved.some((input) => !object(input) || !nonempty(input.id) || typeof input.text !== "string" ||
    !["steer", "followUp"].includes(input.intent) || !nonempty(input.queuedAt)) ||
    new Set(saved.map((input) => input.id)).size !== saved.length) throw new ContractError("Invalid draft inputs.");
  return saved;
}

function agentFrom(metadata: SessionState, id: string): AgentRecord {
  const agent = metadata.agents.find((item) => item.id === id);
  if (!agent) throw new ContractError(`Unknown agent ${id}.`);
  return agent;
}
function replaceAgent(metadata: SessionState, agent: AgentRecord): void {
  metadata.agents[metadata.agents.findIndex((item) => item.id === agent.id)] = agent;
}
function outcomeIn(metadata: SessionState, outcome: RunOutcome, notifyParent: boolean, now: string): boolean {
  const agent = agentFrom(metadata, outcome.agentId);
  const row = metadata.runs.find((item) => item.run.id === outcome.runId);
  if (!row || row.run.agentId !== agent.id) throw new ContractError("Run is not owned by this agent.");
  if (row.outcome) {
    if (fingerprintJson(row.outcome) !== fingerprintJson(outcome) || row.notifyParent !== notifyParent) throw new ContractError("Conflicting duplicate run outcome.");
    return false;
  }
  if (agent.activeRunId !== outcome.runId) throw new ContractError("Outcome is not for the active run.");
  if (row.notifyParent !== undefined && row.notifyParent !== notifyParent) throw new ContractError("Outcome notification routing differs from the reserved run.");
  if (outcome.proposal && (outcome.proposal.agentId !== agent.id || outcome.proposal.copyId !== agent.workingCopyId)) throw new ContractError("Proposal is not owned by the completing agent.");
  row.outcome = structuredClone(outcome);
  row.notifyParent = notifyParent;
  const { activeRunId: _active, ...settled } = agent;
  replaceAgent(metadata, { ...settled, status: outcome.status, updatedAt: now });
  if (notifyParent && agent.parentId) metadata.deliveries.push({ pending: { deliveryId: `result:${outcome.runId}`, parentId: agent.parentId, outcome: structuredClone(outcome) } });
  return true;
}

function notificationFor(metadata: SessionState, agent: AgentRecord): boolean {
  const row = metadata.runs.find((item) => item.run.id === agent.activeRunId && item.run.agentId === agent.id);
  return row?.notifyParent ?? (metadata.groups.find((group) => group.childIds.includes(agent.id))?.mode === "async");
}

export function initializeSessionMetadata(document: JsonObject): void { state(document); }

export function createSessionSupervisor(options: SupervisorOptions): ConcreteSessionSupervisor {
  const inputLocks = createKeyedLock();
  const store = options.store;
  const localLocks = storeMutationLocks.get(store) ?? createKeyedLock();
  storeMutationLocks.set(store, localLocks);
  // Atomic stores expose their canonical path. Independent handles to the same
  // metadata must take the same kernel locks; injected in-memory stores share by object.
  const path = "path" in store && typeof store.path === "string" && isAbsolute(store.path) ? store.path : undefined;
  const domain = path ?? store;
  const assertNotNested = (): void => {
    if (activeMutations.getStore()?.get(domain)?.live) throw new ContractError("Nested session mutation or review reservation is not allowed.");
  };
  const acquireMutation = <T>(id: AgentId, action: () => Promise<T>, signal?: AbortSignal): Promise<T> => path
    ? withFileLock(dirname(path), `session-mutation-${createHash("sha256").update(JSON.stringify([path, id])).digest("hex")}.lock`, action, signal ? { signal } : {})
    : localLocks.withLock(id, action);
  const withMutations = async <T>(ids: readonly AgentId[], action: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    // Reject the whole nested request before it can queue for even its first key.
    assertNotNested();
    const ordered = [...new Set(ids)].sort();
    const frame = { live: true };
    const next = async (index: number): Promise<T> => {
      signal?.throwIfAborted();
      return index === ordered.length ? action() : acquireMutation(ordered[index]!, () => next(index + 1), signal);
    };
    try { return await activeMutations.run(new Map(activeMutations.getStore()).set(domain, frame), () => next(0)); }
    finally { frame.live = false; }
  };
  const mutation = <T>(id: AgentId, action: () => Promise<T>): Promise<T> => withMutations([id], action);
  const now = options.now ?? (() => new Date().toISOString());
  const read = async (): Promise<SessionState> => state((await options.store.read()).value);
  const requireAgent = async (id: string): Promise<AgentRecord> => structuredClone(agentFrom(await read(), id));
  const publishAgent = async (id: string): Promise<void> => { emit(options, "agent.changed", await requireAgent(id)); };
  const supervisor: ConcreteSessionSupervisor = {
    requireAgent,
    async listAgents(rootId) {
      const metadata = await read();
      const root = agentFrom(metadata, rootId);
      if (root.level !== 1) throw new ContractError("listAgents requires a root agent.");
      return metadata.agents.filter((candidate) => {
        let cursor = candidate;
        while (cursor.parentId) cursor = agentFrom(metadata, cursor.parentId);
        return cursor.id === rootId;
      }).map((agent) => structuredClone(agent));
    },
    async withReviewReservation(agentIds, action, signal) {
      const ids = [...agentIds];
      if (!ids.length) throw new ContractError("Review requires at least one agent.");
      return withMutations(ids, async () => {
        const metadata = await read();
        for (const id of ids) if (!isIdle(agentFrom(metadata, id))) throw new ContractError(`Agent ${id} is active; wait for settlement before reviewing.`);
        signal?.throwIfAborted();
        return action();
      }, signal);
    },
    async requireIdleChild(parentId, childId) {
      const agent = await requireAgent(childId);
      if (agent.parentId !== parentId || agent.activeRunId || !idleStatuses.includes(agent.status)) throw new ContractError("Child is not owned and idle.");
      return agent;
    },
    async parentPermissionCeiling(agentId) {
      const metadata = await read();
      const agent = agentFrom(metadata, agentId);
      if (!agent.parentId) return undefined;
      const original = metadata.ceilings.find((item) => item.agentId === agentId)?.snapshot;
      if (!original) throw new ContractError("Child has no persisted inherited ceiling.");
      const current = await options.policyFor(agent.parentId);
      validatePolicy(current);
      if (current.agentId !== agent.parentId) throw new ContractError("Parent policy belongs to a different agent.");
      return { ...current, toolIds: current.toolIds.filter((id) => original.toolIds.includes(id)), read: intersectRules(current.read, original.read), write: intersectRules(current.write, original.write),
        command: restrict(current.command, original.command), commandNetwork: current.commandNetwork === "approved" && original.commandNetwork === "approved" ? "approved" : "off" };
    },
    async registerRoot(input) {
      const agent = structuredClone(input);
      validateAgent(agent);
      if (agent.parentId !== undefined || agent.level !== 1 || agent.activeRunId !== undefined) throw new ContractError("Root must be level one with no parent or unregistered run.");
      const policy = await options.policyFor(agent.id);
      validatePolicy(policy);
      if (policy.agentId !== agent.id || policy.revision !== agent.policyRevision || policy.profileId !== agent.profileId) throw new ContractError("Root policy is not installed.");
      await options.store.transaction((draft) => {
        const metadata = state(draft);
        const existing = metadata.agents.find((item) => item.id === agent.id);
        if (existing) {
          if (fingerprintJson(existing) !== fingerprintJson(agent)) throw new ContractError("Root already registered with different metadata.");
          return;
        }
        metadata.agents.push(agent);
        state(draft);
      });
      emit(options, "agent.changed", agent);
    },
    async registerGroup(parentId, inputTasks, mode, registration) {
      if (!Array.isArray(inputTasks)) throw new ContractError("Invalid child tasks or spawn mode.");
      let tasks = structuredClone(inputTasks).map(normalizeChildTask);
      if (tasks.some((task) => task.name !== undefined && task.autoName !== undefined)) throw new ContractError("A child task cannot set both name and autoName.");
      const names = tasks.flatMap((task) => task.name === undefined ? [] : [task.name]);
      if (new Set(names).size !== names.length) throw new ContractError("Duplicate child name in this group.");
      if (!tasks.length || !["blocking", "async"].includes(mode) || tasks.some((task) => !nonempty(task.task) || (task.profileId !== undefined && !nonempty(task.profileId)) ||
        (task.model !== undefined && (!nonempty(task.model.id) || !nonempty(task.model.provider))))) throw new ContractError("Invalid child tasks or spawn mode.");
      const signal = registration?.signal;
      return withMutations([parentId], async () => {
        const parent = await requireAgent(parentId);
        if (parent.level >= 3) throw new ContractError("Level-three agents cannot spawn.");
        const ceiling = await options.policyFor(parentId);
        validatePolicy(ceiling);
        if (ceiling.agentId !== parent.id || ceiling.revision !== parent.policyRevision) throw new ContractError("Parent policy metadata is stale.");
        const autoBases = new Map(tasks.flatMap((task, index) => task.autoName === undefined ? [] : [[index, task.autoName] as [number, string]]));
        if (names.length || tasks.some((task) => task.autoName !== undefined)) {
          const existing = await read();
          const root = treeRoot(existing.agents, parent);
          const taken = existing.agents.find((agent) => agent.name !== undefined && names.includes(agent.name) && treeRoot(existing.agents, agent) === root);
          if (taken) throw new ContractError(`Agent name "${taken.name}" is already used in this tree.`);
          // Resolve auto names under the same parent mutation lock as the uniqueness check.
          const used = new Set([...names, ...existing.agents.filter((agent) => agent.name !== undefined && treeRoot(existing.agents, agent) === root).map((agent) => agent.name!)]);
          tasks = tasks.map(({ autoName, ...task }) => {
            if (autoName === undefined) return task;
            const name = uniqueChildName(autoName, used);
            used.add(name);
            return { ...task, name };
          });
        }
        const preparations: ChildPreparation[] = tasks.map((task) => {
          const childOptions = attenuateChildOptions(parent.childOptions, childOptionsOf(task));
          return { id: randomUUID(), parent: structuredClone(parent), task, level: parent.level + 1 as 2 | 3, ceiling: structuredClone(ceiling), ...(childOptions ? { childOptions } : {}) };
        });
        const sharedBase = await options.prepareGroupBase?.(parent, preparations.some(input => input.childOptions?.isolation === "worktree"), registration);
        if (sharedBase && (sharedBase.copyId !== parent.workingCopyId || (sharedBase.policyRevision !== undefined && sharedBase.policyRevision !== ceiling.revision))) {
          throw new ContractError("Group base no longer matches its parent copy or policy; retry.");
        }
        signal?.throwIfAborted();
        const prepared = await Promise.allSettled(preparations.map(async (input) => options.prepareChild(structuredClone(input), sharedBase, signal)));
        const groupId = randomUUID();
        let commitAttempted = false;
        try {
          signal?.throwIfAborted();
          const children: AgentRecord[] = [];
          for (let index = 0; index < preparations.length; index++) {
            const input = preparations[index]!;
            const result = prepared[index]!;
            if (result.status === "rejected") throw result.reason;
            const resources = structuredClone(result.value);
            const policy = resources.policy;
            validatePolicy(policy);
            if (policy.agentId !== input.id || policy.profileId !== (input.task.profileId ?? parent.profileId) || policy.parentCeilingRevision !== ceiling.revision || !isPolicyAttenuated(policy, ceiling)) throw new ContractError("Child policy widens its inherited ceiling.");
            const installed = await options.policyFor(input.id);
            if (fingerprintJson(installed) !== fingerprintJson(policy)) throw new ContractError("Child policy must already be installed.");
            children.push({ id: input.id, parentId, level: input.level, task: input.task.task, model: input.task.model ?? parent.model,
              workspaceId: parent.workspaceId, workingCopyId: resources.workingCopyId, session: resources.session, profileId: policy.profileId,
              policyRevision: policy.revision, status: "idle", updatedAt: now(),
              ...(input.task.name === undefined ? {} : { name: input.task.name }),
              ...(input.task.description === undefined ? {} : { description: input.task.description }),
              ...(input.childOptions ? { childOptions: structuredClone(input.childOptions) } : {}) });
          }
          const group: AgentGroup = { id: groupId, parentId, mode, childIds: children.map((agent) => agent.id) };
          signal?.throwIfAborted();
          await options.store.transaction(async (draft) => {
            signal?.throwIfAborted();
            const metadata = state(draft);
            const latestParent = agentFrom(metadata, parentId);
            if (latestParent.policyRevision !== parent.policyRevision || latestParent.workingCopyId !== parent.workingCopyId) throw new ContractError("Parent changed during child preparation; retry.");
            // Policy installation and session metadata updates are separate. Use the locked
            // draft when policy shares the store, not an earlier effective-policy read.
            let activeRevision: string | undefined;
            if (draft.policies !== undefined) activeRevision = installedPolicyRevision(draft, parentId);
            else {
              const active = await options.policyFor(parentId);
              if (active.agentId === parentId) activeRevision = active.revision;
            }
            if (activeRevision !== ceiling.revision) throw new ContractError("Installed parent policy changed during child preparation; retry.");
            signal?.throwIfAborted();
            // Names are tree-wide but the mutation lock is parent-keyed: recheck uniqueness atomically.
            const latestRoot = treeRoot(metadata.agents, latestParent);
            const used = new Set(metadata.agents.filter((agent) => agent.name !== undefined && treeRoot(metadata.agents, agent) === latestRoot).map((agent) => agent.name!));
            children.forEach((child, index) => {
              if (child.name === undefined) return;
              if (used.has(child.name)) {
                const base = autoBases.get(index);
                // Explicit names fail; auto names are reallocated inside the atomic commit.
                if (base === undefined) throw new ContractError(`Agent name "${child.name}" is already used in this tree.`);
                children[index] = { ...child, name: uniqueChildName(base, new Set([...used, ...children.flatMap((other) => other.name === undefined ? [] : [other.name])])) };
              }
              used.add(children[index]!.name!);
            });
            metadata.agents.push(...children);
            metadata.groups.push(group);
            metadata.ceilings.push(...children.map((agent) => ({ agentId: agent.id, snapshot: structuredClone(ceiling) })));
            state(draft);
            commitAttempted = true;
          }, signal);
          children.forEach((agent) => emit(options, "agent.changed", agent));
          emit(options, "group.created", group);
          return structuredClone(group);
        } catch (error) {
          let canDiscard = !commitAttempted;
          if (commitAttempted) {
            // A rename/fsync error may have committed. Never delete resources of a durable group.
            try {
              const metadata = await read();
              const ids = new Set(preparations.map(input => input.id));
              canDiscard = !metadata.agents.some(agent => ids.has(agent.id)) &&
                !metadata.groups.some(group => group.id === groupId || group.childIds.some(id => ids.has(id)));
            } catch { canDiscard = false; }
          }
          if (canDiscard) await Promise.all(prepared.map(async (result, index) => {
            try { await options.discardChild?.(preparations[index]!, result.status === "fulfilled" ? result.value : undefined); }
            catch (cleanup) { try { options.onObserverError?.(cleanup); } catch { /* Preserve the preparation error. */ } }
          }));
          throw error;
        }
      }, signal);
    },
    async requireGroup(groupId) {
      const group = (await read()).groups.find((item) => item.id === groupId);
      if (!group) throw new ContractError("Unknown group.");
      return structuredClone(group);
    },
    async createRun(agentId, input) {
      if (input !== undefined && !object(input)) throw new ContractError("Invalid run options.");
      const notifyParent = input?.notifyParent;
      if (notifyParent !== undefined && typeof notifyParent !== "boolean") throw new ContractError("Run notifyParent must be a boolean.");
      const { result } = await mutation(agentId, () => options.store.transaction((draft) => {
        const metadata = state(draft);
        const agent = agentFrom(metadata, agentId);
        if (!isIdle(agent)) throw new ContractError("Agent already active.");
        const run: AgentRun = { id: randomUUID(), agentId, startedAt: now() };
        metadata.runs.push({ run, ...(notifyParent === undefined ? {} : { notifyParent }) });
        replaceAgent(metadata, { ...agent, status: "starting", activeRunId: run.id, lastRunId: run.id, updatedAt: run.startedAt });
        return run;
      }));
      await publishAgent(agentId);
      return result;
    },
    async setStatus(agentId, status, activity) {
      if (!statuses.includes(status)) throw new ContractError("Invalid agent status.");
      await mutation(agentId, () => options.store.transaction((draft) => {
        const metadata = state(draft);
        const agent = agentFrom(metadata, agentId);
        if (agent.activeRunId && idleStatuses.includes(status)) throw new ContractError("Settle the active run with recordOutcome/recordInterruption first.");
        if (!agent.activeRunId && ["running", "waiting-approval"].includes(status)) throw new ContractError("Running status requires an active run.");
        replaceAgent(metadata, { ...agent, status, ...(activity === undefined ? {} : { latestActivity: activity }), updatedAt: now() });
      }));
      await publishAgent(agentId);
    },
    async updatePolicy(agentId, input) {
      const policy = structuredClone(input);
      validatePolicy(policy);
      const installed = await options.policyFor(agentId);
      if (fingerprintJson(policy) !== fingerprintJson(installed)) throw new ContractError("Policy metadata must reference an installed policy.");
      await supervisor.setProfile(agentId, policy.profileId, policy.revision);
    },
    async setProfile(agentId, profileId, policyRevision) {
      const policy = await options.policyFor(agentId);
      validatePolicy(policy);
      if (policy.agentId !== agentId || policy.profileId !== profileId || policy.revision !== policyRevision) throw new ContractError("Profile metadata must match the installed central policy.");
      await mutation(agentId, () => options.store.transaction((draft) => {
        const metadata = state(draft);
        const agent = agentFrom(metadata, agentId);
        const ceiling = metadata.ceilings.find((row) => row.agentId === agentId)?.snapshot;
        if (ceiling && !isPolicyAttenuated(policy, ceiling)) throw new ContractError("Policy widens the persisted child ceiling.");
        replaceAgent(metadata, { ...agent, profileId, policyRevision, updatedAt: now() });
      }));
      await publishAgent(agentId);
    },
    async bindChildResources(agentId, input) {
      const resources = structuredClone(input);
      if (!nonempty(resources.workingCopyId) || !nonempty(resources.policyRevision) || (resources.session !== undefined &&
        (!nonempty(resources.session.id) || !nonempty(resources.session.file)))) throw new ContractError("Invalid child resources.");
      const policy = await options.policyFor(agentId);
      validatePolicy(policy);
      if (policy.agentId !== agentId || policy.revision !== resources.policyRevision) throw new ContractError("Child resources must reference the installed central policy.");
      await mutation(agentId, () => options.store.transaction((draft) => {
        const metadata = state(draft);
        const agent = agentFrom(metadata, agentId);
        if (!agent.parentId) throw new ContractError("Only a child can bind child resources.");
        const runs = metadata.runs.filter((row) => row.run.agentId === agentId);
        const reservingFirstRun = runs.length === 1 && !runs[0]!.outcome && runs[0]!.run.id === agent.activeRunId && agent.status === "starting";
        if ((!reservingFirstRun && runs.length > 0) || (!reservingFirstRun && agent.status !== "idle")) throw new ContractError("Resources can only change before the first run starts executing.");
        const ceiling = metadata.ceilings.find((row) => row.agentId === agentId)?.snapshot;
        if (!ceiling || !isPolicyAttenuated(policy, ceiling)) throw new ContractError("Child resources widen the inherited policy ceiling.");
        replaceAgent(metadata, { ...agent, workingCopyId: resources.workingCopyId, session: resources.session ?? agent.session,
          profileId: policy.profileId, policyRevision: policy.revision, updatedAt: now() });
        state(draft);
      }));
      await publishAgent(agentId);
    },
    async recordOutcome(input, optionsForOutcome) {
      const outcome = structuredClone(input);
      if (!["completed", "interrupted", "failed"].includes(outcome.status) || typeof outcome.summary !== "string" || typeof optionsForOutcome.notifyParent !== "boolean") throw new ContractError("Invalid run outcome.");
      fingerprintJson(outcome);
      const { result } = await options.store.transaction((draft) => outcomeIn(state(draft), outcome, optionsForOutcome.notifyParent, now()));
      if (result) {
        await options.cancelApprovals?.(outcome.agentId);
        emit(options, "run.settled", outcome);
        await publishAgent(outcome.agentId);
      }
    },
    async isBackgroundRun(agentId, runId) {
      const metadata = await read();
      return metadata.runs.some(row => row.run.agentId === agentId && row.run.id === runId && row.notifyParent === true);
    },
    async latestOutcome(agentId) {
      const metadata = await read();
      agentFrom(metadata, agentId);
      const outcome = metadata.runs.findLast((row) => row.run.agentId === agentId && row.outcome)?.outcome;
      return outcome && structuredClone(outcome);
    },
    async pendingResults(parentId) {
      const metadata = await read();
      agentFrom(metadata, parentId);
      return metadata.deliveries.filter((row) => row.pending.parentId === parentId && !row.piEntryId && !row.consumed).map((row) => structuredClone(row.pending));
    },
    async acknowledgeDelivery(parentId, deliveryId, piEntryId) {
      if (!nonempty(piEntryId)) throw new ContractError("A Pi entry receipt is required.");
      await options.store.transaction((draft) => {
        const metadata = state(draft);
        agentFrom(metadata, parentId);
        const row = metadata.deliveries.find((item) => item.pending.deliveryId === deliveryId);
        if (!row || row.pending.parentId !== parentId) throw new ContractError("Delivery does not belong to this parent.");
        if (row.piEntryId && row.piEntryId !== piEntryId) throw new ContractError("Delivery already acknowledged with a different Pi entry.");
        row.piEntryId = piEntryId;
      });
    },
    async consumeResult(parentId, agentId, runId) {
      if (!nonempty(runId) || !nonempty(agentId)) throw new ContractError("An exact run is required.");
      let receipt: ConsumeReceipt = {};
      await options.store.transaction((draft) => {
        const metadata = state(draft);
        agentFrom(metadata, parentId);
        if (agentFrom(metadata, agentId).parentId !== parentId) throw new ContractError("Agent is not owned by this parent.");
        const row = metadata.deliveries.find((item) => item.pending.deliveryId === `result:${runId}`);
        if (!row) return; // blocking run: nothing to notify
        if (row.pending.parentId !== parentId || row.pending.outcome.agentId !== agentId || row.pending.outcome.runId !== runId) throw new ContractError("Delivery does not belong to this exact run.");
        if (row.piEntryId || row.consumed) return; // already delivered/consumed: this attempt owns nothing
        const token = randomUUID();
        row.consumed = token;
        receipt = { token };
      });
      return receipt;
    },
    async unconsumeResult(parentId, agentId, runId, receipt) {
      if (!nonempty(runId) || !nonempty(agentId)) throw new ContractError("An exact run is required.");
      if (!receipt?.token) return;
      await options.store.transaction((draft) => {
        const metadata = state(draft);
        agentFrom(metadata, parentId);
        if (agentFrom(metadata, agentId).parentId !== parentId) throw new ContractError("Agent is not owned by this parent.");
        const row = metadata.deliveries.find((item) => item.pending.deliveryId === `result:${runId}`);
        if (!row) return;
        if (row.pending.parentId !== parentId || row.pending.outcome.agentId !== agentId || row.pending.outcome.runId !== runId) throw new ContractError("Delivery does not belong to this exact run.");
        if (row.consumed === receipt.token) delete row.consumed;
      });
    },
    async withInputLock(agentId, action) {
      await requireAgent(agentId);
      return inputLocks.withLock(agentId, action);
    },
    async saveDraft(agentId, inputs) {
      const saved = draftInputs(inputs);
      await options.store.transaction((draft) => {
        const metadata = state(draft);
        agentFrom(metadata, agentId);
        metadata.drafts = metadata.drafts.filter((row) => row.agentId !== agentId);
        metadata.drafts.push({ agentId, inputs: saved });
      });
      emit(options, "draft.restored", { agentId });
    },
    async mergeDraft(agentId, items) {
      const saved = draftInputs(items);
      const { result: appended } = await options.store.transaction((draft) => {
        const metadata = state(draft);
        agentFrom(metadata, agentId);
        const existing = metadata.drafts.find((row) => row.agentId === agentId);
        const byId = new Map(existing?.inputs.map((input) => [input.id, input]));
        const additions = saved.filter((input) => {
          const prior = byId.get(input.id);
          if (!prior) return true;
          if (fingerprintJson(prior) !== fingerprintJson(input)) throw new ContractError("Draft input ID conflicts with a persisted item.");
          return false;
        });
        if (!additions.length) return false;
        if (existing) existing.inputs = existing.inputs.concat(additions);
        else metadata.drafts.push({ agentId, inputs: additions });
        return true;
      });
      if (appended) emit(options, "draft.restored", { agentId });
    },
    async acknowledgeDraft(agentId, inputIds) {
      if (!Array.isArray(inputIds) || inputIds.some(id => !nonempty(id)) || new Set(inputIds).size !== inputIds.length) {
        throw new ContractError("Invalid draft input IDs.");
      }
      if (!inputIds.length) { await requireAgent(agentId); return; }
      const acknowledged = new Set(inputIds);
      const { result: removed } = await options.store.transaction((draft) => {
        const metadata = state(draft);
        agentFrom(metadata, agentId);
        const row = metadata.drafts.find(item => item.agentId === agentId);
        if (!row) return false;
        const remaining = row.inputs.filter(input => !acknowledged.has(input.id));
        if (remaining.length === row.inputs.length) return false;
        if (remaining.length) row.inputs = remaining;
        else metadata.drafts = metadata.drafts.filter(item => item.agentId !== agentId);
        state(draft);
        return true;
      });
      if (removed) emit(options, "draft.restored", { agentId });
    },
    async readDraft(agentId) {
      const metadata = await read();
      agentFrom(metadata, agentId);
      return structuredClone(metadata.drafts.find((row) => row.agentId === agentId)?.inputs ?? []);
    },
    async recordInterruption(agentId) {
      assertNotNested();
      await options.cancelApprovals?.(agentId);
      const { result } = await mutation(agentId, () => options.store.transaction((draft) => {
        const metadata = state(draft);
        const agent = agentFrom(metadata, agentId);
        if (!agent.activeRunId) {
          replaceAgent(metadata, { ...agent, status: "interrupted", updatedAt: now() });
          return undefined;
        }
        const outcome: RunOutcome = { runId: agent.activeRunId, agentId, status: "interrupted", summary: "Interrupted." };
        outcomeIn(metadata, outcome, notificationFor(metadata, agent), now());
        return outcome;
      }));
      if (result) emit(options, "run.settled", result);
      await publishAgent(agentId);
    },
    async recoverAfterRestart() {
      const { result } = await options.store.transaction((draft) => {
        const metadata = state(draft);
        const recovered: AgentRecord[] = [];
        const outcomes: RunOutcome[] = [];
        for (const agent of [...metadata.agents]) if (agent.activeRunId || activeStatuses.includes(agent.status)) {
          if (agent.activeRunId) {
            const outcome: RunOutcome = { runId: agent.activeRunId, agentId: agent.id, status: "interrupted", summary: "Worker interrupted by broker restart." };
            outcomeIn(metadata, outcome, notificationFor(metadata, agent), now());
            outcomes.push(outcome);
          } else replaceAgent(metadata, { ...agent, status: "interrupted", updatedAt: now() });
          recovered.push(structuredClone(agentFrom(metadata, agent.id)));
        }
        return { recovered, outcomes };
      });
      for (const agent of result.recovered) {
        await options.cancelApprovals?.(agent.id);
        emit(options, "agent.changed", agent);
      }
      result.outcomes.forEach((outcome) => emit(options, "run.settled", outcome));
      return result.recovered;
    },
  };
  return supervisor;
}
