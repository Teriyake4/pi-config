import type { AuthorizedOperation, OperationRequest, PolicySnapshot, ResolvedTarget } from "../policy/index.ts";
import type {
  AgentId, BlobReference, Cancellation, FileIdentity, JournalId, LineRange, PolicyRevision, PublishTargetId,
  Revision, RootId, Timestamp, WorkingCopyId, WorkspaceId,
} from "../types.ts";

export class AdmittedLiveCommandError extends Error {
  readonly journalId: string;
  constructor(journalId: string, cause: unknown) {
    super(`Live command promotion did not finish; inspect journal ${journalId}. ${cause instanceof Error ? cause.message : ""}`, { cause });
    this.journalId = journalId;
  }
}

export interface ApprovedRoot {
  readonly id: RootId;
  readonly workspaceId: WorkspaceId;
  readonly publishDirectory: string;
  readonly publishTargetId: PublishTargetId;
}

export interface RootMapping extends ApprovedRoot {
  readonly stagedDirectory: string;
  readonly writable: boolean;
  /** Project-relative path of the original approved root ("" = project root); inherited by child copies. */
  readonly logicalPrefix?: string;
}

export interface WorkingCopy {
  readonly reviewMode?: "live";
  /** Absent for legacy dense live roots and staged copies. */
  readonly liveBacking?: "sparse-v1";
  readonly id: WorkingCopyId;
  readonly agentId: AgentId;
  readonly workspaceId: WorkspaceId;
  readonly kind: "git" | "directory";
  readonly roots: readonly RootMapping[];
  readonly revision: Revision;
  readonly baselineRevision: Revision;
}

export type FileVersion =
  | { readonly kind: "absent" }
  | { readonly kind: "file" | "symlink"; readonly mode: number; readonly sha256: string; readonly sizeBytes: number; readonly linkTarget?: string };

export interface FileImage {
  readonly file: FileIdentity;
  readonly version: FileVersion;
  /** Exact content (or link text), with metadata above; absent entries use null. */
  readonly content: BlobReference | null;
}

export interface ReadableFile {
  readonly file: FileIdentity;
  readonly copyId: WorkingCopyId;
  /** Opaque inode-version token shared by metadata listings and captured reads; not a content digest or permission grant. */
  readonly fingerprint: string;
  readonly sizeBytes: number;
}

export interface FileRead extends ReadableFile {
  readonly text: string;
  readonly range?: LineRange;
  readonly truncated: boolean;
}

export interface PathCompletionOptions {
  /**
   * `"exact"` probes only the named relative path (trailing `/` ignored) in each approved root, without a tree scan;
   * rows come back in root order up to `limit` (use 2 to detect a multi-root collision).
   */
  readonly match?: "name-or-path" | "exact";
  /** `"file"`/`"directory"` drop rows of the other kind before `limit` is applied (e.g. line-range queries). */
  readonly kind?: "file" | "directory";
  /** `"exclude"` drops paths with any dot-prefixed segment before `limit` is applied. */
  readonly hidden?: "exclude";
}
/** Bare-`@` preview request. `cwd` is the host's canonical working directory. */
export interface PreviewReadableFilesOptions {
  readonly cwd: string;
  /** Session activity, most relevant first; checked exactly (bounded), never searched. */
  readonly preferred: readonly { readonly path: string; readonly rootId?: string }[];
  readonly limit: number;
  readonly signal?: AbortSignal;
  /** `"exclude"` drops paths with any dot-prefixed segment (shallow and preferred) before `limit`. */
  readonly hidden?: "exclude";
}
export interface PathCompletion {
  readonly file: FileIdentity;
  readonly display: string;
  readonly directory: boolean;
}

export interface WorkspaceSnapshot {
  readonly id: string;
  readonly copyId: WorkingCopyId;
  readonly revision: Revision;
  /** The active read policy that permitted a sparse checkout capture. */
  readonly policyRevision?: PolicyRevision;
  readonly files: readonly FileImage[];
}

export interface TextHunk {
  readonly id: string;
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  readonly patch: string;
}

export interface HunkDisplayContext {
  readonly hunkId: string;
  /** Captured unchanged lines, including their original terminators. */
  readonly leading: readonly string[];
  readonly trailing: readonly string[];
}

export interface ProposedChange {
  readonly id: string;
  readonly kind: "add" | "delete" | "modify" | "rename";
  readonly before: readonly FileImage[];
  readonly after: readonly FileImage[];
  readonly binary: boolean;
  /** Contributors from accepted descendant drafts; the proposal still belongs to its current copy. */
  readonly contributors?: readonly AgentId[];
  /** Empty for binary files and renames, which only support whole-change selection. */
  readonly hunks: readonly TextHunk[];
  /** Review presentation only; never used to apply edits or determine selection. */
  readonly displayContext?: readonly HunkDisplayContext[];
}

export interface Proposal {
  readonly agentId: AgentId;
  readonly copyId: WorkingCopyId;
  readonly revision: Revision;
  readonly baselineRevision: Revision;
  readonly changes: readonly ProposedChange[];
}

export type ChangeSelection = readonly {
  readonly changeId: string;
  readonly scope: { readonly kind: "whole" } | { readonly kind: "hunks"; readonly hunkIds: readonly string[] };
}[];

export interface SparsePublishPreimage {
  readonly file: FileIdentity;
  readonly parent: { readonly dev: string; readonly ino: string };
  readonly fingerprint: string;
  /** The outgoing inode from the descriptor that supplied the expected bytes; absent paths have none. */
  readonly identity?: { readonly dev: string; readonly ino: string };
}

export interface LiveHunkSnapshot {
  readonly content: string;
  readonly expected: FileImage;
  readonly parent: { readonly dev: string; readonly ino: string };
  readonly sparseOutgoing?: SparsePublishPreimage;
}

export type LiveReviewIntent =
  | { readonly kind: "decision"; readonly keep: ChangeSelection; readonly reject: ChangeSelection }
  | { readonly kind: "snippet"; readonly changeId: string; readonly hunkId: string; readonly snapshot: LiveHunkSnapshot; readonly content: BlobReference }
  | { readonly kind: "undo"; readonly journalId: JournalId };

export interface LiveReviewLineEdit { readonly start: number; readonly end: number; readonly lines: readonly string[] }

export interface LiveReviewImages {
  readonly parents: readonly LiveHunkSnapshot["parent"][];
  readonly baselineBefore: readonly FileImage[];
  readonly baselineAfter: readonly FileImage[];
  readonly ownedBefore: readonly FileImage[];
  readonly ownedAfter: readonly FileImage[];
  /** Owned image with just the kept hunks removed, used to validate Undo Keep. */
  readonly withoutKept: readonly FileImage[];
  /** Inverse edits in the respective post-decision owned or baseline coordinates. */
  readonly inverse?: readonly (Readonly<{
    baseline: readonly LiveReviewLineEdit[];
    keep: readonly LiveReviewLineEdit[];
    reject: readonly LiveReviewLineEdit[];
  }> | null)[];
}

export interface PublishPlan {
  readonly agentId: AgentId;
  readonly targetId: PublishTargetId;
  readonly copyId: WorkingCopyId;
  readonly proposalRevision: Revision;
  readonly policyRevision: string;
  readonly kind: "accept" | "undo" | "yolo" | "child-merge" | "reject" | "live-apply" | "live-review";
  readonly liveReview?: { readonly intent: LiveReviewIntent; readonly images: LiveReviewImages };
  /** Exact sparse publish preimages, in the same order as expected/writes. Legacy plans omit this receipt. */
  readonly sparseOutgoing?: { readonly schemaVersion: 1; readonly rows: readonly SparsePublishPreimage[] };
  readonly selection?: ChangeSelection;
  readonly undoOf?: JournalId;
  readonly expected: readonly FileImage[];
  readonly writes: readonly FileImage[];
}

export interface PublishPolicyRevisionBinding {
  readonly agentId: AgentId;
  readonly copyId: WorkingCopyId;
  readonly revision: string;
}

/** Durable explicit recovery consent for exactly the original policy semantics and plan. */
export interface PublishPolicyReauthorization {
  readonly id: string;
  readonly authorizedAt: Timestamp;
  readonly semanticFingerprint: string;
  readonly planFingerprint: string;
  readonly preflightFingerprint: string;
  readonly previous: readonly PublishPolicyRevisionBinding[];
  readonly revisions: readonly PublishPolicyRevisionBinding[];
}

export interface PublishTransaction {
  readonly id: JournalId;
  readonly plan: PublishPlan;
  readonly status: "pending" | "applied" | "recovery-required" | "rolled-back";
  readonly appliedPaths: readonly FileIdentity[];
  readonly createdAt: Timestamp;
  readonly policyReauthorizations?: readonly PublishPolicyReauthorization[];
  /** Recovery status details, derived from the journal rather than the publish plan. */
  readonly recoveryReason?: string;
  readonly recoveryMetadataOnly?: true;
}

export interface PublishJournal {
  recordPending(plan: PublishPlan, signal?: AbortSignal): Promise<PublishTransaction>;
  latestAppliedPublication?(agentId: AgentId): Promise<PublishTransaction | undefined>;
  latestLiveDecision?(agentId: AgentId): Promise<PublishTransaction | undefined>;
  requireAppliedEntry(agentId: AgentId, journalId: JournalId): Promise<PublishTransaction>;
  recordProgress(journalId: JournalId, appliedPaths: readonly FileIdentity[]): Promise<void>;
  /** Cancellation prevents automatic abandonment, not the durable recovery mark. */
  requireRecovery(journalId: JournalId, reason: string, cancellation?: Cancellation): Promise<void>;
  listIncomplete(agentId: AgentId): Promise<readonly PublishTransaction[]>;
  /** Transactionally commits metadata and the review baseline; undo also rebases staged state. */
  commitAndUpdateReviewBaseline(agentId: AgentId, journalId: JournalId, options: { rebaseStagedDraft: boolean; signal?: AbortSignal }): Promise<void>;
}

export interface CommandMount {
  readonly hostPath: string;
  readonly guestPath: string;
  readonly writable: boolean;
  /** Project-relative logical path of the mount root, used to apply slash deny patterns. */
  readonly logicalPrefix?: string;
}

export interface CommandScopeOptions {
  readonly privateView?: boolean;
  /** Trusted native caller can demand a verified read-only view for sparse roots. */
  readonly sparseReadOnly?: boolean;
}

/** The broker could not remove a command view; do not expose its path or underlying error. */
export class LiveCommandViewCleanupError extends Error {
  constructor(cause: unknown) { super("Could not remove the private command view.", { cause }); }
}

/** Broker-issued invocation resource, not part of the command request or tool schema. */
export interface SparseLiveCommandView {
  readonly directory: string;
  readonly logicalPrefix: string;
  revalidate(): Promise<void>;
  dispose(): Promise<void>;
}

export type PrepareSparseLiveCommand = (authorization: AuthorizedOperation, signal?: AbortSignal) => Promise<SparseLiveCommandView>;

export interface CommandRequest {
  readonly id: string;
  readonly agentId: AgentId;
  readonly copyId: WorkingCopyId;
  readonly command: string;
  readonly cwd: string;
  readonly mounts: readonly CommandMount[];
  readonly env: Readonly<Record<string, string>>;
  readonly network: "off" | "approved";
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
}

export interface CommandResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
  readonly termination: "exited" | "cancelled" | "timed-out";
}

/** The trusted broker constructs mounts/env; never fall back to a host shell. */
export interface CommandBackend {
  probe(): Promise<{ available: boolean; reason?: string }>;
  run(request: CommandRequest, cancellation?: Cancellation): Promise<CommandResult>;
  cancelFor(agentId: AgentId): Promise<void>;
}

export interface WorkspaceReadOptions extends Cancellation {
  readonly maxBytes: number;
  /** Optional hard cap on source bytes captured before decoding. */
  readonly maxSourceBytes?: number;
  readonly range?: LineRange;
  readonly copyId?: WorkingCopyId;
  /** Original broker-issued object; never clone. Single workspace execution. */
  readonly authorization?: AuthorizedOperation;
  /** Read only when both the creation ceiling and the current policy decide "allow".
   * Never requests or consumes an approval and is incompatible with `authorization`; prompt/deny reject without reading. */
  readonly allowOnly?: boolean;
}
export interface WorkspaceListOptions extends Cancellation {
  /** Original exact list/search proof; scopes metadata traversal, not child file contents. */
  readonly authorization?: AuthorizedOperation;
}

export interface ChildCopyOptions {
  readonly requireDetachedGit?: boolean;
  /** Cancels child copy preparation before the group owns the copy. */
  readonly signal?: AbortSignal;
}

export interface WorkspaceService {
  /** Persisted workspace capability ceiling captured when its copy was approved. */
  policyFor(agentId: AgentId): Promise<PolicySnapshot>;
  currentWorkingCopy(agentId: AgentId): Promise<WorkingCopy>;
  /** Metadata-only owned copy id (pins the roots and checks checkout/Git registration); never scans files or computes a revision. */
  currentWorkingCopyId?(agentId: AgentId): Promise<WorkingCopyId>;
  /** Metadata-only owned copy (same checks as currentWorkingCopyId); no file scan, no revision. */
  currentWorkingCopyMetadata?(agentId: AgentId): Promise<Omit<WorkingCopy, "revision">>;
  /** An optional broker-owned ceiling seeds the private baseline without granting it to the agent. */
  createRootCopy(agentId: AgentId, roots: readonly ApprovedRoot[], policy: PolicySnapshot, reviewMode?: "live", creationCeiling?: PolicySnapshot): Promise<WorkingCopy>;
  /** Explicit, allow-only capture; sparse live roots read the checkout, not the root stage. */
  snapshotPermittedState(agentId: AgentId, cancellation?: Cancellation): Promise<WorkspaceSnapshot>;
  /** Optional cheap, read-only strict eligibility check, run before group snapshot capture/staging. */
  preflightDetachedGit?(agentId: AgentId, base?: WorkspaceSnapshot, signal?: AbortSignal): Promise<void>;
  /** Trusted rollback after proving the generated child is unregistered. If the copy handle was lost,
   * resolve it only through that child's broker binding or cleanup custody and expected parent copy.
   * A failed deletion can be retried through this port. Git stages remain parked. */
  discardUnregisteredChildCopy?(agentId: AgentId, target: WorkingCopyId | { readonly parentCopyId: WorkingCopyId }): Promise<void>;
  /** `requireDetachedGit` requires verified private Git lineage for staged parents; sparse live parents may activate it
   * on demand only from a current, snapshot-matching committed checkout, with no directory fallback. It never mutates
   * the approved checkout's Git metadata, checks out there, or commits. Omitted keeps the ordinary directory/managed behavior. */
  createChildCopy(agentId: AgentId, base: WorkspaceSnapshot, policy: PolicySnapshot, options?: ChildCopyOptions): Promise<WorkingCopy>;
  resolveTarget(request: OperationRequest, policy: PolicySnapshot): Promise<ResolvedTarget>;
  readAllowedFile(agentId: AgentId, file: FileIdentity, options: WorkspaceReadOptions): Promise<FileRead>;
  listReadableFiles(agentId: AgentId, copyId: WorkingCopyId, options?: WorkspaceListOptions): Promise<readonly ReadableFile[]>;
  /**
   * Bounded, policy-filtered suggestions only; implementations must not prompt. The default keeps legacy prefix matching.
   * Folder rows appear only when the folder itself is readable, not merely traversable toward a permitted child.
   */
  completeReadablePaths(agentId: AgentId, query: string, limit: number, options?: PathCompletionOptions): Promise<readonly PathCompletion[]>;
  /**
   * Optional metadata-only preview for the one approved root whose publish directory is `cwd`
   * (none or ambiguous: empty). Rows are readable top-level files and folders plus exact preferred
   * files: preferred top-level first, then other top-level entries, then nested preferred files.
   * Folders are listed from the pinned no-follow walk without descent and are readable themselves
   * (not merely traversable). No prompts, contents or other roots.
   */
  previewReadableFiles?(agentId: AgentId, options: PreviewReadableFilesOptions): Promise<readonly PathCompletion[]>;
  /** Exact current-copy validation; checks directory identity/policy without returning children or contents. */
  validateReadableDirectory?(agentId: AgentId, file: FileIdentity, copyId: WorkingCopyId): Promise<void>;
  /** Broker-only exact preimage metadata, bound to the original write proof without consuming it. */
  writeBeforeImage?(authorization: AuthorizedOperation, cancellation?: Cancellation): Promise<FileVersion>;
  writeStaged(authorization: AuthorizedOperation, image: FileImage, cancellation?: Cancellation): Promise<void>;
  proposal(agentId: AgentId): Promise<Proposal>;
  /** Accepts this copy's own snapshots or the exact parent snapshot bound at child creation. */
  diffFromBase(agentId: AgentId, base: WorkspaceSnapshot): Promise<Proposal>;
  preparePublish(agentId: AgentId, proposalRevision: Revision, selection: ChangeSelection, kind: PublishPlan["kind"]): Promise<PublishPlan>;
  prepareReject?(agentId: AgentId, revision: Revision, selection: ChangeSelection): Promise<PublishPlan>;
  readLiveHunk?(agentId: AgentId, revision: Revision, changeId: string, hunkId: string): Promise<LiveHunkSnapshot>;
  prepareLiveHunkEdit?(agentId: AgentId, revision: Revision, changeId: string, hunkId: string, snapshot: LiveHunkSnapshot, content: string): Promise<PublishPlan | undefined>;
  prepareLiveDecision?(agentId: AgentId, revision: Revision, keep: ChangeSelection, reject: ChangeSelection): Promise<PublishPlan>;
  prepareLiveDecisionUndo?(agentId: AgentId, journalId: JournalId): Promise<PublishPlan>;
  prepareUndo(agentId: AgentId, journalId: JournalId): Promise<PublishPlan>;
  readPublishTargets(agentId: AgentId, files: readonly FileIdentity[]): Promise<readonly FileImage[]>;
  withPublishLock<T>(targetId: PublishTargetId, action: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  /** Rechecks policy, identities and versions before each write; journals partial failures. */
  applyOrRecover(transaction: PublishTransaction, cancellation?: Cancellation): Promise<void>;
  /** Optional same-lifetime explicit forward recovery. Never retry publication automatically. */
  recover?(agentId: AgentId, journalId: JournalId, cancellation?: Cancellation): Promise<PublishTransaction>;
  /** Sparse scope has an authorization-only cwd anchor and no runnable mounts. */
  commandScope(agentId: AgentId, policy: PolicySnapshot, options?: CommandScopeOptions): Promise<Pick<CommandRequest, "cwd" | "mounts" | "env">>;
  /** Only an original sparse command proof can seed this private read-only view. No publication. */
  prepareSparseLiveCommand?: PrepareSparseLiveCommand;
  /** Broker-only port. Complete follows verified teardown; cancellation can prevent durable
   * admission, but cannot interrupt promotion after admission. Await completion before disposal. */
  prepareLiveCommand?(agentId: AgentId, copyId: WorkingCopyId, policyRevision: PolicySnapshot["revision"], signal?: AbortSignal): Promise<{
    readonly cwd: string;
    readonly mounts: readonly CommandMount[];
    complete(signal?: AbortSignal): Promise<void>;
    dispose(): Promise<void>;
  }>;
}
