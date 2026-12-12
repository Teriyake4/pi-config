import type { EventSource } from "../events.ts";
import type { ApprovalBinding, ApprovalGrant, PolicySnapshot } from "../policy/index.ts";
import type {
  AgentId, ApprovalId, Cancellation, EntryId, GroupId, InputId, ModelSelection, PolicyRevision,
  ProfileId, RunId, SessionReference, Timestamp, WorkingCopyId, WorkspaceId,
} from "../types.ts";
import type { Proposal, WorkspaceSnapshot } from "../workspace/index.ts";
import type { ChildOptions } from "./child-options.ts";
export type { ChildOptions } from "./child-options.ts";

/** Proof of one consumeResult attempt; token is absent when that attempt created no mark (already consumed/delivered/blocking). */
export interface ConsumeReceipt { readonly token?: string }

export type AgentStatus = "starting" | "idle" | "running" | "waiting-approval" | "stopping" | "interrupted" | "completed" | "failed";
export type SpawnMode = "blocking" | "async";
export type InputIntent = "steer" | "followUp";

export interface AgentRecord {
  readonly id: AgentId;
  readonly parentId?: AgentId;
  readonly level: 1 | 2 | 3;
  readonly task: string;
  readonly model: ModelSelection;
  readonly workspaceId: WorkspaceId;
  readonly workingCopyId: WorkingCopyId;
  readonly session: SessionReference;
  readonly profileId: ProfileId;
  readonly policyRevision: PolicyRevision;
  readonly status: AgentStatus;
  readonly activeRunId?: RunId;
  /** Most recent reservation, retained after settlement to distinguish run generations. */
  readonly lastRunId?: RunId;
  readonly latestActivity?: string;
  readonly updatedAt: Timestamp;
  /** Stable lowercase slug, unique within its owning root tree; never rewritten. */
  readonly name?: string;
  /** Short UI label supplied at spawn (display only). */
  readonly description?: string;
  /** Normalized, parent-attenuated launch options (absent for legacy records). */
  readonly childOptions?: ChildOptions;
}

export interface ChildTask {
  readonly task: string;
  readonly model?: ModelSelection;
  readonly profileId?: ProfileId;
  readonly name?: string;
  /** Auto-generated base name: the supervisor appends -2, -3… on collision within the tree. */
  readonly autoName?: string;
  /** Short UI label (display only). */
  readonly description?: string;
  readonly inheritContext?: boolean;
  readonly skills?: readonly string[];
  readonly isolation?: "worktree";
  readonly maxTurns?: number;
  readonly maxContextTokens?: number;
}

export interface GroupRegistrationOptions extends Cancellation {
  /** Base captured explicitly for this registration, under the parent's bound policy. */
  readonly base?: { readonly snapshot: WorkspaceSnapshot; readonly policyRevision: PolicyRevision };
}

export interface AgentGroup {
  readonly id: GroupId;
  readonly parentId: AgentId;
  readonly mode: SpawnMode;
  readonly childIds: readonly AgentId[];
}

export interface AgentRun {
  readonly id: RunId;
  readonly agentId: AgentId;
  readonly startedAt: Timestamp;
}

export interface RunOutcome {
  readonly runId: RunId;
  readonly agentId: AgentId;
  readonly status: "completed" | "interrupted" | "failed";
  readonly summary: string;
  readonly proposal?: Proposal;
  readonly error?: string;
}

export interface PendingResult {
  /** Stable across retries/restarts; use in the Pi custom entry for reconciliation. */
  readonly deliveryId: string;
  readonly parentId: AgentId;
  readonly outcome: RunOutcome;
}

export interface InputMessage {
  readonly id: InputId;
  readonly text: string;
  readonly intent: InputIntent;
}

export interface InputReceipt {
  readonly id: InputId;
  readonly agentId: AgentId;
  readonly disposition: "started" | "queued" | "handled";
}

export interface QueuedInput extends InputMessage {
  readonly queuedAt: Timestamp;
}

export interface RunnerEvents {
  activity: { readonly agentId: AgentId; readonly text: string };
  input: { readonly agentId: AgentId; readonly inputId: InputId; readonly state: "queued" | "delivered" | "cancelled" };
  /** A handled input settles its reservation without native message delivery. */
  settled: { readonly agentId: AgentId; readonly runId: RunId; readonly aborted: boolean; readonly handledInput?: InputReceipt };
  exited: { readonly agentId: AgentId; readonly reason: string };
  approval: PendingApproval;
}

/** Commit only native state; publish its receipt after leaving the policy guard. */
export type QueueInputAdmission = (commit: () => { readonly receipt: InputReceipt; publish(): void }) => Promise<InputReceipt>;

/** Same contract for an in-process root and an RPC worker. Queue IDs need an adapter ledger. */
export interface AgentRunner {
  readonly agentId: AgentId;
  readonly kind: "interactive" | "rpc";
  readonly events: EventSource<RunnerEvents>;
  submit(input: InputMessage, cancellation?: Cancellation): Promise<InputReceipt>;
  /** Queue only into this exact tracked run or report that Pi's input hooks handled it. Never start an untracked prompt. */
  queueForRun?(runId: RunId, input: InputMessage, cancellation?: Cancellation): Promise<InputReceipt>;
  /** Prepare outside the caller's lock, then commit only through its exact-run admission guard. */
  queueForRunWithAdmission?(runId: RunId, input: InputMessage, cancellation: Cancellation, admit: QueueInputAdmission): Promise<InputReceipt>;
  promptUntilSettled(run: AgentRun, input: InputMessage, cancellation?: Cancellation): Promise<RunOutcome>;
  clearQueuedInput(): Promise<readonly QueuedInput[]>;
  /** Cancels model, commands and approvals and waits for acknowledgement, not merely agent_end. */
  abortAndWait(): Promise<void>;
  setVisibleTools(toolIds: readonly string[]): Promise<void>;
  close(): Promise<void>;
}

export interface ManagedConfigurationReference {
  readonly id: string;
  readonly revision: string;
  readonly launcherPath: string;
  readonly projectDirectory: string;
  readonly privateStoreDirectory: string;
  readonly extensionIds: readonly string[];
}

export interface ManagedScope {
  readonly configuration: ManagedConfigurationReference;
  readonly rootAgentId: AgentId;
  readonly agentId: AgentId;
  readonly parentId?: AgentId;
  readonly workingCopyId: WorkingCopyId;
  readonly policyRevision: PolicyRevision;
}

export interface ChildLaunch {
  readonly scope: ManagedScope;
  readonly agent: AgentRecord;
  readonly run: AgentRun;
  readonly parentCeiling: PolicySnapshot;
}

/** Bound at bootstrap to the root configuration. Never starts the ordinary Pi CLI. */
export interface RunnerRegistry {
  for(agentId: AgentId): AgentRunner;
  startChild(launch: ChildLaunch, cancellation?: Cancellation): Promise<AgentRunner>;
  openExistingSession(agentId: AgentId, cancellation?: Cancellation): Promise<AgentRunner>;
  /** Optional user-facing descendant reopen. Model calls must use the direct-owner method above. */
  openControlledDescendant?(agentId: AgentId, cancellation?: Cancellation): Promise<AgentRunner>;
  /**
   * `false` when child runners cannot queue input for an exact active run (managed worker-backed
   * RPC children have no such route). Hosts then do not advertise `steer_subagent`.
   */
  readonly exactRunQueue?: boolean;
  closeAll(): Promise<void>;
}

export interface PendingApproval {
  readonly id: ApprovalId;
  readonly binding: ApprovalBinding;
  /** Broker-recorded originating run for a child request. */
  readonly childRunId?: RunId;
  readonly description: string;
  readonly createdAt: Timestamp;
  readonly status: "pending";
}

export interface ApprovalResolution {
  readonly id: ApprovalId;
  readonly outcome: "approved" | "denied" | "cancelled" | "stale";
  readonly resolvedAt: Timestamp;
}

export interface ApprovalService {
  /** Persists and emits independently of blocking group completion; resolves on the originating worker. */
  request(binding: ApprovalBinding, description: string, cancellation?: Cancellation): Promise<ApprovalGrant>;
  pendingFor(agentId?: AgentId): Promise<readonly PendingApproval[]>;
  /** Check the actor, binding, cancellation and any recorded child run. A supplied run ID must match the record. */
  resolve(actorId: AgentId, approvalId: ApprovalId, expected: ApprovalBinding, decision: "approve" | "deny", options?: Cancellation & { readonly expectedRunId?: RunId }): Promise<ApprovalResolution>;
  cancelPendingFor(agentId: AgentId): Promise<void>;
  recheckPendingFor(agentId: AgentId, revision: PolicyRevision): Promise<void>;
}

export interface SessionSupervisor {
  isBackgroundRun?(agentId: string, runId: string): Promise<boolean>;
  requireAgent(agentId: AgentId): Promise<AgentRecord>;
  listAgents(rootAgentId: AgentId): Promise<readonly AgentRecord[]>;
  requireIdleChild(parentId: AgentId, childId: AgentId): Promise<AgentRecord>;
  /** Reserve these settled agents in stable ID order, before taking a workspace lock.
   * Revalidate the confirmed snapshot inside action; never await user input or call session mutation methods there. */
  withReviewReservation<T>(agentIds: readonly AgentId[], action: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  parentPermissionCeiling(agentId: AgentId): Promise<PolicySnapshot | undefined>;
  registerRoot(agent: AgentRecord): Promise<void>;
  /** Enforces ownership, level < 3, and inherited capability ceilings. */
  registerGroup(parentId: AgentId, tasks: readonly ChildTask[], mode: SpawnMode, options?: GroupRegistrationOptions): Promise<AgentGroup>;
  requireGroup(groupId: GroupId): Promise<AgentGroup>;
  /** Reserves a starting run; optional notification routing persists for interruption/restart, overriding group mode. */
  createRun(agentId: AgentId, options?: { readonly notifyParent?: boolean }): Promise<AgentRun>;
  setStatus(agentId: AgentId, status: AgentStatus, activity?: string): Promise<void>;
  /** Persists references to an already installed, attenuated central policy. */
  setProfile(agentId: AgentId, profileId: ProfileId, policyRevision: PolicyRevision): Promise<void>;
  /** Binds independent resources before first execution (including a reserved starting run); never changes ownership. */
  bindChildResources(agentId: AgentId, resources: { readonly workingCopyId: WorkingCopyId; readonly policyRevision: PolicyRevision; readonly session?: SessionReference }): Promise<void>;
  recordOutcome(outcome: RunOutcome, options: { notifyParent: boolean }): Promise<void>;
  /** Latest persisted result, including blocking runs and already delivered notifications. */
  latestOutcome?(agentId: AgentId): Promise<RunOutcome | undefined>;
  pendingResults(parentId: AgentId): Promise<readonly PendingResult[]>;
  acknowledgeDelivery(parentId: AgentId, deliveryId: string, piEntryId: EntryId): Promise<void>;
  /** The parent read this exact run's settled result by tool: drop its undelivered notification (persisted). No-op once delivered or for blocking runs. */
  consumeResult?(parentId: AgentId, agentId: AgentId, runId: string): Promise<ConsumeReceipt>;
  /** Roll back exactly the consumeResult attempt that produced this receipt; no-op if that attempt did not create the mark. */
  unconsumeResult?(parentId: AgentId, agentId: AgentId, runId: string, receipt: ConsumeReceipt): Promise<void>;
  withInputLock<T>(agentId: AgentId, action: () => Promise<T>): Promise<T>;
  saveDraft(agentId: AgentId, inputs: readonly QueuedInput[]): Promise<void>;
  /** Append new IDs atomically in input order; identical retries are no-ops and conflicting IDs reject the batch. */
  mergeDraft(agentId: AgentId, items: readonly QueuedInput[]): Promise<void>;
  /** Remove only acknowledged persisted draft IDs; unavailable on restricted worker brokers. */
  acknowledgeDraft?(agentId: AgentId, inputIds: readonly InputId[]): Promise<void>;
  readDraft(agentId: AgentId): Promise<readonly QueuedInput[]>;
  recordInterruption(agentId: AgentId): Promise<void>;
  /** Marks previously active workers interrupted; does not resume or republish automatically. */
  recoverAfterRestart(): Promise<readonly AgentRecord[]>;
}

export interface VisibleThread {
  readonly agentId: AgentId;
  readonly title: string;
  readonly workspaceId: WorkspaceId;
  readonly status: AgentStatus;
}

export interface VisibleMessage {
  readonly entryId: EntryId;
  readonly role: "user" | "assistant";
  readonly text: string;
}

/** Read-only projection of Pi-owned transcripts; excludes tool calls/results and attachment bodies. */
export interface TranscriptIndex {
  findVisibleThreads(receivingId: AgentId, query: string, limit: number): Promise<readonly VisibleThread[]>;
  threadRestriction?(receivingId: AgentId): Promise<string | undefined>;
  requireReadable(receivingId: AgentId, sourceId: AgentId): Promise<void>;
  lastCompletedEntry(receivingId: AgentId, sourceId: AgentId): Promise<EntryId>;
  readVisibleMessagesThrough(receivingId: AgentId, sourceId: AgentId, through: EntryId, maxBytes: number): Promise<{ messages: readonly VisibleMessage[]; truncated: boolean }>;
  /** Same policy checks, but keeps the newest messages through `through`; `truncated` means earlier ones were dropped. */
  readVisibleMessagesTailThrough?(receivingId: AgentId, sourceId: AgentId, through: EntryId, maxBytes: number): Promise<{ messages: readonly VisibleMessage[]; truncated: boolean }>;
}
