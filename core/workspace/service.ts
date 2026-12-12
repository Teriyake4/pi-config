import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, mkdirSync, openSync, readSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";



import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { EventChannel } from "../events.ts";
import type { HarnessEvents } from "../runtime/index.ts";
import type { AuthorizedOperation, OperationRequest, PolicyService, PolicySnapshot, ResolvedTarget, RootRule } from "../policy/index.ts";
import { isPolicyAttenuated, ruleEffect, validatePolicy } from "../policy/rules.ts";
import type { AgentId, Cancellation, FileIdentity, JsonObject } from "../types.ts";
import { openAtomicJsonStore } from "../store/atomic-json.ts";
import type { AtomicJsonStore } from "../store/atomic-json.ts";
import { openBlobStore } from "../store/blobs.ts";
import type { BlobStore } from "../store/blobs.ts";
import { assertDirectory, assertPrivatePin, ensurePrivateDirectory, inside, isCode, pinDirectory, readPinnedFile, withFileLock } from "../store/files.ts";
import { AtomicMutationConflictError, inspectMutationEvidence, mutateFile, mutationWasStarted } from "../store/mutations.ts";
import type { ExpectedContent, MutationAdmission } from "../store/mutations.ts";
import { nativeSafety } from "../../native/index.ts";
import type { DirectoryPin, NativeEntry } from "../../native/index.ts";
import { AdmittedLiveCommandError, LiveCommandViewCleanupError } from "./index.ts";
import { canonicalCommandTempBase } from "../execution/command-temp.ts";
import type {
  ApprovedRoot, ChangeSelection, ChildCopyOptions, CommandRequest, CommandScopeOptions, FileImage, FileRead, LiveHunkSnapshot, LiveReviewImages, LiveReviewIntent, PathCompletion, PathCompletionOptions, PreviewReadableFilesOptions, Proposal, ProposedChange, SparseLiveCommandView,
  FileVersion, PublishJournal, PublishPlan, PublishPolicyRevisionBinding, PublishTransaction, ReadableFile, RootMapping, SparsePublishPreimage, WorkingCopy,
  WorkspaceListOptions, WorkspaceReadOptions, WorkspaceService, WorkspaceSnapshot,
} from "./index.ts";
import { applyEdits, applyExactReplacements, hash, lines, mergeText, projectReviewEdit, text, textChanges, type LineEdit } from "./diff.ts";
import { assertSameGitCheckoutBinding, bindGitCheckout, captureGitIgnoreSnapshot, checkoutMarker, createGitWorkspaceAdapter, validateGitObjectLayout } from "./git.ts";
import { captureLiveFiles, seedLiveCommandView } from "./live-command.ts";
import { policyPermissions, publicationPoliciesMatch, publicationPolicyFingerprint, publicationPolicyRevisions, publicationRuleModel } from "./recovery-policy.ts";
import type { PublicationPolicyReceipt, PublicationPolicyScope } from "./recovery-policy.ts";
import type { GitCheckoutBinding, GitProcess, GitWorkspaceAdapter, ManagedGitAdapter } from "./git.ts";
import { createEnumerationBudget, enumerate, fileKey, hasRestrictiveAlias, protectedRelative, readSource, sourceEntry, sourceTarget, safeRelative, WorkingCopyNotFoundError, WorkspaceBudgetError, WorkspaceConflictError, WorkspaceError, WorkspacePermissionError } from "./paths.ts";
import { denyCoversWholeMount, denyListMessage, type SandboxSettings } from "../policy/deny-list.ts";

export interface WorkspacePermissionCheck {
  readonly agentId: string;
  readonly operation: "read" | "list" | "write" | "publish";
  readonly file: FileIdentity;
  readonly copyId: string;
  readonly area: "staged" | "publish";
  readonly policy: PolicySnapshot;
  readonly decision: "allow" | "prompt";
}

export interface WorkspaceServicesOptions {
  readonly protectedPaths?: readonly string[];
  /** Runtime-scoped hard deny list; omitted means built-in defaults. */
  readonly sandboxSettings?: SandboxSettings;
  readonly projectDirectory: string;
  readonly privateDirectory?: string;
  /** Trusted opt-in for the dedicated transcriptless workspace owner. */
  readonly receiptRecoveryOwner?: AgentId;
  /** Trusted opt-in for newly created live roots only; never migrates existing copies. */
  readonly sparseLiveRoots?: boolean;
  readonly policyResolver: (agentId: AgentId) => Promise<PolicySnapshot>;
  /** Optional install-lock fence for the synchronous legacy rollback metadata exchange. */
  readonly withCurrentPolicyRevisions?: NonNullable<PolicyService["withCurrentRevisions"]>;
  /** Additional restriction only; cannot approve prompt or override deny/protected paths. */
  readonly checkPermission?: (check: WorkspacePermissionCheck) => Promise<void>;
  /** Mandatory for supplied proofs. Must check original issuance, exact request and current policy/target. */
  readonly revalidateAuthorization?: (authorization: AuthorizedOperation) => Promise<void>;
  /** Central route for direct prompt reads (e.g. attachments), consuming one approval. */
  readonly authorizeOperation?: (request: OperationRequest, cancellation?: Cancellation) => Promise<AuthorizedOperation>;
  readonly events?: Pick<EventChannel<HarnessEvents>, "publish">;
  readonly onObserverError?: (error: unknown) => void;
  readonly blobs?: BlobStore;
  readonly maxFileBytes?: number;
  readonly lockTimeoutMs?: number;
  /** Overrides the built-in private detached-worktree adapter; legacy void prepare hooks remain supported. */
  readonly gitAdapter?: GitWorkspaceAdapter;
  /** Trusted process seam for offline tests; never pass model commands or arguments. */
  readonly gitProcess?: GitProcess;
  readonly gitExecutable?: string;
  readonly maxGitObjectBytes?: number;
  readonly maxGitObjectFiles?: number;
  readonly resolveThreadTarget?: (request: OperationRequest, policy: PolicySnapshot) => Promise<ResolvedTarget>;
  readonly fault?: (context: { point: "after-policy-reauthorization" | "before-publish-write" | "after-publish-preflight" | "after-publish-exchange" | "after-publish-write" | "after-progress" | "before-command-admission" | "before-directory-install" | "after-directory-install" | "before-directory-park" | "after-directory-park" | "before-stage-rebase" | "after-stage-preflight" | "after-stage-exchange" | "after-stage-rebase"; journalId: string; file: FileIdentity; index: number }) => Promise<void>;
}

export interface WorkspaceServices {
  readonly workspace: WorkspaceService;
  readonly journal: PublishJournal;
  readonly blobs: BlobStore;
  readonly privateDirectory: string;
  /** Built-in registration inspection/explicit quiescent GC; absent with a custom legacy adapter. */
  readonly git?: ManagedGitAdapter;
  publish(plan: PublishPlan): Promise<PublishTransaction>;
  recover(agentId: AgentId, journalId: string, cancellation?: Cancellation): Promise<PublishTransaction>;
  recoverFromReceipt?(confirmed: PublishTransaction, cancellation?: Cancellation): Promise<PublishTransaction>;
  recoveryDetails(agentId: AgentId, journalId: string): Promise<readonly WorkspaceRecovery[]>;
  close(): Promise<void>;
}

interface RootIdentities { staged: { dev: string; ino: string }; publish: { dev: string; ino: string } }
export interface WorkspaceRecovery {
  readonly file: FileIdentity;
  readonly area: "staged" | "publish";
  readonly operationDirectory: string;
  readonly retained: readonly { name: string; kind: string; image?: FileImage }[];
}
interface CopyRecord { copy: WorkingCopy; baseline: FileImage[]; policy: PolicySnapshot; identities: Record<string, RootIdentities>; parentCopyId?: string; parentSnapshotId?: string; childStageIdentity?: RootIdentities["staged"]; childSeedEvidence?: { depot: ChildCleanup["depot"] }; liveImages?: Record<string, FileImage>; sparseParents?: Record<string, RootIdentities["publish"]>; sparseCreatedFiles?: Record<string, string | null>; ownedDirectories?: Record<string, DirectoryIntent>; checkoutMarkers?: Record<string, string>; contributors?: Record<string, AgentId[]>; gitRegistrations?: Record<string, string> }
interface DirectoryIntent {
  file: FileIdentity;
  donor: string;
  identity: RootIdentities["publish"];
  parent: RootIdentities["publish"];
}
interface MissingParentProof {
  ancestor: string;
  identity: RootIdentities["publish"];
  components: string[];
}
interface SparseParentRebind {
  rejectId: string;
  previous: RootIdentities["publish"];
  parkingFingerprint: string;
}
interface WriteCapture { before: FileImage; outgoing?: SparsePublishPreimage; missingParent?: MissingParentProof; rebindParent?: SparseParentRebind }
const parentPath = (path: string): string => dirname(path) === "." ? "" : dirname(path);
const inodeIdentity = (value: unknown): value is RootIdentities["publish"] => !!value && typeof value === "object" &&
  "dev" in value && typeof value.dev === "string" && /^\d+$/u.test(value.dev) &&
  "ino" in value && typeof value.ino === "string" && /^\d+$/u.test(value.ino);
const sameInode = (a: RootIdentities["publish"] | undefined, b: RootIdentities["publish"]): boolean => a?.dev === b.dev && a.ino === b.ino;
interface StaleLiveIntentRollback {
  readonly signal?: AbortSignal | undefined;
  readonly ownerRecovery?: { readonly policy: PolicySnapshot | undefined };
}

interface JournalRecord {
  transaction: PublishTransaction;
  baselineRevision: string;
  stageBefore: FileImage[];
  stageAfter: FileImage[];
  rebasedPaths: FileIdentity[];
  recoveries?: WorkspaceRecovery[];
  policyReceipt?: PublicationPolicyReceipt;
  reason?: string;
  appliedOrder?: number;
  liveKeptBefore?: FileImage[];
  liveParents?: RootIdentities["publish"][];
  sparseWrite?: { firstTouch: boolean; preimage: string; refreshBaseline?: true; rebindParent?: SparseParentRebind };
  sparseIntent?: { schemaVersion: 1; fingerprint: string };
  parkingFingerprint?: string;
  missingParent?: MissingParentProof;
  commandAncestors?: { file: FileIdentity; identity: RootIdentities["publish"] }[];
  directories?: DirectoryIntent[];
  installedDirectories?: string[];
  cleanupDirectories?: DirectoryIntent[];
  parkedDirectories?: string[];
}
interface ChildCleanupAllocation {
  stage: RootIdentities["staged"];
  roots: Record<string, RootIdentities["staged"]>;
}
interface ChildCleanup extends ChildCleanupAllocation {
  agentId: AgentId;
  parentCopyId: string;
  depot: RootIdentities["staged"];
  phase: "staged" | "seeding" | "blocked" | "emptying" | "quarantined" | "parked" | "isolated" | "empty" | "retained-over-budget";
  retention?: { reason: string; stage: string; depot: string };
  requiresGitCheck?: true;
}
interface ChildSeedVersion { sha256: string; mode: number; sizeBytes: number }
type ChildSeedEntry = RootIdentities["staged"] & { kind: "directory"; ctime?: never; version?: never } |
  RootIdentities["staged"] & { kind: "file"; ctime: string; version: ChildSeedVersion };
const childCopyId = /^copy-[a-f0-9-]{36}$/u;
const childRootName = /^[a-f0-9]{64}$/u;
const jsonObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const CHILD_CLEANUP_ROOT_LIMIT = 64;
function validChildCleanup(id: string, value: unknown): boolean {
  return childCopyId.test(id) && jsonObject(value) && typeof value.agentId === "string" && typeof value.parentCopyId === "string" &&
    inodeIdentity(value.stage) && inodeIdentity(value.depot) && jsonObject(value.roots) &&
    Object.entries(value.roots).every(([name, identity]) => childRootName.test(name) && inodeIdentity(identity)) &&
    typeof value.phase === "string" && ["staged", "seeding", "blocked", "emptying", "quarantined", "parked", "isolated", "empty", "retained-over-budget"].includes(value.phase) &&
    (value.requiresGitCheck === undefined || value.requiresGitCheck === true) &&
    (value.retention === undefined || (jsonObject(value.retention) && typeof value.retention.reason === "string" &&
      typeof value.retention.stage === "string" && typeof value.retention.depot === "string"));
}
interface Database {
  version: 1;
  agents: Record<string, string>;
  copies: Record<string, CopyRecord>;
  snapshots: Record<string, WorkspaceSnapshot>;
  journals: Record<string, JournalRecord>;
  childCleanups?: Record<string, ChildCleanup>;
}

// Issued objects cannot cross processes; sharing this deny-set also prevents replay across reopened backend handles.
const executedAuthorizations = new WeakSet<AuthorizedOperation>();
const absent = (file: FileIdentity): FileImage => ({ file, version: { kind: "absent" }, content: null });
const same = (a: FileImage, b: FileImage): boolean => fileKey(a.file) === fileKey(b.file) && hash(a.version) === hash(b.version);
const ordered = (images: readonly FileImage[]): FileImage[] => [...images].sort((a, b) => fileKey(a.file).localeCompare(fileKey(b.file), "en"));
const prefixMatches = (prefix: string, path: string): boolean => prefix === "" || prefix === path || path.startsWith(`${prefix}/`);

/** Shared list/read version; read metadata comes from the same fd as its validated bytes. */
const readableFingerprint = (entry: NativeEntry): string => {
  if (entry.kind !== "file" || !entry.dev || !entry.ino || !entry.mtime || !entry.ctime || entry.nlink !== 1 ||
      !Number.isSafeInteger(entry.size) || !Number.isInteger(entry.mode) || !Number.isInteger(entry.uid) || !Number.isInteger(entry.gid)) throw new WorkspaceError("Incomplete regular-file identity.");
  return hash({ schema: "readable-file-v1", kind: entry.kind, dev: entry.dev, ino: entry.ino, mode: entry.mode,
    uid: entry.uid, gid: entry.gid, nlink: entry.nlink, size: entry.size, mtime: entry.mtime, ctime: entry.ctime });
};

const decision = (rules: readonly RootRule[], file: FileIdentity): RootRule["effect"] => ruleEffect(rules, file.rootId, file.path);

export async function createWorkspaceServices(options: WorkspaceServicesOptions): Promise<WorkspaceServices> {
  if (!isAbsolute(options.projectDirectory)) throw new WorkspaceError("Project directory must be absolute.");
  const project = resolve(options.projectDirectory);
  await assertDirectory(project);
  const privateDirectory = await ensurePrivateDirectory(project, options.privateDirectory ?? join(project, ".harness"));
  await ensurePrivateDirectory(project, join(privateDirectory, "native-operations"));
  const directory = await ensurePrivateDirectory(project, join(privateDirectory, "workspace"));
  const copiesDirectory = await ensurePrivateDirectory(project, join(directory, "copies"));
  const blobs = options.blobs ?? await openBlobStore({ projectDirectory: project, directory: join(privateDirectory, "blobs"), ...(options.maxFileBytes === undefined ? {} : { maxBytes: options.maxFileBytes }) });
  const store = await openAtomicJsonStore<JsonObject>({
    projectDirectory: project, directory, name: "workspace.json",
    initialValue: { version: 1, agents: {}, copies: {}, snapshots: {}, journals: {} },
    ...(options.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: options.lockTimeoutMs }),
    validate(value) {
      if (typeof value !== "object" || value === null || Array.isArray(value)) throw new WorkspaceError("Invalid workspace database.");
      const data = value as Record<string, unknown>;
      if (data.version !== 1 || ["agents", "copies", "snapshots", "journals"].some((key) => !jsonObject(data[key])) ||
          (data.childCleanups !== undefined && (!jsonObject(data.childCleanups) || !Object.entries(data.childCleanups).every(([id, value]) => validChildCleanup(id, value))))) {
        throw new WorkspaceError("Unsupported or corrupt workspace database.");
      }
    },
  });
  let git: ManagedGitAdapter | undefined;
  try {
    if (!options.gitAdapter) git = await createGitWorkspaceAdapter({ projectDirectory: project, privateDirectory: join(privateDirectory, "git"), copiesDirectory,
      ...(options.gitProcess ? { process: options.gitProcess } : {}), ...(options.gitExecutable ? { executable: options.gitExecutable } : {}),
      ...(options.maxGitObjectBytes === undefined ? {} : { maxObjectBytes: options.maxGitObjectBytes }),
      ...(options.maxGitObjectFiles === undefined ? {} : { maxObjectFiles: options.maxGitObjectFiles }),
      ...(options.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: options.lockTimeoutMs }),
    });
  } catch (error) { await store.close(); throw error; }
  const backend = new Backend(options, project, privateDirectory, directory, copiesDirectory, store, blobs, git);
  return {
    workspace: backend.workspace, journal: backend.journal, blobs, privateDirectory, ...(git ? { git } : {}),
    publish: (plan) => backend.publish(plan),
    recover: (agentId, journalId, cancellation) => backend.recover(agentId, journalId, cancellation),
    ...(options.receiptRecoveryOwner ? { recoverFromReceipt: (confirmed: PublishTransaction, cancellation?: Cancellation) =>
      backend.recover(confirmed.plan.agentId, confirmed.id, cancellation, confirmed) } : {}),
    recoveryDetails: (agentId, journalId) => backend.recoveryDetails(agentId, journalId),
    close: async () => { await Promise.all([store.close(), git?.close()]); },
  };
}

/** True when any workspace-relative segment is dot-prefixed (`.env`, `a/.git/x`); `foo.bar` is visible. */
const hiddenPath = (path: string): boolean => path.split("/").some((part) => part.startsWith("."));

const LIST_ENUMERATION_BUDGET = { entries: 100_000, depth: 64, inspections: 100_000 };
const PREVIEW_ENUMERATION_BUDGET = { entries: 4_096, depth: 64, inspections: 4_096 };

class Backend {
  readonly workspace: WorkspaceService;
  readonly journal: PublishJournal;
  private readonly freshLiveIntents = new Set<string>();
  private readonly maximum: number;
  private readonly options: WorkspaceServicesOptions;
  private readonly project: string;
  private readonly privateDirectory: string;
  private readonly directory: string;
  private readonly copiesDirectory: string;
  private readonly store: AtomicJsonStore<JsonObject>;
  private readonly blobs: BlobStore;
  private readonly consumedAuthorizations = executedAuthorizations;
  private readonly git: ManagedGitAdapter | undefined;

  constructor(
    options: WorkspaceServicesOptions,
    project: string,
    privateDirectory: string,
    directory: string,
    copiesDirectory: string,
    store: AtomicJsonStore<JsonObject>,
    blobs: BlobStore,
    git: ManagedGitAdapter | undefined,
  ) {
    this.options = options;
    this.project = project;
    this.privateDirectory = privateDirectory;
    this.directory = directory;
    this.copiesDirectory = copiesDirectory;
    this.store = store;
    this.blobs = blobs;
    this.git = git;
    this.maximum = options.maxFileBytes ?? 128 * 1024 * 1024;
    this.workspace = {
      policyFor: async (id) => structuredClone((await this.record(id)).policy),
      currentWorkingCopy: (id) => this.current(id),
      currentWorkingCopyId: async (id) => (await this.metadataRecord(id)).copy.id,
      currentWorkingCopyMetadata: (id) => this.copyMetadata(id),
      createRootCopy: (id, roots, policy, mode, creationCeiling) => this.createRoot(id, roots, policy, mode, creationCeiling),
      snapshotPermittedState: (id, cancellation) => this.snapshot(id, cancellation),
      preflightDetachedGit: async (id, base, signal) => { await this.preflightDetachedGit(id, base, signal); },
      discardUnregisteredChildCopy: (id, copyId) => this.discardUnregisteredChildCopy(id, copyId),
      createChildCopy: (id, base, policy, options) => this.createChild(id, base, policy, options),
      resolveTarget: (request, policy) => this.resolveTarget(request, policy),
      readAllowedFile: (id, file, options) => this.readFile(id, file, options),
      listReadableFiles: (id, copyId, cancellation) => this.list(id, copyId, cancellation),
      completeReadablePaths: (id, query, limit, options) => this.complete(id, query, limit, options),
      previewReadableFiles: (id, options) => this.preview(id, options),
      validateReadableDirectory: (id, file, copyId) => this.validateDirectory(id, file, copyId),
      writeBeforeImage: (authorization, cancellation) => this.writeBeforeImage(authorization, cancellation),
      writeStaged: (authorization, image, cancellation) => this.writeStaged(authorization, image, cancellation),
      proposal: (id) => this.proposal(id),
      diffFromBase: (id, base) => this.diffFromBase(id, base),
      preparePublish: (id, revision, selection, kind) => this.prepare(id, revision, selection, kind),
      prepareReject: (id, revision, selection) => this.prepareReject(id, revision, selection),
      readLiveHunk: (id, revision, changeId, hunkId) => this.readLiveHunk(id, revision, changeId, hunkId),
      prepareLiveHunkEdit: async (id, revision, changeId, hunkId, snapshot, content) => {
        const bytes = Buffer.from(content);
        if (text(bytes) !== content) throw new WorkspaceError("The replacement must be UTF-8 text.");
        return this.prepareLiveReview(id, revision, { kind: "snippet", changeId, hunkId, snapshot, content: await this.blobs.put(bytes) });
      },
      prepareLiveDecision: async (id, revision, keep, reject) => (await this.prepareLiveReview(id, revision, { kind: "decision", keep, reject }))!,
      prepareLiveDecisionUndo: async (id, journalId) => (await this.prepareLiveReview(id, (await this.proposal(id)).revision, { kind: "undo", journalId }))!,
      prepareUndo: (id, journalId) => this.prepareUndo(id, journalId),
      readPublishTargets: (id, files) => this.readTargets(id, files),
      withPublishLock: (_targetId, action, signal) => this.publishLock(action, signal),
      applyOrRecover: (transaction, cancellation) => this.apply(transaction, cancellation),
      commandScope: (id, policy, options) => this.commandScope(id, policy, options),
      prepareSparseLiveCommand: (authorization, signal) => this.prepareSparseLiveCommand(authorization, signal),
      prepareLiveCommand: (id, copyId, revision, signal) => this.prepareLiveCommand(id, copyId, revision, signal),
    };
    this.journal = {
      recordPending: (plan, signal) => this.recordPending(plan, signal),
      latestAppliedPublication: (id) => this.latestAppliedPublication(id),
      latestLiveDecision: (id) => this.latestLiveDecision(id),
      requireAppliedEntry: (id, journalId) => this.appliedEntry(id, journalId),
      recordProgress: async (id, paths) => {
              const entry = await this.journalRecord(id);
              if ((await this.record(entry.transaction.plan.agentId, entry.transaction.plan.copyId)).copy.reviewMode === "live") {
                throw new WorkspacePermissionError("Only the live journal writer may attest replacement progress.");
              }
              return this.recordProgress(id, paths);
            },
      requireRecovery: (id, reason, cancellation) => this.publishLock(async () => {
        const signal = cancellation?.signal;
        if (this.freshLiveIntents.delete(id) && !signal?.aborted) {
          const entry = await this.journalRecord(id);
          const { agentId, copyId } = entry.transaction.plan;
          const abandoned = await this.record(agentId, copyId)
            .then(record => this.abandonUntouchedLiveIntent(entry, record, reason, { signal })).catch(() => false);
          if (abandoned) return;
        }
        await this.markRecovery(id, reason);
      }),
      listIncomplete: async (id) => Object.values((await this.database()).journals).filter((record) => record.transaction.plan.agentId === id && ["pending", "recovery-required"].includes(record.transaction.status)).map(record => this.recoveryTransaction(record)),
      commitAndUpdateReviewBaseline: (id, journalId, flags) => this.commit(id, journalId, flags),
    };
  }

  private captureIdentities(roots: readonly RootMapping[], approved?: ReadonlyMap<string, RootIdentities["publish"]>): Record<string, RootIdentities> {
    const native = nativeSafety();
    return Object.fromEntries(roots.map((root) => {
      const staged = native.pin(root.stagedDirectory);
      try {
        const publish = pinDirectory(root.publishDirectory, approved?.get(root.id));
        try { return [root.id, { staged: { dev: staged.dev, ino: staged.ino }, publish: { dev: publish.dev, ino: publish.ino } }]; }
        finally { native.close(publish.fd); }
      } finally { native.close(staged.fd); }
    }));
  }
  private mutationDirectory(id: string): string { return join(this.privateDirectory, "native-operations", id); }
  async recoveryDetails(agentId: AgentId, id: string): Promise<readonly WorkspaceRecovery[]> {
    const entry = await this.journalRecord(id);
    if (entry.transaction.plan.agentId !== agentId) throw new WorkspacePermissionError("Journal ownership mismatch.");
    return structuredClone(entry.recoveries ?? []);
  }
  private async database(): Promise<Database> { return (await this.store.read()).value as unknown as Database; }
  private async update<T>(action: (database: Database) => T | Promise<T>, signal?: AbortSignal, admitExchange?: MutationAdmission): Promise<T> {
    return (await this.store.transaction((draft) => action(draft as unknown as Database), signal, admitExchange)).result;
  }
  private async record(agentId: AgentId, copyId?: string): Promise<CopyRecord> {
    const database = await this.database();
    const id = copyId ?? database.agents[agentId];
    const record = id === undefined ? undefined : database.copies[id];
    if (id === undefined) throw new WorkingCopyNotFoundError("Agent does not own this working copy.");
    if (!record || record.copy.agentId !== agentId) throw new WorkspacePermissionError("Agent does not own this working copy.");
    if (record.copy.liveBacking !== undefined && (record.copy.liveBacking !== "sparse-v1" || record.copy.reviewMode !== "live" || record.parentCopyId)) {
      throw new WorkspaceError("Unsupported live workspace backing.");
    }
    await this.verifyCheckout(record);
    for (const [rootId, id] of Object.entries(record.gitRegistrations ?? {})) {
      if (!this.git) throw new WorkspaceError("This copy requires its built-in Git registration adapter.");
      const registration = await this.git.validate(id);
      if (registration.copyId !== record.copy.id || registration.stagedDirectory !== record.copy.roots.find((root) => root.id === rootId)?.stagedDirectory) throw new WorkspaceError("Stored Git registration belongs to a different copy/root.");
    }
    if (record.copy.liveBacking) this.verifyRootDirectories(record);
    return record;
  }
  private verifyRootDirectories(record: CopyRecord): void {
    const native = nativeSafety();
    for (const root of record.copy.roots) {
      this.root(record, { workspaceId: root.workspaceId, rootId: root.id, path: "" }, true);
      native.close(pinDirectory(root.stagedDirectory, this.rootIdentity(record, root, "staged")).fd);
      native.close(pinDirectory(root.publishDirectory, this.rootIdentity(record, root, "publish")).fd);
    }
  }
  private async metadataRecord(agentId: AgentId): Promise<CopyRecord> {
    const record = await this.record(agentId);
    if (!record.copy.liveBacking) this.verifyRootDirectories(record);
    return record;
  }
  private async copyMetadata(agentId: AgentId): Promise<Omit<WorkingCopy, "revision">> {
    const { revision: _revision, ...copy } = structuredClone((await this.metadataRecord(agentId)).copy);
    return copy;
  }
  private async verifyCheckout(record: CopyRecord): Promise<void> {
    if (record.copy.reviewMode !== "live") return;
    for (const root of record.copy.roots) {
      if (!record.checkoutMarkers?.[root.id] || record.checkoutMarkers[root.id] !== await checkoutMarker(this.project, root.publishDirectory)) {
        throw new WorkspaceConflictError("Live review is bound to a different Git checkout or index; further live operations are blocked.");
      }
    }
  }
  private async withSparseCheckout<T>(record: CopyRecord, action: () => Promise<T>): Promise<T> {
    if (!record.copy.liveBacking) return action();
    try { return await action(); }
    finally {
      // The initial record lookup does not fence awaits in permissions or file capture.
      await this.verifyCheckout(record);
      this.verifyRootDirectories(record);
    }
  }
  private async policy(agentId: AgentId): Promise<PolicySnapshot> {
    const policy = await this.options.policyResolver(agentId);
    if (policy.agentId !== agentId || !policy.revision) throw new WorkspacePermissionError("Policy resolver returned the wrong scope.");
    return policy;
  }
  private root(record: CopyRecord, file: FileIdentity, allowEmpty = false): RootMapping {
    safeRelative(file.path, allowEmpty);
    if (file.workspaceId !== record.copy.workspaceId) throw new WorkspacePermissionError("Wrong workspace identity.");
    const root = record.copy.roots.find((candidate) => candidate.id === file.rootId);
    if (!root || (file.path !== "" && this.protected(root, file.path, root.publishDirectory))) {
      const prefix = root ? this.logicalPrefix(root) : undefined;
      const message = denyListMessage(file.path, this.options.sandboxSettings) ?? (prefix ? denyListMessage(`${prefix}/${file.path}`, this.options.sandboxSettings) : undefined);
      throw new WorkspacePermissionError(message ? `Root or path is ${message}.` : "Root or path is protected.");
    }
    if (!inside(this.copiesDirectory, root.stagedDirectory) || !inside(this.project, root.publishDirectory, true) ||
        (!record.parentCopyId && inside(this.privateDirectory, root.publishDirectory, true))) throw new WorkspaceError("Stored root mapping is outside its approved boundary.");
    return root;
  }
  /** Project-relative logical prefix of a root. Legacy mappings without `logicalPrefix` are derivable only when
   * their publish directory is the original project location; legacy child roots (published from a staged copy) are
   * unknown and fail closed. */
  private logicalPrefix(root: RootMapping | ApprovedRoot): string | undefined {
    if ((root as RootMapping).logicalPrefix !== undefined) return (root as RootMapping).logicalPrefix;
    if (inside(this.copiesDirectory, root.publishDirectory, true) || !inside(this.project, root.publishDirectory, true)) return undefined;
    return relative(this.project, root.publishDirectory).split(sep).join("/");
  }
  private protected(root: RootMapping | ApprovedRoot, path: string, source: string): boolean {
    const prefix = this.logicalPrefix(root);
    if (prefix === undefined || (prefix !== "" && protectedRelative(path === "" ? prefix : `${prefix}/${path}`, this.options.sandboxSettings))) return true;
    const publishPath = join(root.publishDirectory, path).toLowerCase();
    return this.options.protectedPaths?.some((entry) => inside(publishPath, entry.toLowerCase(), true) || inside(entry.toLowerCase(), publishPath, true)) === true || protectedRelative(path, this.options.sandboxSettings) || (!inside(this.copiesDirectory, source, true) && protectedRelative(join(source, path), this.options.sandboxSettings)) || inside(join(source, path), this.privateDirectory, true) ||
      (inside(this.privateDirectory, join(source, path), true) && !inside(this.copiesDirectory, source, true));
  }
  private rootIdentity(record: CopyRecord, root: RootMapping, area: "staged" | "publish") {
    const identity = record.identities?.[root.id]?.[area];
    if (!identity) throw new WorkspaceError("Copy has no approved root inode identity.");
    return identity;
  }
  private outcome(record: CopyRecord, file: FileIdentity, reading: boolean, policy: PolicySnapshot): RootRule["effect"] {
    const ceiling = decision(reading ? record.policy.read : record.policy.write, file);
    const active = decision(reading ? policy.read : policy.write, file);
    return ceiling === "deny" || active === "deny" ? "deny" : ceiling === "prompt" || active === "prompt" ? "prompt" : "allow";
  }
  private async checkAuthorization(record: CopyRecord, authorization: AuthorizedOperation, operations: readonly string[], file?: FileIdentity, consume = true): Promise<void> {
    const request = authorization.request;
    if (request.agentId !== record.copy.agentId || !operations.includes(request.operation) || request.target.kind !== "file" ||
        request.target.copyId !== record.copy.id || request.target.area !== "staged" || (file && fileKey(request.target.file) !== fileKey(file))) throw new WorkspacePermissionError("Authorization has the wrong operation or exact target.");
    this.root(record, request.target.file, request.operation === "list" || request.operation === "search");
    if (!this.options.revalidateAuthorization) throw new WorkspacePermissionError("Central authorization verifier is unavailable.");
    if (this.consumedAuthorizations.has(authorization)) throw new WorkspacePermissionError("Authorization has already been executed.");
    // Reserve before awaiting so parallel callers cannot execute the same proof twice.
    if (consume) this.consumedAuthorizations.add(authorization);
    await this.options.revalidateAuthorization(authorization);
  }
  private assertNoRestrictiveAlias(record: CopyRecord, root: RootMapping, file: FileIdentity, area: "staged" | "publish", rules: "read" | "write", policy: PolicySnapshot): void {
    const { source, rootIdentity } = this.location(record, root, record.copy.liveBacking ? "publish" : area);
    if (hasRestrictiveAlias(source, rootIdentity, file, record.policy[rules], policy[rules])) {
      throw new WorkspacePermissionError(`A restrictive workspace rule matches the target: ${file.path}`);
    }
  }
  private async permission(record: CopyRecord, file: FileIdentity, operation: WorkspacePermissionCheck["operation"], area: "staged" | "publish", policy?: PolicySnapshot, authorization?: AuthorizedOperation): Promise<void> {
    const root = this.root(record, file, operation === "list");
    const effective = policy ?? await this.policy(record.copy.agentId);
    const reading = operation === "read" || operation === "list";
    const outcome = this.outcome(record, file, reading, effective);
    if (outcome === "deny" || (outcome === "prompt" && (!authorization || !authorization.approvalId))) throw new WorkspacePermissionError(`${operation} permission denied: ${file.path}`);
    this.assertNoRestrictiveAlias(record, root, file, area, reading ? "read" : "write", effective);
    if (authorization) {
      if (!this.options.revalidateAuthorization) throw new WorkspacePermissionError("Unvalidated workspace authorization.");
      await this.options.revalidateAuthorization(authorization);
    }
    await this.options.checkPermission?.({ agentId: record.copy.agentId, operation, file, copyId: record.copy.id, area, policy: effective, decision: outcome });
    if (area === "publish" && record.parentCopyId) {
      const parent = (await this.database()).copies[record.parentCopyId];
      if (!parent) throw new WorkspacePermissionError("Parent copy is missing.");
      await this.permission(parent, file, operation, "staged");
    }
  }
  private async readPermission(record: CopyRecord, file: FileIdentity, operation: "read" | "list", policy: PolicySnapshot, authorization?: AuthorizedOperation): Promise<void> {
    await this.permission(record, file, operation, "staged", policy, authorization);
    if (record.copy.liveBacking) await this.permission(record, file, operation, "publish", policy, authorization);
  }
  private readArea(record: CopyRecord): "staged" | "publish" {
    return record.copy.liveBacking ? "publish" : "staged";
  }
  private location(record: CopyRecord, root: RootMapping, area: "staged" | "publish") {
    return { source: area === "staged" ? root.stagedDirectory : root.publishDirectory, rootIdentity: this.rootIdentity(record, root, area) };
  }
  private async capturedImage(file: FileIdentity, bytes: Buffer, mode: number): Promise<FileImage> {
    if ((mode & ~0o777) !== 0) throw new WorkspacePermissionError(`Elevated file mode cannot be reviewed or replaced: ${file.path}`);
    return this.made(file, bytes, mode);
  }
  private async image(record: CopyRecord, file: FileIdentity, area: "staged" | "publish", sizeDiagnostics = false): Promise<FileImage> {
    const root = this.root(record, file);
    const { source, rootIdentity } = this.location(record, root, area);
    try {
      const { bytes, mode } = await readSource(source, file.path, this.maximum, { rootIdentity, sizeDiagnostics });
      return await this.capturedImage(file, bytes, mode);
    } catch (error) { if (isCode(error, "ENOENT")) return absent(file); throw error; }
  }
  private async bytes(image: FileImage): Promise<Buffer> {
    if (image.version.kind === "absent") {
      if (image.content !== null) throw new WorkspaceError("Absent images cannot reference content.");
      return Buffer.alloc(0);
    }
    if (image.version.kind !== "file" || !image.content || image.version.sha256 !== image.content.sha256 || image.version.sizeBytes !== image.content.sizeBytes ||
        !Number.isInteger(image.version.mode) || image.version.mode < 0 || image.version.mode > 0o777) throw new WorkspaceError("Unsafe file image.");
    return Buffer.from(await this.blobs.get(image.content));
  }
  private async mutationPreimage(image: FileImage, identity?: ExpectedContent["identity"]): Promise<ExpectedContent> {
    const bytes = await this.bytes(image);
    return image.version.kind === "absent" ? { kind: "absent" } :
      { kind: "file", bytes, mode: image.version.mode, ...(identity ? { identity } : {}) };
  }
  private async made(file: FileIdentity, bytes: Uint8Array, mode: number): Promise<FileImage> {
    const content = await this.blobs.put(bytes);
    return { file, content, version: { kind: "file", mode, sha256: content.sha256, sizeBytes: content.sizeBytes } };
  }
  private async scan(record: CopyRecord, policy: PolicySnapshot, cancellation?: Cancellation, area: "staged" | "publish" = "staged"): Promise<FileImage[]> {
    const result: FileImage[] = [];
    for (const root of record.copy.roots) {
      const source = area === "staged" ? root.stagedDirectory : root.publishDirectory;
      await enumerate(source, (path, directory) => {
        if (this.protected(root, path, source)) return false;
        const file = { workspaceId: root.workspaceId, rootId: root.id, path };
        return directory ? this.traverse(policy.read, file) && this.traverse(record.policy.read, file) : decision(policy.read, file) === "allow" && decision(record.policy.read, file) === "allow";
      }, { ...(cancellation ?? {}), rejectUnsafe: true, rootIdentity: this.rootIdentity(record, root, area),
        onFile: async (path, _entry, parent) => {
          const file = { workspaceId: root.workspaceId, rootId: root.id, path };
          await this.permission(record, file, "read", area, policy);
          const entry = readPinnedFile(parent.fd, basename(path), this.maximum, { sizeDiagnostics: true });
          result.push(await this.made(file, entry.bytes, entry.mode!));
        },
      });
    }
    return ordered(result);
  }
  private traverse(rules: readonly RootRule[], file: FileIdentity): boolean {
    if (decision(rules, file) === "allow") return true;
    return rules.some((rule) => rule.rootId === file.rootId && rule.relativePrefix !== file.path &&
      prefixMatches(file.path, rule.relativePrefix) && decision(rules, { ...file, path: rule.relativePrefix }) === "allow");
  }
  private revision(record: CopyRecord, images: readonly FileImage[]): string {
    return hash({ baseline: record.copy.baselineRevision, files: ordered(images),
      ...(record.contributors && Object.keys(record.contributors).length ? { contributors: record.contributors } : {}) });
  }
  private async current(agentId: AgentId): Promise<WorkingCopy> {
    const record = await this.record(agentId);
    return this.withSparseCheckout(record, async () => {
      const policy = await this.policy(agentId);
      const files = record.copy.liveBacking ? this.liveFiles(record, this.visibleBaseline(record, policy), policy) : await this.scan(record, policy);
      return { ...record.copy, revision: this.revision(record, files) };
    });
  }
  private async persistCopy(record: CopyRecord, signal?: AbortSignal): Promise<void> {
    await this.update((database) => {
      if (database.agents[record.copy.agentId]) throw new WorkspaceError("Agent already has a working copy.");
      signal?.throwIfAborted();
      database.copies[record.copy.id] = record;
      database.agents[record.copy.agentId] = record.copy.id;
    }, signal);
  }
  private childCopyHasDependents(database: Database, copyId: string): boolean {
    return Object.values(database.copies).some(other => other.parentCopyId === copyId) ||
      Object.values(database.journals).some(entry => entry.transaction.plan.copyId === copyId);
  }
  private childCleanupPhase(database: Database, copyId: string, agentId: AgentId, expected: "staged" | "seeding"): ChildCleanup {
    const cleanup = database.childCleanups?.[copyId];
    if (cleanup?.agentId !== agentId || cleanup.phase !== expected || database.agents[agentId]) {
      throw new WorkspaceConflictError("Child preparation lost its private stage custody.");
    }
    return cleanup;
  }
  private async reserveChildStage(agentId: AgentId, copyId: string, parent: CopyRecord, requiresGitCheck: boolean): Promise<ChildCleanup> {
    const native = nativeSafety();
    const depotPath = join(this.privateDirectory, "native-operations");
    const depot = pinDirectory(depotPath, undefined, true);
    const parkedName = `child-cleanup-${copyId}`;
    const donorPath = join(depotPath, parkedName);
    let stage: DirectoryPin | undefined;
    const roots = new Map<string, DirectoryPin>();
    try {
      // Do not create anything in copies until the depot allocation is durably named.
      // A crash before a pin or receipt exists leaves a private orphan, not deletion authority.
      mkdirSync(donorPath, { mode: 0o700 });
      stage = native.pinAt(depot.fd, parkedName, false);
      assertPrivatePin(stage);
      for (const root of parent.copy.roots) {
        const name = hash(root.id);
        mkdirSync(join(donorPath, name), { mode: 0o700 });
        roots.set(name, native.pinAt(stage.fd, name, false));
      }
      const identity = ({ dev, ino }: DirectoryPin) => ({ dev, ino });
      const allocation = { stage: identity(stage), roots: Object.fromEntries([...roots].map(([name, root]) => [name, identity(root)])) };
      const receipt: ChildCleanup = { ...allocation, agentId, parentCopyId: parent.copy.id, depot: identity(depot), phase: "staged",
        ...(requiresGitCheck ? { requiresGitCheck: true } : {}) };
      native.sync(stage.fd);
      native.sync(depot.fd);
      await this.update(database => {
        if (database.agents[agentId] || Object.values(database.childCleanups ?? {}).some(cleanup => cleanup.agentId === agentId)) {
          throw new WorkspaceError("Agent already has a working copy or a pending child stage.");
        }
        (database.childCleanups ??= {})[copyId] = receipt;
      });
      return receipt;
    } catch (error) {
      if (stage) {
        try {
          // Only a successful read can rule out a committed receipt.
          const published = (await this.database()).childCleanups?.[copyId];
          if (!published) {
            for (const [name, root] of roots) native.removeEmptyDirectoryAt(stage.fd, name, root.fd);
            native.removeEmptyDirectoryAt(depot.fd, parkedName, stage.fd);
          }
        } catch (cleanup) {
          try { this.options.onObserverError?.(cleanup); } catch { /* Preserve the preparation error. */ }
        }
      }
      throw error;
    } finally {
      for (const root of roots.values()) native.close(root.fd);
      if (stage) native.close(stage.fd);
      native.close(depot.fd);
    }
  }
  private async publishChildStage(agentId: AgentId, copyId: string): Promise<void> {
    // Serialize publication with reclaiming the receipt. Either name is recoverable.
    await this.update(database => {
      const cleanup = this.childCleanupPhase(database, copyId, agentId, "staged");
      const native = nativeSafety();
      const depot = pinDirectory(join(this.privateDirectory, "native-operations"), cleanup.depot, true);
      try {
        const copies = pinDirectory(this.copiesDirectory, undefined, true);
        try {
          const parkedName = `child-cleanup-${copyId}`;
          this.useChildStage(depot.fd, parkedName, cleanup, stage => {
            this.useChildCleanupRoots(stage, cleanup, () => {});
            native.mutate(depot.fd, parkedName, copies.fd, copyId, false);
            const moved = native.inspect(copies.fd, copyId, false, 0);
            if (moved.kind !== "directory" || !inodeIdentity(moved) || !sameInode(stage, moved)) {
              throw new WorkspaceConflictError("Private child allocation changed while opening its stage.");
            }
          });
        } finally { native.close(copies.fd); }
      } finally { native.close(depot.fd); }
    });
  }
  private async takeChildCleanupCustody(agentId: AgentId, target: string | { readonly parentCopyId: string },
    failed?: { blocked: boolean }): Promise<string | undefined> {
    return this.update(database => {
      let copyId: string | undefined;
      if (typeof target === "string") {
        if (!childCopyId.test(target)) throw new WorkspaceConflictError("Invalid private child allocation name.");
        copyId = target;
      } else {
        const pending = Object.entries(database.childCleanups ?? {}).filter(([, cleanup]) => cleanup.agentId === agentId);
        if (pending.length > 1 || (pending.length && pending[0]![1].parentCopyId !== target.parentCopyId)) {
          throw new WorkspaceConflictError("Unregistered child cleanup ownership is ambiguous or changed.");
        }
        copyId = pending[0]?.[0] ?? (Object.hasOwn(database.agents, agentId) ? database.agents[agentId] : undefined);
      }
      if (copyId === undefined) return;
      const prior = database.childCleanups?.[copyId];
      if (prior) {
        if (prior.agentId !== agentId) throw new WorkspaceConflictError("Unregistered child cleanup ownership changed.");
        if (failed?.blocked && (prior.phase === "staged" || prior.phase === "seeding")) prior.phase = "blocked";
        return copyId;
      }
      const record = database.copies[copyId];
      const bindings = Object.entries(database.agents).filter(([, id]) => id === copyId);
      let custody: ChildCleanup | undefined;
      if (record) {
        if (!record.parentCopyId || record.copy.agentId !== agentId || record.copy.id !== copyId ||
            (typeof target !== "string" && record.parentCopyId !== target.parentCopyId) ||
            bindings.length !== 1 || bindings[0]![0] !== agentId || this.childCopyHasDependents(database, copyId)) {
          throw new WorkspaceConflictError("Unregistered child copy ownership changed before cleanup.");
        }
        // An activated workspace copy may still be unregistered. Transfer only its
        // original stage and depot identities; no live occupant becomes deletion authority.
        if (record.copy.kind !== "git" && !record.gitRegistrations) {
          const directory = join(this.copiesDirectory, copyId);
          const roots = Object.fromEntries(record.copy.roots.map(root => {
            const name = hash(root.id);
            if (root.stagedDirectory !== join(directory, name)) throw new WorkspaceConflictError("Invalid stored child root allocation.");
            return [name, this.rootIdentity(record, root, "staged")];
          }));
          const seed = record.childSeedEvidence;
          if (!record.childStageIdentity || !seed) {
            throw new WorkspaceConflictError("Child seed cleanup is unresolved; activated copy has no exact seed evidence. Stage retained for inspection.");
          }
          custody = { agentId, parentCopyId: record.parentCopyId, stage: record.childStageIdentity, roots, depot: seed.depot,
            phase: failed?.blocked ? "blocked" : "staged" };
          if (!validChildCleanup(copyId, custody)) throw new WorkspaceConflictError("Activated child seed evidence does not match its stage. Stage retained for inspection.");
        }
        delete database.agents[agentId];
        delete database.copies[copyId];
        for (const [id, snapshot] of Object.entries(database.snapshots)) if (snapshot.copyId === copyId) delete database.snapshots[id];
      } else if (bindings.length || this.childCopyHasDependents(database, copyId)) {
        throw new WorkspaceConflictError("Unregistered child copy metadata is incomplete.");
      }
      if (!custody) return;
      (database.childCleanups ??= {})[copyId] = custody;
      return copyId;
    });
  }
  private async discardUnregisteredChildCopy(agentId: AgentId, target: string | { readonly parentCopyId: string }): Promise<void> {
    const copyId = await this.takeChildCleanupCustody(agentId, target);
    if (copyId) await this.finishChildCleanup(copyId);
  }
  private pinChildStage(parent: number, leaf: string, cleanup: ChildCleanup): DirectoryPin {
    const native = nativeSafety();
    const stage = native.pinAt(parent, leaf, false);
    try {
      assertPrivatePin(stage);
      if (!sameInode(stage, cleanup.stage)) throw new WorkspaceConflictError("Private child allocation identity changed before cleanup.");
      return stage;
    } catch (error) { native.close(stage.fd); throw error; }
  }
  private useChildStage<T>(parent: number, leaf: string, cleanup: ChildCleanup, action: (stage: DirectoryPin) => T): T {
    const stage = this.pinChildStage(parent, leaf, cleanup);
    try { return action(stage); } finally { nativeSafety().close(stage.fd); }
  }
  private pinChildCleanupRoots(stage: DirectoryPin, cleanup: ChildCleanup): ReadonlyMap<string, DirectoryPin> {
    const native = nativeSafety();
    const expected = Object.keys(cleanup.roots).length;
    const names = native.list(stage.fd, expected);
    if (names.length !== expected) throw new WorkspaceConflictError("Private child stage roots changed before cleanup.");
    const pins = new Map<string, DirectoryPin>();
    try {
      for (const name of names) {
        const identity = cleanup.roots[name];
        if (!Object.hasOwn(cleanup.roots, name) || !identity) throw new WorkspaceConflictError("Unexpected entry in the private child stage.");
        const root = native.pinAt(stage.fd, name, false);
        pins.set(name, root);
        if (!sameInode(root, identity) || root.dev !== stage.dev || root.uid !== stage.uid || native.inspect(root.fd, ".git", false, 0).kind !== "absent") {
          throw new WorkspaceConflictError("Private child stage root or Git metadata changed before cleanup.");
        }
      }
      return pins;
    } catch (error) {
      for (const root of pins.values()) native.close(root.fd);
      throw error;
    }
  }
  private useChildCleanupRoots<T>(stage: DirectoryPin, cleanup: ChildCleanup, action: (roots: ReadonlyMap<string, DirectoryPin>) => T): T {
    const pins = this.pinChildCleanupRoots(stage, cleanup);
    try { return action(pins); } finally { for (const root of pins.values()) nativeSafety().close(root.fd); }
  }
  private verifyChildSeedFile(fd: number, parent: number, leaf: string, version: ChildSeedVersion, signal?: AbortSignal): ChildSeedEntry {
    signal?.throwIfAborted();
    const before = fstatSync(fd, { bigint: true });
    const fail = () => new WorkspaceConflictError("Private child seed file version changed during installation.");
    if (!before.isFile() || before.nlink !== 1n || before.size !== BigInt(version.sizeBytes) || Number(before.mode & 0o7777n) !== version.mode) throw fail();
    const digest = createHash("sha256"), buffer = Buffer.allocUnsafe(Math.min(version.sizeBytes, 64 * 1024));
    for (let offset = 0; offset < version.sizeBytes;) {
      signal?.throwIfAborted();
      const read = readSync(fd, buffer, 0, Math.min(buffer.length, version.sizeBytes - offset), offset);
      if (read === 0) throw fail();
      digest.update(buffer.subarray(0, read));
      offset += read;
    }
    if (digest.digest("hex") !== version.sha256) throw fail();
    const entry = nativeSafety().inspect(parent, leaf, false, 0);
    const current = fstatSync(fd, { bigint: true });
    const ctime = `${before.ctimeNs / 1_000_000_000n}:${before.ctimeNs % 1_000_000_000n}`;
    const identity = { dev: String(before.dev), ino: String(before.ino) };
    if (current.ctimeNs !== before.ctimeNs || current.mtimeNs !== before.mtimeNs || current.mode !== before.mode || current.size !== before.size ||
        entry.kind !== "file" || !inodeIdentity(entry) || !sameInode(entry, identity) || entry.ctime !== ctime ||
        entry.uid !== process.getuid?.() || entry.mode !== version.mode || entry.size !== version.sizeBytes) throw fail();
    return { ...identity, kind: "file", version, ctime };
  }
  private seedDirectoryChild(copyId: string, cleanup: ChildCleanup, rootName: string, path: string, bytes: Buffer, version: ChildSeedVersion, owned: Map<string, ChildSeedEntry>, signal?: AbortSignal): void {
    const native = nativeSafety();
    const depotPath = join(this.privateDirectory, "native-operations");
    const depot = pinDirectory(depotPath, cleanup.depot, true);
    const install = (parent: number, leaf: string, kind: "directory" | "file"): ChildSeedEntry => {
      signal?.throwIfAborted();
      if (native.inspect(parent, leaf, false, 0).kind !== "absent") throw new WorkspaceConflictError("Unexpected occupant in private child seed path.");
      const donor = `child-seed-${randomUUID()}`;
      const donorPath = join(depotPath, donor);
      if (kind === "file") {
        native.create(depot.fd, donor, bytes, 0o600);
        const prepared = native.inspect(depot.fd, donor, false, 0);
        // Open before setting the final mode: a dense seed can preserve a mode
        // that does not grant owner read. Only the exact depot inode may be used.
        const fd = openSync(donorPath, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const pinned = fstatSync(fd, { bigint: true });
          if (prepared.kind !== "file" || !pinned.isFile() || pinned.nlink !== 1n || prepared.uid !== process.getuid?.() ||
              prepared.dev !== String(pinned.dev) || prepared.ino !== String(pinned.ino)) throw new WorkspaceConflictError("Private child seed donor changed.");
          fchmodSync(fd, version.mode);
          fsyncSync(fd);
          this.verifyChildSeedFile(fd, depot.fd, donor, version, signal);
          signal?.throwIfAborted();
          native.mutate(depot.fd, donor, parent, leaf, false);
          return this.verifyChildSeedFile(fd, parent, leaf, version, signal);
        } finally { closeSync(fd); }
      }
      mkdirSync(donorPath, { mode: 0o700 });
      const prepared = native.inspect(depot.fd, donor, false, 0);
      if (prepared.kind !== kind || !inodeIdentity(prepared)) throw new WorkspaceConflictError("Private child seed donor changed.");
      native.mutate(depot.fd, donor, parent, leaf, false);
      const entry = native.inspect(parent, leaf, false, 0);
      if (entry.kind !== kind || !inodeIdentity(entry) || !sameInode(prepared, entry) || !entry.ctime) {
        throw new WorkspaceConflictError("Private child seed entry changed during installation.");
      }
      return { dev: entry.dev, ino: entry.ino, kind };
    };
    try {
      const copies = pinDirectory(this.copiesDirectory, undefined, true);
      try {
        this.useChildStage(copies.fd, copyId, cleanup, stage => {
          const parts = safeRelative(path).split("/");
          let current = native.pinAt(stage.fd, rootName, false);
          let key = rootName;
          try {
            if (!sameInode(current, cleanup.roots[rootName]!)) throw new WorkspaceConflictError("Private child seed root changed.");
            for (const leaf of parts.slice(0, -1)) {
              key += `/${leaf}`;
              const expected = owned.get(key) ?? install(current.fd, leaf, "directory");
              const next = native.pinAt(current.fd, leaf, false);
              if (expected.kind !== "directory" || !sameInode(next, expected)) {
                native.close(next.fd);
                throw new WorkspaceConflictError("Private child seed parent changed.");
              }
              owned.set(key, expected);
              native.close(current.fd);
              current = next;
            }
            const leaf = parts.at(-1)!;
            owned.set(`${key}/${leaf}`, install(current.fd, leaf, "file"));
            const mapped = native.pinAt(stage.fd, key, false);
            try {
              if (!sameInode(mapped, current)) throw new WorkspaceConflictError("Private child seed parent moved during installation.");
            } finally { native.close(mapped.fd); }
          } finally { native.close(current.fd); }
        });
      } finally { native.close(copies.fd); }
    } finally { native.close(depot.fd); }
  }
  private verifyChildSeedForActivation(copyId: string, cleanup: ChildCleanup, owned: ReadonlyMap<string, ChildSeedEntry>, signal?: AbortSignal): void {
    const native = nativeSafety();
    const copies = pinDirectory(this.copiesDirectory, undefined, true);
    try {
      this.useChildStage(copies.fd, copyId, cleanup, stage => this.useChildCleanupRoots(stage, cleanup, roots => {
        const frames: { parent: number; leaf: string; key: string; dir: DirectoryPin; names: string[]; next: number }[] = [];
        let verified = 0;
        const enter = (parent: number, leaf: string, key: string, identity: RootIdentities["staged"]) => {
          const dir = native.pinAt(parent, leaf, false);
          try {
            if (!sameInode(dir, identity) || dir.uid !== stage.uid || native.inspect(dir.fd, ".git", false, 0).kind !== "absent") {
              throw new WorkspaceConflictError("Private child seed directory changed before activation.");
            }
            const names = native.list(dir.fd, owned.size - verified);
            if (new Set(names).size !== names.length) throw new WorkspaceConflictError("Private child seed names are ambiguous.");
            frames.push({ parent, leaf, key, dir, names, next: 0 });
          } catch (error) {
            native.close(dir.fd);
            if (isCode(error, "E2BIG")) throw new WorkspaceConflictError("Private child seed contains an unverified entry.");
            throw error;
          }
        };
        try {
          for (const [name, root] of roots) {
            enter(stage.fd, name, name, root);
            while (frames.length) {
              signal?.throwIfAborted();
              const frame = frames.at(-1)!;
              const leaf = frame.names[frame.next++];
              if (leaf === undefined) {
                const current = native.inspect(frame.parent, frame.leaf, false, 0);
                if (current.kind !== "directory" || !inodeIdentity(current) || !sameInode(current, frame.dir) || current.ctime !== frame.dir.ctime) {
                  throw new WorkspaceConflictError("Private child seed directory changed before activation.");
                }
                frames.pop();
                native.close(frame.dir.fd);
                continue;
              }
              const key = frame.key + "/" + safeRelative(leaf);
              const expected = owned.get(key);
              const entry = native.inspect(frame.dir.fd, leaf, false, 0);
              if (!expected || !inodeIdentity(entry) || !sameInode(entry, expected) || entry.kind !== expected.kind || entry.uid !== stage.uid ||
                  (expected.kind === "file" && (entry.ctime !== expected.ctime || entry.mode !== expected.version.mode || entry.size !== expected.version.sizeBytes))) {
                throw new WorkspaceConflictError("Private child seed contains an unverified entry.");
              }
              verified++;
              if (expected.kind === "directory") enter(frame.dir.fd, leaf, key, expected);
            }
          }
        } finally { for (const frame of frames) native.close(frame.dir.fd); }
        if (verified !== owned.size) throw new WorkspaceConflictError("Private child seed entry is missing before activation.");
      }));
    } finally { native.close(copies.fd); }
  }
  private async finishChildCleanup(copyId: string): Promise<void> {
    const native = nativeSafety();
    const parkedName = `child-cleanup-${copyId}`;
    const stagePath = join(this.copiesDirectory, copyId);
    const depotPath = join(this.privateDirectory, "native-operations");
    const describe = (reason: string) => ({ reason, stage: stagePath, depot: join(depotPath, parkedName) });
    const retain = (cleanup: ChildCleanup, reason: string) => {
      cleanup.retention = describe(reason);
      cleanup.phase = "quarantined";
    };
    const empty = (fd: number): boolean => {
      try { native.list(fd, 0); return true; }
      catch (error) { if (isCode(error, "E2BIG")) return false; throw error; }
    };
    const moveExact = (from: number, name: string, to: number, slot: string, expected: DirectoryPin) => {
      native.mutate(from, name, to, slot, false);
      const actual = native.inspect(to, slot, false, 0);
      if (actual.kind !== "directory" || !inodeIdentity(actual) || !sameInode(actual, expected)) {
        // Never overwrite another entry to restore the raced name.
        native.mutate(to, slot, from, name, false);
        throw new WorkspaceConflictError("Private child directory changed during custody transfer.");
      }
    };
    const withCustody = async (action: (cleanup: ChildCleanup, depot: DirectoryPin, database: Database) => boolean): Promise<boolean> => {
      const result = await this.update(async database => {
        const cleanup = database.childCleanups?.[copyId];
        if (!cleanup || cleanup.phase === "quarantined") return { more: false };
        if (database.copies[copyId] || Object.values(database.agents).includes(copyId) || this.childCopyHasDependents(database, copyId)) {
          throw new WorkspaceConflictError("Child cleanup cannot proceed while the copy is in use.");
        }
        if (cleanup.requiresGitCheck && !this.git) return { more: false };
        if ((await this.git?.listRegistrations())?.some(registration => registration.status !== "removed" &&
            (registration.copyId === copyId || inside(stagePath, registration.stagedDirectory, true)))) return { more: false };
        try {
          const depot = pinDirectory(depotPath, cleanup.depot, true);
          try { return { more: action(cleanup, depot, database) }; }
          finally { native.close(depot.fd); }
        } catch (error) {
          cleanup.retention = describe(error instanceof Error ? error.message : "Child custody transfer failed; retry or inspect the retained stage.");
          return { more: false, failure: error };
        }
      });
      if ("failure" in result) throw result.failure;
      return result.more;
    };
    if (!await withCustody((cleanup, depot) => {
      if (cleanup.phase === "emptying") return true;
      if (cleanup.phase === "parked" || cleanup.phase === "isolated" || cleanup.phase === "empty") {
        retain(cleanup, "Interrupted legacy cleanup; preserve the stage and all depot entries with its name prefix.");
        return false;
      }
      const boundedRoots = Object.keys(cleanup.roots).length <= CHILD_CLEANUP_ROOT_LIMIT;
      const copies = pinDirectory(this.copiesDirectory, undefined, true);
      try {
        if (native.inspect(depot.fd, parkedName, false, 0).kind === "absent") {
          this.useChildStage(copies.fd, copyId, cleanup, stage => {
            if (boundedRoots) this.useChildCleanupRoots(stage, cleanup, () => {});
            moveExact(copies.fd, copyId, depot.fd, parkedName, stage);
          });
        }
        const blank = this.useChildStage(depot.fd, parkedName, cleanup, stage => boundedRoots && cleanup.phase !== "blocked" &&
          this.useChildCleanupRoots(stage, cleanup, roots => [...roots.values()].every(root => empty(root.fd))));
        native.sync(copies.fd);
        native.sync(depot.fd);
        if (!blank) {
          retain(cleanup, cleanup.phase === "blocked" ? "Seed write was interrupted or conflicted; preserve all contents for inspection." : !boundedRoots ?
            "Root verification budget exceeded; preserve the entire stage." : "Writer quiescence is unverified; preserve all stage contents.");
          return false;
        }
        cleanup.phase = "emptying";
        return true;
      } finally { native.close(copies.fd); }
    })) return;
    await withCustody((cleanup, depot, database) => {
      if (cleanup.phase !== "emptying" || Object.keys(cleanup.roots).length > CHILD_CLEANUP_ROOT_LIMIT) return false;
      const stage = native.inspect(depot.fd, parkedName, false, 0).kind === "absent" ? undefined : this.pinChildStage(depot.fd, parkedName, cleanup);
      try {
        for (const [name, identity] of Object.entries(cleanup.roots)) {
          const slot = `${parkedName}-empty-${name}`;
          const source = stage ? native.inspect(stage.fd, name, false, 0) : undefined;
          const parked = native.inspect(depot.fd, slot, false, 0);
          const atSource = source !== undefined && source.kind !== "absent";
          if (!atSource && parked.kind === "absent") continue;
          if (atSource && parked.kind !== "absent") throw new WorkspaceConflictError("Both child root custody names exist; retained for inspection.");
          const root = atSource ? native.pinAt(stage!.fd, name, false) : native.pinAt(depot.fd, slot, false);
          try {
            if (!sameInode(root, identity)) throw new WorkspaceConflictError("Private child root changed during empty cleanup.");
            if (!empty(root.fd)) {
              retain(cleanup, "A formerly empty root gained content; preserve the stage and the depot slots with its name prefix.");
              return false;
            }
            if (atSource) moveExact(stage!.fd, name, depot.fd, slot, root);
            // The direct depot parent was never exposed. rmdir itself rejects any
            // directory that gains an entry after the emptiness check.
            native.removeEmptyDirectoryAt(depot.fd, slot, root.fd);
          } finally { native.close(root.fd); }
        }
        if (stage) {
          if (!empty(stage.fd)) {
            retain(cleanup, "A formerly empty stage gained content; preserve it for inspection.");
            return false;
          }
          native.removeEmptyDirectoryAt(depot.fd, parkedName, stage.fd);
        }
        native.sync(depot.fd);
        delete database.childCleanups![copyId];
        return false;
      } finally { if (stage) native.close(stage.fd); }
    });
  }
  private async createRoot(agentId: AgentId, roots: readonly ApprovedRoot[], policy: PolicySnapshot, reviewMode?: "live", creationCeiling?: PolicySnapshot): Promise<WorkingCopy> {
    if (!agentId || ["__proto__", "constructor", "prototype"].includes(agentId)) throw new WorkspaceError("Invalid agent ID.");
    const current = await this.policy(agentId);
    if (current.revision !== policy.revision || policy.agentId !== agentId || !roots.length) throw new WorkspacePermissionError("Root creation needs a current matching policy and roots.");
    if (new Set(roots.map((root) => root.id)).size !== roots.length || new Set(roots.map((root) => root.workspaceId)).size !== 1) throw new WorkspaceError("Roots require unique IDs in one workspace.");
    const ceiling = creationCeiling ? structuredClone(creationCeiling) : policy;
    validatePolicy(ceiling);
    if (ceiling.agentId !== agentId || !isPolicyAttenuated(current, ceiling)) throw new WorkspacePermissionError("Root creation policy exceeds its approved ceiling.");
    const sparse = reviewMode === "live" && this.options.sparseLiveRoots === true;
    const approved = new Map<string, RootIdentities["publish"]>();
    const directories: string[] = [];
    for (const root of roots) {
      if (!root.id || !root.publishTargetId || !isAbsolute(root.publishDirectory) || protectedRelative(root.publishDirectory) || !inside(this.project, root.publishDirectory, true) || inside(this.privateDirectory, root.publishDirectory, true)) throw new WorkspaceError("Approved root is outside the project or inside private storage.");
      const pin = pinDirectory(root.publishDirectory);
      try { approved.set(root.id, { dev: pin.dev, ino: pin.ino }); }
      finally { nativeSafety().close(pin.fd); }
      for (const prior of directories) if (inside(prior, root.publishDirectory, true) || inside(root.publishDirectory, prior, true)) throw new WorkspaceError("Approved roots cannot alias or overlap.");
      directories.push(root.publishDirectory);
    }
    const checkoutMarkers = reviewMode ? Object.fromEntries(await Promise.all(roots.map(async root => [root.id, await checkoutMarker(this.project, root.publishDirectory)] as const))) : undefined;
    const id = `copy-${randomUUID()}`;
    const mappings: RootMapping[] = [];
    const gitRegistrations: Record<string, string> = {};
    let kind: WorkingCopy["kind"] = "directory";
    for (const root of roots) {
      const stagedDirectory = await ensurePrivateDirectory(this.project, join(this.copiesDirectory, id, hash(root.id)));
      if (!sparse && this.git) {
        const result = await this.git.prepare({ sourceDirectory: root.publishDirectory, stagedDirectory, copyId: id });
        if (result.kind === "git") { kind = "git"; gitRegistrations[root.id] = result.registration.id; }
      } else if (!sparse && this.options.gitAdapter) {
        let git = this.options.gitAdapter.detect ? await this.options.gitAdapter.detect(root.publishDirectory) : false;
        if (!this.options.gitAdapter.detect) {
          const native = nativeSafety(); const pin = native.pin(root.publishDirectory);
          try { git = ["file", "directory"].includes(native.inspect(pin.fd, ".git", false, 0).kind); }
          finally { native.close(pin.fd); }
        }
        if (git) {
          const result = await this.options.gitAdapter.prepare({ sourceDirectory: root.publishDirectory, stagedDirectory, copyId: id });
          if (result?.kind !== "directory") kind = "git";
        }
      }
      await assertDirectory(stagedDirectory);
      const native = nativeSafety(); const pin = native.pin(stagedDirectory);
      try { if (native.list(pin.fd).length) throw new WorkspaceError("Git adapter must provide an empty metadata-free staged directory."); }
      finally { native.close(pin.fd); }
      mappings.push({ ...root, logicalPrefix: this.logicalPrefix(root) ?? "", stagedDirectory, writable: ceiling.write.some((rule) => rule.rootId === root.id && rule.effect !== "deny") });
    }
    const record: CopyRecord = { copy: { id, agentId, workspaceId: roots[0]!.workspaceId, kind, roots: mappings, revision: "initial", baselineRevision: "initial", ...(reviewMode ? { reviewMode } : {}), ...(sparse ? { liveBacking: "sparse-v1" } : {}) }, ...(checkoutMarkers ? { liveImages: {}, checkoutMarkers } : {}), baseline: [], policy: structuredClone(ceiling), identities: this.captureIdentities(mappings, approved), ...(Object.keys(gitRegistrations).length ? { gitRegistrations } : {}) };
    for (const root of sparse ? [] : mappings) {
      await enumerate(root.publishDirectory, (path, directory) => {
        if (this.protected(root, path, root.publishDirectory)) return false;
        const file = { workspaceId: root.workspaceId, rootId: root.id, path };
        return directory ? this.traverse(ceiling.read, file) : decision(ceiling.read, file) === "allow";
      }, { rootIdentity: this.rootIdentity(record, root, "publish"), onFile: async (path, _entry, parent) => {
        const file = { workspaceId: root.workspaceId, rootId: root.id, path };
        await this.permission(record, file, "read", "publish", creationCeiling ? ceiling : current);
        const entry = readPinnedFile(parent.fd, basename(path), this.maximum, { sizeDiagnostics: true });
        if ((entry.mode! & ~0o777) !== 0) return;
        const image = await this.made(file, entry.bytes, entry.mode!);
        await this.replace(record, image, "staged", absent(file));
        record.baseline.push(image);
      } });
    }
    record.baseline = ordered(record.baseline);
    record.copy = { ...record.copy, baselineRevision: hash(record.baseline), revision: "" };
    record.copy = { ...record.copy, revision: this.revision(record, record.baseline) };
    await this.verifyCheckout(record);
    if (sparse) this.verifyRootDirectories(record);
    await this.persistCopy(record);
    await this.emit(record.copy);
    return record.copy;
  }
  private requireCompleteView(record: CopyRecord): void {
    if (record.copy.liveBacking) throw new WorkspacePermissionError("A complete workspace view is unavailable for sparse live roots.");
  }
  private async preflightDetachedGit(agentId: AgentId, base?: WorkspaceSnapshot, signal?: AbortSignal): Promise<readonly GitCheckoutBinding[]> {
    signal?.throwIfAborted();
    const parent = await this.record(agentId);
    if (!this.git || !parent.copy.roots.length) throw new WorkspaceError("Worktree isolation requires the built-in detached Git adapter and at least one root.");
    const bindings: GitCheckoutBinding[] = [];
    for (const root of parent.copy.roots) {
      signal?.throwIfAborted();
      if (parent.copy.liveBacking) {
        const expected = parent.checkoutMarkers?.[root.id];
        if (!expected) throw new WorkspaceError("Worktree isolation requires every sparse root to have a known checkout marker.");
        bindings.push(await bindGitCheckout(this.project, root.publishDirectory, expected, this.rootIdentity(parent, root, "publish")));
      } else {
        const registrationId = parent.gitRegistrations?.[root.id];
        if (!registrationId) throw new WorkspaceError("Worktree isolation requires every root to have detached Git lineage; this workspace has a plain-directory root.");
        const registration = await this.git.validateLineage(registrationId);
        if (registration.status !== "ready" || registration.copyId !== parent.copy.id || registration.stagedDirectory !== root.stagedDirectory) {
          throw new WorkspaceError("Worktree isolation requires a verified ready Git lineage for every root.");
        }
      }
    }
    for (const binding of bindings) { signal?.throwIfAborted(); validateGitObjectLayout(binding, signal); }
    if (base) {
      const saved = (await this.database()).snapshots[base.id];
      if (!saved || hash(saved) !== hash(base) || base.copyId !== parent.copy.id ||
          (parent.copy.liveBacking && base.policyRevision !== (await this.policy(agentId)).revision)) {
        throw new WorkspaceConflictError("Strict child base is stale or is not the exact persisted parent snapshot.");
      }
      if (parent.copy.liveBacking) {
        const fresh = await this.snapshotSparse(agentId, parent.copy.id, signal, false);
        if (fresh.revision !== base.revision || fresh.policyRevision !== base.policyRevision || hash(fresh.files) !== hash(base.files)) {
          throw new WorkspaceConflictError("Sparse checkout changed since the requested strict child snapshot.");
        }
        for (let index = 0; index < bindings.length; index++) {
          signal?.throwIfAborted();
          const root = parent.copy.roots[index]!;
          const current = await bindGitCheckout(this.project, root.publishDirectory, parent.checkoutMarkers![root.id]!, this.rootIdentity(parent, root, "publish"));
          assertSameGitCheckoutBinding(bindings[index]!, current);
        }
      }
    }
    signal?.throwIfAborted();
    return bindings;
  }
  private async snapshot(agentId: AgentId, cancellation?: Cancellation): Promise<WorkspaceSnapshot> {
    const signal = cancellation?.signal;
    signal?.throwIfAborted();
    const record = await this.record(agentId);
    if (record.copy.liveBacking) return this.publishLock(() => this.snapshotSparse(agentId, record.copy.id, signal), signal);
    const files = await this.scan(record, await this.policy(agentId), cancellation);
    const snapshot: WorkspaceSnapshot = { id: `snapshot-${randomUUID()}`, copyId: record.copy.id, revision: this.revision(record, files), files };
    await this.update((database) => { database.snapshots[snapshot.id] = snapshot; }, signal);
    return snapshot;
  }
  private async snapshotSparse(agentId: AgentId, copyId: string, signal?: AbortSignal, persistSnapshot = true,
    activate?: (database: Database, snapshot: WorkspaceSnapshot) => Promise<{ verify(): Promise<void>; apply(): void }>): Promise<WorkspaceSnapshot> {
    signal?.throwIfAborted();
    const record = await this.record(agentId);
    if (record.copy.id !== copyId || !record.copy.liveBacking) throw new WorkspaceConflictError("Copy changed before child snapshot capture.");
    const policy = structuredClone(await this.policy(agentId));
    const verifyAuthority = async () => {
      signal?.throwIfAborted();
      if ((await this.policy(agentId)).revision !== policy.revision) throw new WorkspacePermissionError("Read policy changed during child snapshot capture; retry.");
      await this.verifyCheckout(record);
      this.verifyRootDirectories(record);
      signal?.throwIfAborted();
    };
    const rules = [record.policy.read, policy.read];
    const images: FileImage[] = [];
    const verifyCapture = await captureLiveFiles(record.copy.roots.map(root => {
      const fileAt = (path: string): FileIdentity => ({ workspaceId: root.workspaceId, rootId: root.id, path });
      return { directory: root.publishDirectory, identity: this.rootIdentity(record, root, "publish"),
        protected: (path: string) => this.protected(root, path, root.publishDirectory),
        include: async (path: string, kind: "file" | "directory") => {
          const file = fileAt(path);
          const allow = this.outcome(record, file, true, policy) === "allow";
          if (kind === "directory" && !allow) return rules.every(rule => this.traverse(rule, file));
          if (!allow) return false;
          try { await this.readPermission(record, file, kind === "directory" ? "list" : "read", policy); return true; }
          catch (error) { if (error instanceof WorkspacePermissionError) return false; throw error; }
        },
        storeFile: async (path: string, bytes: Buffer, mode: number) => { images.push(await this.capturedImage(fileAt(path), bytes, mode)); },
      };
    }), this.maximum, signal).catch(async (error: unknown) => {
      // Do not report a scan diagnostic for authority that changed during capture.
      await verifyAuthority();
      throw error;
    });
    const files = ordered(images);
    const snapshot: WorkspaceSnapshot = { id: `snapshot-${randomUUID()}`, copyId, revision: this.revision(record, files), policyRevision: policy.revision, files };
    await this.update(async (database) => {
      const current = database.copies[copyId];
      if (database.agents[agentId] !== copyId || !current || hash(current) !== hash(record)) throw new WorkspaceConflictError("Copy changed during child snapshot capture.");
      if (activate) {
        await verifyAuthority();
        const activation = await activate(database, snapshot);
        signal?.throwIfAborted();
        await verifyCapture(true);
        signal?.throwIfAborted();
        await activation.verify();
        signal?.throwIfAborted();
        verifyCapture.verifyFinal();
        activation.apply();
      } else {
        await verifyCapture();
        await verifyAuthority();
        if (persistSnapshot) database.snapshots[snapshot.id] = snapshot;
      }
    }, signal);
    return snapshot;
  }
  private async createChild(agentId: AgentId, base: WorkspaceSnapshot, policy: PolicySnapshot, options?: ChildCopyOptions, locked = false): Promise<WorkingCopy> {
    if (!agentId || ["__proto__", "constructor", "prototype"].includes(agentId)) throw new WorkspaceError("Invalid agent ID.");
    if (options !== undefined && (options === null || typeof options !== "object" || Object.keys(options).some((key) => key !== "requireDetachedGit" && key !== "signal") ||
        (options.requireDetachedGit !== undefined && typeof options.requireDetachedGit !== "boolean") ||
        (options.signal !== undefined && typeof options.signal.throwIfAborted !== "function"))) throw new WorkspaceError("Invalid child copy options.");
    const signal = options?.signal;
    signal?.throwIfAborted();
    const database = await this.database();
    const saved = database.snapshots[base.id];
    const parent = database.copies[base.copyId];
    if (options?.requireDetachedGit && !locked && parent?.copy.liveBacking) {
      return this.publishLock(() => this.createChild(agentId, base, policy, options, true), signal);
    }
    signal?.throwIfAborted();
    const effective = await this.policy(agentId);
    signal?.throwIfAborted();
    if (!saved || hash(saved) !== hash(base) || !parent || effective.revision !== policy.revision || policy.agentId !== agentId) throw new WorkspaceError("Child needs a broker snapshot and current policy.");
    if (database.agents[agentId]) throw new WorkspaceError("Agent already has a working copy.");
    const verifySparseBase = async () => {
      signal?.throwIfAborted();
      const current = await this.record(parent.copy.agentId);
      if (current.copy.id !== parent.copy.id || current.copy.liveBacking !== parent.copy.liveBacking) throw new WorkspaceConflictError("Sparse parent copy changed; capture a new child base.");
      signal?.throwIfAborted();
      const active = await this.policy(parent.copy.agentId);
      signal?.throwIfAborted();
      if (!saved.policyRevision || active.revision !== saved.policyRevision) throw new WorkspacePermissionError("Sparse parent read policy changed; capture a new child base.");
      return active;
    };
    let strictBindings: readonly GitCheckoutBinding[] = [];
    if (options?.requireDetachedGit) {
      // Every root, the exact persisted sparse snapshot, and all Git identities are checked before any stage exists.
      strictBindings = await this.preflightDetachedGit(parent.copy.agentId, saved, signal);
      if (parent.copy.liveBacking) await verifySparseBase();
    }
    const sparseParentPolicy = parent.copy.liveBacking ? await verifySparseBase() : undefined;
    signal?.throwIfAborted();
    const id = `copy-${randomUUID()}`;
    const directory = join(this.copiesDirectory, id);
    const requiresGitCheck = parent.copy.liveBacking ? options?.requireDetachedGit === true : parent.copy.roots.some(root => !!parent.gitRegistrations?.[root.id]);
    let mayHaveSeeded = false, seedInFlight = false;
    const owned = new Map<string, ChildSeedEntry>();
    try {
      const allocation = await this.reserveChildStage(agentId, id, parent, requiresGitCheck);
      signal?.throwIfAborted();
      await this.publishChildStage(agentId, id);
      const roots: RootMapping[] = [];
      const gitRegistrations: Record<string, string> = {};
      for (const root of parent.copy.roots) {
        signal?.throwIfAborted();
        const stagedDirectory = join(directory, hash(root.id));
        const baseRegistrationId = parent.copy.liveBacking ? undefined : parent.gitRegistrations?.[root.id];
        if (baseRegistrationId) {
          if (!this.git) throw new WorkspaceError("Child copy requires the parent's built-in Git adapter.");
          const result = await this.git.prepare({ sourceDirectory: root.stagedDirectory, stagedDirectory, copyId: id, baseRegistrationId, ...(signal ? { signal } : {}) });
          if (result.kind !== "git") throw new WorkspaceError("Child detached worktree preparation lost its Git lineage.");
          gitRegistrations[root.id] = result.registration.id;
        } else if (options?.requireDetachedGit && parent.copy.liveBacking) {
          if (!this.git) throw new WorkspaceError("Worktree isolation requires the built-in detached Git adapter.");
          const binding = strictBindings[parent.copy.roots.indexOf(root)];
          if (!binding) throw new WorkspaceError("Strict sparse Git binding is missing for an approved root.");
          const result = await this.git.prepare({ sourceDirectory: root.publishDirectory, stagedDirectory, copyId: id, expectedCheckout: binding, ...(signal ? { signal } : {}) });
          if (result.kind !== "git") throw new WorkspaceError("Worktree isolation requires a Git checkout for every sparse root; no directory fallback is allowed.");
          gitRegistrations[root.id] = result.registration.id;
        }
        const logicalPrefix = this.logicalPrefix(root);
        if (logicalPrefix === undefined) throw new WorkspaceError("Parent root mapping lacks a logical prefix; recreate the parent copy.");
        roots.push({ ...root, logicalPrefix, publishDirectory: root.stagedDirectory, publishTargetId: `staging:${parent.copy.id}:${root.id}`, stagedDirectory,
          writable: policy.write.some((rule) => rule.rootId === root.id && rule.effect !== "deny") });
      }
      const identities = this.captureIdentities(roots);
      for (const root of roots) {
        if (!sameInode(identities[root.id]!.staged, allocation.roots[hash(root.id)]!)) throw new WorkspaceConflictError("Child stage root changed during allocation.");
      }
      const record: CopyRecord = { copy: { id, agentId, workspaceId: parent.copy.workspaceId, kind: Object.keys(gitRegistrations).length ? "git" : "directory", roots, baselineRevision: "initial", revision: "initial" }, baseline: [], policy: structuredClone(policy), identities, parentCopyId: parent.copy.id, parentSnapshotId: saved.id, childStageIdentity: allocation.stage, ...(Object.keys(gitRegistrations).length ? { gitRegistrations } : {}) };
      const parentPolicy = sparseParentPolicy ?? await this.policy(parent.copy.agentId);
      for (const image of saved.files) {
        signal?.throwIfAborted();
        if (decision(parentPolicy.read, image.file) !== "allow" || decision(policy.read, image.file) !== "allow") continue;
        await this.permission(record, image.file, "read", "staged", effective);
        signal?.throwIfAborted();
        if (!mayHaveSeeded) {
          // A crash or lost acknowledgement in this window may leave a seed conflict.
          // Don't let a restart treat unknown contents as safe cleanup input.
          await this.update(database => { this.childCleanupPhase(database, id, agentId, "staged").phase = "seeding"; });
          mayHaveSeeded = true;
        }
        if (requiresGitCheck) {
          await this.replace(record, image, "staged", absent(image.file), undefined, undefined, signal);
        } else {
          if (image.version.kind !== "file") throw new WorkspaceConflictError("Child seed snapshot contains a non-file entry.");
          const bytes = await this.bytes(image);
          signal?.throwIfAborted();
          seedInFlight = true;
          const { sha256, mode, sizeBytes } = image.version;
          this.seedDirectoryChild(id, allocation, hash(image.file.rootId), image.file.path, bytes, { sha256, mode, sizeBytes }, owned, signal);
          seedInFlight = false;
        }
        record.baseline.push(image);
        signal?.throwIfAborted();
      }
      record.baseline = ordered(record.baseline);
      record.copy = { ...record.copy, baselineRevision: hash(record.baseline), revision: "" };
      record.copy = { ...record.copy, revision: this.revision(record, record.baseline) };
      if (sparseParentPolicy) await verifySparseBase();
      signal?.throwIfAborted();
      if (!requiresGitCheck) record.childSeedEvidence = { depot: allocation.depot };
      const activate = (database: Database) => {
        this.childCleanupPhase(database, id, agentId, mayHaveSeeded ? "seeding" : "staged");
        signal?.throwIfAborted();
        delete database.childCleanups![id];
        database.copies[id] = record;
        database.agents[agentId] = id;
      };
      if (options?.requireDetachedGit && parent.copy.liveBacking) {
        await this.snapshotSparse(parent.copy.agentId, parent.copy.id, signal, false, async (database, fresh) => {
          if (fresh.revision !== saved.revision || fresh.policyRevision !== saved.policyRevision || hash(fresh.files) !== hash(saved.files)) {
            throw new WorkspaceConflictError("Sparse checkout changed during detached child preparation; the child was not activated.");
          }
          if (database.agents[parent.copy.agentId] !== parent.copy.id || !database.snapshots[saved.id] || hash(database.snapshots[saved.id]) !== hash(saved) || database.agents[agentId]) {
            throw new WorkspaceConflictError("Sparse child activation lost its exact persisted parent base.");
          }
          const currentChildPolicy = await this.policy(agentId);
          if (currentChildPolicy.revision !== policy.revision) throw new WorkspacePermissionError("Child policy changed during strict preparation; no child copy was activated.");
          return {
            verify: async () => {
              for (let index = 0; index < strictBindings.length; index++) {
                signal?.throwIfAborted();
                const root = parent.copy.roots[index]!;
                const binding = strictBindings[index]!;
                assertSameGitCheckoutBinding(binding, await bindGitCheckout(this.project, root.publishDirectory, binding.marker, binding.sourceIdentity));
              }
            },
            apply: () => activate(database),
          };
        });
      } else await this.update(activate, signal, requiresGitCheck ? undefined : async exchange => {
        // Verify at the actual metadata exchange, after all asynchronous preparation.
        signal?.throwIfAborted();
        this.verifyChildSeedForActivation(id, allocation, owned, signal);
        signal?.throwIfAborted();
        exchange();
      });
      signal?.throwIfAborted();
      await this.emit(record.copy);
      signal?.throwIfAborted();
      return record.copy;
    } catch (error) {
      try {
        const blocked = mayHaveSeeded && (seedInFlight || error instanceof WorkspaceConflictError || error instanceof AtomicMutationConflictError);
        const copyId = await this.takeChildCleanupCustody(agentId, id, { blocked });
        if (copyId) await this.finishChildCleanup(copyId);
      } catch (cleanup) {
        try { this.options.onObserverError?.(cleanup); } catch { /* Preserve the preparation error. */ }
      }
      throw error;
    }
  }
  private async resolveTarget(request: OperationRequest, policy: PolicySnapshot): Promise<ResolvedTarget> {
    if (request.agentId !== policy.agentId) throw new WorkspacePermissionError("Target resolver policy scope mismatch.");
    if (request.target.kind === "thread") {
      if (!this.options.resolveThreadTarget) throw new WorkspaceError("Thread targets require the session target resolver.");
      return this.options.resolveThreadTarget(request, policy);
    }
    const record = await this.record(request.agentId, request.target.copyId);
    if (request.target.kind === "command") {
      if (record.copy.liveBacking) {
        if ((await this.database()).agents[request.agentId] !== record.copy.id) throw new WorkspaceConflictError("Sparse command copy changed.");
        return this.withSparseCheckout(record, async () => this.sparseCommandTarget(record, request, policy));
      }
      const cwd = request.target.cwd;
      if (cwd.workspaceId !== record.copy.workspaceId || !record.copy.roots.some((root) => root.id === cwd.rootId) || protectedRelative(cwd.path, this.options.sandboxSettings)) throw new WorkspacePermissionError("Command cwd is outside the copy.");
      const root = record.copy.roots.find((candidate) => candidate.id === cwd.rootId)!;
      this.root(record, cwd, true);
      const path = join(root.stagedDirectory, safeRelative(cwd.path, true));
      const entry = sourceEntry(root.stagedDirectory, cwd.path, { rootIdentity: this.rootIdentity(record, root, "staged") });
      if (entry.kind !== "directory") throw new WorkspaceError("Command cwd is not a pinned directory.");
      return { reference: request.target, canonicalPaths: [path], fingerprint: hash({ target: request.target, path, dev: entry.dev, ino: entry.ino, revision: (await this.current(request.agentId)).revision }) };
    }
    const directoryOperation = request.operation === "list" || request.operation === "search";
    const file = request.target.file;
    if (directoryOperation && file.path !== "" && file.path.split("/").length > LIST_ENUMERATION_BUDGET.depth) {
      throw new WorkspaceBudgetError("Workspace enumeration exceeds its directory-depth budget.");
    }
    const root = this.root(record, file, directoryOperation);
    const area = request.target.area;
    const rules = request.operation === "write" || request.operation === "publish" ? "write" : "read";
    if (record.copy.liveBacking) return this.withSparseCheckout(record, async () => {
      this.assertNoRestrictiveAlias(record, root, file, area, rules, policy);
      const { path, entry, preimage } = this.sparseTarget(record, file, directoryOperation, this.createsFile(request));
      if (entry.kind === "directory" && !directoryOperation) throw new WorkspaceError("Directory targets are only supported for list/search operations.");
      return { reference: request.target, canonicalPaths: [path], fingerprint: hash({ target: request.target, preimage }) };
    });
    this.assertNoRestrictiveAlias(record, root, file, area, rules, policy);
    const source = area === "staged" ? root.stagedDirectory : root.publishDirectory;
    const path = join(source, request.target.file.path);
    const entry = sourceEntry(source, request.target.file.path, { rootIdentity: this.rootIdentity(record, root, request.target.area) });
    if (entry.kind === "directory" || request.operation === "list" || request.operation === "search") {
      if (entry.kind === "directory" && !directoryOperation) throw new WorkspaceError("Directory targets are only supported for list/search operations.");
      return { reference: request.target, canonicalPaths: [path], fingerprint: hash({ target: request.target, path,
        version: { kind: entry.kind, dev: entry.dev, ino: entry.ino, mode: entry.mode, size: entry.size, mtime: entry.mtime, ctime: entry.ctime } }) };
    }
    const image = await this.image(record, request.target.file, request.target.area);
    return { reference: request.target, canonicalPaths: [path], fingerprint: hash({ target: request.target, path, version: image.version }) };
  }
  private sparsePreimage(path: string, entry: NativeEntry, parent?: RootIdentities["publish"]): string {
    const version = entry.kind === "file" ? readableFingerprint(entry) : { kind: entry.kind, dev: entry.dev, ino: entry.ino };
    return hash({ path, parent, version });
  }
  private createsFile(request: OperationRequest): boolean {
    return request.operation === "write" && request.toolId === "write" && request.target.kind === "file" && request.target.area === "staged" &&
      (typeof request.parameters.content === "string" || typeof request.parameters.sha256 === "string");
  }
  private missingParentProof(source: string, rootIdentity: RootIdentities["publish"], file: FileIdentity): MissingParentProof {
    const components = file.path.split("/").slice(0, -1);
    const native = nativeSafety();
    let pin = pinDirectory(source, rootIdentity);
    try {
      for (const [index, component] of components.entries()) {
        let child;
        try { child = native.pinAt(pin.fd, component, false); }
        catch (error) {
          if (!isCode(error, "ENOENT")) throw error;
          return { ancestor: components.slice(0, index).join("/"), identity: { dev: pin.dev, ino: pin.ino }, components: components.slice(index) };
        }
        native.close(pin.fd);
        pin = child;
      }
    } finally { native.close(pin.fd); }
    throw new WorkspaceConflictError(`Missing live parent changed during resolution: ${file.path}`);
  }
  private sparseTarget(record: CopyRecord, file: FileIdentity, directory = false, bindMissing = false) {
    const { source, rootIdentity } = this.location(record, this.root(record, file, directory), "publish");
    const path = join(source, file.path);
    const { entry, parent } = sourceTarget(source, file.path, { rootIdentity });
    const missingParent = bindMissing && !parent && entry.kind === "absent" ? this.missingParentProof(source, rootIdentity, file) : undefined;
    return { path, entry, parent, missingParent,
      preimage: missingParent ? hash({ path, missingParent }) : this.sparsePreimage(path, entry, parent) };
  }
  private assertMissingParent(record: CopyRecord, file: FileIdentity, proof: MissingParentProof): void {
    const current = this.sparseTarget(record, file, false, true).missingParent;
    if (!current || hash(current) !== hash(proof)) {
      throw new WorkspaceConflictError(`Missing live parent changed: ${file.path}`);
    }
  }
  private sparseAbsentRow(record: CopyRecord, file: FileIdentity, parent: RootIdentities["publish"]): SparsePublishPreimage {
    const path = join(this.root(record, file).publishDirectory, file.path);
    return { file, parent, fingerprint: this.sparsePreimage(path, { kind: "absent" }, parent) };
  }
  private assertSparseProof(authorization: AuthorizedOperation, path: string, preimage: string): void {
    if (authorization.target.fingerprint !== hash({ target: authorization.request.target, preimage }) ||
        authorization.target.canonicalPaths[0] !== path) throw new WorkspaceConflictError("Live target changed after authorization.");
  }
  private async captureSparseOutgoing(record: CopyRecord, file: FileIdentity, target = this.sparseTarget(record, file)): Promise<{ before: FileImage; outgoing: SparsePublishPreimage }> {
    const { path, preimage, entry, parent } = target;
    if (!parent) throw new WorkspaceConflictError(`Sparse live writes require an existing project parent directory: ${file.path}`);
    this.assertSparseOwnedParent(record, file, parent);
    // An editor's same-byte replacement is not the addition installed with these directories.
    const created = record.sparseCreatedFiles?.[fileKey(file)];
    if (created !== undefined && created !== (entry.kind === "absent" ? null : preimage)) {
      throw new WorkspaceConflictError(`Owned live addition changed outside review: ${file.path}`);
    }
    if (entry.kind === "absent") return { before: absent(file), outgoing: { file, parent, fingerprint: preimage } };
    if (entry.kind !== "file") throw new WorkspaceConflictError(`Live destination is not a regular file: ${file.path}`);
    const { source, rootIdentity } = this.location(record, this.root(record, file), "publish");
    const captured = await readSource(source, file.path, this.maximum, { rootIdentity, verifyFile: (actual, actualParent) => {
      if (this.sparsePreimage(path, actual, actualParent) !== preimage) throw new WorkspaceConflictError(`Live destination identity changed: ${file.path}`);
    } });
    return { before: await this.capturedImage(file, captured.bytes, captured.mode), outgoing: {
      file, parent: captured.parent, fingerprint: this.sparsePreimage(path, captured.entry, captured.parent),
      identity: { dev: captured.entry.dev!, ino: captured.entry.ino! },
    } };
  }
  private async readFile(agentId: AgentId, file: FileIdentity, options: WorkspaceReadOptions): Promise<FileRead> {
    options.signal?.throwIfAborted();
    if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 0) throw new WorkspaceError("Invalid read budget.");
    if (options.maxSourceBytes !== undefined && (!Number.isSafeInteger(options.maxSourceBytes) || options.maxSourceBytes < 1)) throw new WorkspaceError("Invalid source read budget.");
    if (options.allowOnly !== undefined && typeof options.allowOnly !== "boolean") throw new WorkspaceError("Invalid allowOnly option.");
    if (options.allowOnly && options.authorization) throw new WorkspacePermissionError("allowOnly reads cannot use an authorization.");
    const record = await this.record(agentId, options.copyId);
    if (record.copy.liveBacking) file = { ...file };
    const policy = await this.policy(agentId);
    this.root(record, file);
    // Authoritative allow-only gate: both creation ceiling and current policy, before any read or approval.
    if (options.allowOnly && this.outcome(record, file, true, policy) !== "allow") throw new WorkspacePermissionError(`read is not allowed without approval: ${file.path}`);
    let authorization = options.authorization;
    if (!authorization && !options.allowOnly && this.outcome(record, file, true, policy) === "prompt" && this.options.authorizeOperation) {
      authorization = await this.options.authorizeOperation({ id: randomUUID(), agentId, operation: "read", toolId: "read",
        target: { kind: "file", file, copyId: record.copy.id, area: "staged" },
        parameters: { maxBytes: options.maxBytes, ...(options.range ? { startLine: options.range.startLine, ...(options.range.endLine === undefined ? {} : { endLine: options.range.endLine }) } : {}) },
      }, options);
    }
    if (authorization) {
      await this.checkAuthorization(record, authorization, ["read", "search"], file);
      const parameters = authorization.request.parameters;
      const maximum = parameters.maxBytes ?? 1024 * 1024;
      const maximumSource = parameters.maxSourceBytes ?? this.maximum;
      if (typeof maximum !== "number" || !Number.isSafeInteger(maximum) || options.maxBytes > maximum ||
          (parameters.maxSourceBytes !== undefined && (typeof maximumSource !== "number" || !Number.isSafeInteger(maximumSource) || maximumSource < 1)) ||
          (options.maxSourceBytes !== undefined && (typeof maximumSource !== "number" || !Number.isSafeInteger(maximumSource) || options.maxSourceBytes > maximumSource)) ||
          (options.range?.startLine ?? 1) !== (parameters.startLine ?? 1) || options.range?.endLine !== parameters.endLine) throw new WorkspacePermissionError("Read parameters widen or change the authorized operation.");
    }
    await this.readPermission(record, file, "read", policy, authorization);
    if (!record.copy.liveBacking) return this.captureRead(record, file, options, policy, authorization);
    options.signal?.throwIfAborted();

    let verifyParent: (() => void) | undefined;
    try {
      return await this.captureRead(record, file, options, policy, authorization, (verify) => { verifyParent = verify; });
    } finally {
      options.signal?.throwIfAborted();
      try {
        await this.verifyCheckout(record);
        this.verifyRootDirectories(record);
        options.signal?.throwIfAborted();
        // Fence both captured bytes and target-dependent errors after the checkout awaits.
        await this.revalidateSparseRead(record, file, policy, authorization);
        verifyParent?.();
      } finally { options.signal?.throwIfAborted(); }
    }
  }
  private async revalidateSparseRead(record: CopyRecord, file: FileIdentity, policy: PolicySnapshot, authorization?: AuthorizedOperation): Promise<void> {
    if (authorization) {
      // The read already reserved this original proof. A verifier failure may itself carry target details.
      try { await this.options.revalidateAuthorization!(authorization); }
      catch { throw new WorkspacePermissionError("Read authorization is stale."); }
    }
    const latest = await this.policy(record.copy.agentId);
    const outcome = this.outcome(record, file, true, latest);
    if (latest.revision !== policy.revision || (authorization && latest.revision !== authorization.policyRevision) ||
        outcome === "deny" || (outcome !== "allow" && !authorization)) throw new WorkspacePermissionError("Read policy changed during execution.");
    if (authorization) {
      // The broker resolves the target before its own checkout check. Recheck only metadata at release.
      const { path, preimage } = this.sparseTarget(record, file);
      this.assertSparseProof(authorization, path, preimage);
    }
  }
  private async captureRead(record: CopyRecord, file: FileIdentity, options: WorkspaceReadOptions, policy: PolicySnapshot, authorization?: AuthorizedOperation, bindSparseParent?: (verify: () => void) => void): Promise<FileRead> {
    const agentId = record.copy.agentId;
    const area = this.readArea(record);
    const { source: directory, rootIdentity } = this.location(record, this.root(record, file), area);
    const path = join(directory, file.path);
    const verifyFile = authorization && record.copy.liveBacking ? (entry: NativeEntry, parent: RootIdentities["publish"]) =>
      this.assertSparseProof(authorization, path, this.sparsePreimage(path, entry, parent)) : undefined;
    const verifySearchMetadata = authorization && authorization.request.operation === "search" && !record.copy.liveBacking
      ? (entry: NativeEntry) => {
        const version = { kind: entry.kind, dev: entry.dev, ino: entry.ino, mode: entry.mode, size: entry.size, mtime: entry.mtime, ctime: entry.ctime };
        if (hash({ target: authorization.request.target, path, version }) !== authorization.target.fingerprint) {
          throw new WorkspaceConflictError("Search target changed during capture.");
        }
      } : undefined;
    const verifyCapturedFile = verifySearchMetadata
      ? (entry: NativeEntry) => verifySearchMetadata(entry)
      : undefined;
    let verifyParent: (() => void) | undefined;
    const verifyStagedCapture = async () => {
      if (authorization) await this.options.revalidateAuthorization!(authorization);
      else {
        const latest = await this.policy(agentId);
        if (latest.revision !== policy.revision || (options.allowOnly && this.outcome(record, file, true, latest) !== "allow")) throw new WorkspacePermissionError("Read policy changed during execution.");
      }
      verifyParent?.();
    };
    const authorizedSourceLimit = authorization?.request.parameters.maxSourceBytes;
    const sourceLimit = Math.min(this.maximum, options.maxSourceBytes ?? (typeof authorizedSourceLimit === "number" ? authorizedSourceLimit : this.maximum));
    const captured = await readSource(directory, file.path, sourceLimit, {
      rootIdentity, sizeDiagnostics: !authorization, ...(verifyFile ? { verifyFile } : {}),
      ...(verifyCapturedFile ? { verifyFile: verifyCapturedFile } : {}),
      ...(authorization?.request.operation === "search" ? { maxStaleRetries: 0 } : {}),
      ...(options.allowOnly ? { bindParent: bindSparseParent ?? ((verify: () => void) => { verifyParent = verify; }) } : {}),
    }).catch(async (error: unknown) => {
      if (!record.copy.liveBacking && isCode(error, "EFBIG")) await verifyStagedCapture();
      throw error;
    });
    const fingerprint = readableFingerprint(captured.entry);
    if (!record.copy.liveBacking && authorization?.request.operation !== "search") {
      const image = await this.made(file, captured.bytes, captured.mode);
      if (authorization && hash({ target: authorization.request.target, path: authorization.target.canonicalPaths[0], version: image.version }) !== authorization.target.fingerprint) throw new WorkspaceConflictError("Read target changed after authorization.");
    }
    const source = text(captured.bytes);
    if (source === undefined) throw new WorkspaceError("Binary files cannot be read as text.");
    let selected = source;
    if (options.range) {
      const { startLine, endLine } = options.range;
      if (!Number.isSafeInteger(startLine) || startLine < 1 || (endLine !== undefined && (!Number.isSafeInteger(endLine) || endLine < startLine))) throw new WorkspaceError("Invalid line range.");
      selected = lines(source).slice(startLine - 1, endLine).join("");
    }
    const bytes = Buffer.from(selected);
    let bounded = bytes.subarray(0, options.maxBytes);
    while (bounded.length && text(bounded) === undefined) bounded = bounded.subarray(0, bounded.length - 1);
    options.signal?.throwIfAborted();
    if (!record.copy.liveBacking) await verifyStagedCapture();
    return { file, copyId: record.copy.id, fingerprint, sizeBytes: captured.bytes.length, text: bounded.toString("utf8"), truncated: bytes.length > bounded.length, ...(options.range ? { range: options.range } : {}) };
  }
  /** `pinned` (internal callers only): evaluate against this exact policy snapshot instead of re-reading. */
  private async list(agentId: AgentId, copyId: string, options: WorkspaceListOptions = {}, pinned?: PolicySnapshot): Promise<readonly ReadableFile[]> {
    const record = await this.record(agentId, copyId);
    const policy = pinned ?? await this.policy(agentId);
    const authorization = options.authorization;
    if (authorization) await this.checkAuthorization(record, authorization, ["list", "search"]);
    const scope = authorization?.request.target;
    if (scope && scope.kind !== "file") throw new WorkspacePermissionError("Listing needs a file/directory target.");
    if (scope) await this.readPermission(record, scope.file, "list", policy, authorization);
    return this.withSparseCheckout(record, () => this.listBacking(record, copyId, policy, options, scope, authorization));
  }
  private async listBacking(record: CopyRecord, copyId: string, policy: PolicySnapshot, options: WorkspaceListOptions, scope?: Extract<OperationRequest["target"], { kind: "file" }>, authorization?: AuthorizedOperation): Promise<readonly ReadableFile[]> {
    const agentId = record.copy.agentId;
    const result: ReadableFile[] = [];
    const budget = createEnumerationBudget(LIST_ENUMERATION_BUDGET.entries, LIST_ENUMERATION_BUDGET.depth, LIST_ENUMERATION_BUDGET.inspections);
    for (const root of record.copy.roots) {
      if (scope && scope.file.rootId !== root.id) continue;
      const coveredPrompt = (rules: readonly RootRule[], file: FileIdentity): boolean => !!scope &&
        decision(rules, scope.file) !== "deny" && !rules.some((rule) => rule.rootId === file.rootId && rule.effect === "prompt" &&
          prefixMatches(rule.relativePrefix, file.path) && !prefixMatches(rule.relativePrefix, scope.file.path));
      const { source, rootIdentity } = this.location(record, root, this.readArea(record));
      const scopedPath = scope?.file.path;
      const verifyMetadataProof = (entry: NativeEntry, path: string): void => {
        const version = { kind: entry.kind, dev: entry.dev, ino: entry.ino, mode: entry.mode, size: entry.size, mtime: entry.mtime, ctime: entry.ctime };
        if (hash({ target: authorization!.request.target, path, version }) !== authorization!.target.fingerprint) throw new WorkspaceConflictError("List target changed during enumeration.");
      };
      const verifyPrefix = authorization && scopedPath ? (entry: NativeEntry, parent: RootIdentities["publish"]) => {
        const path = join(source, scopedPath);
        if (record.copy.liveBacking) this.assertSparseProof(authorization, path, this.sparsePreimage(path, entry, parent));
        else verifyMetadataProof(entry, path);
      } : undefined;
      if (authorization && scopedPath === "" && !record.copy.liveBacking) verifyMetadataProof(sourceEntry(source, "", { rootIdentity }), source);
      await enumerate(source, (path, directory) => {
        if (this.protected(root, path, source)) return false;
        if (scope && !prefixMatches(scope.file.path, path) && !(directory && prefixMatches(path, scope.file.path))) return false;
        const file = { workspaceId: root.workspaceId, rootId: root.id, path };
        return [policy.read, record.policy.read].every((rules) => {
          const effect = decision(rules, file);
          return effect === "allow" || (effect === "prompt" && coveredPrompt(rules, file)) || (directory && this.traverse(rules, file));
        });
      }, { ...options, budget, rootIdentity, rejectUnsafe: !record.copy.liveBacking,
        prefix: scopedPath ?? "",
        ...(record.copy.liveBacking ? { skipHardlinks: true, skip: (path: string) => this.protected(root, path, source) } : {}),
        ...(verifyPrefix ? { verifyPrefix } : {}),
        onFile: async (path, entry) => {
          const file = { workspaceId: root.workspaceId, rootId: root.id, path };
          try { await this.readPermission(record, file, "list", policy, authorization); }
          catch (error) {
            if (record.copy.liveBacking && error instanceof WorkspacePermissionError) return;
            throw error;
          }
          result.push({ file, copyId, fingerprint: readableFingerprint(entry), sizeBytes: entry.size! });
        },
      });
    }
    options.signal?.throwIfAborted();
    if (authorization) await this.options.revalidateAuthorization!(authorization);
    else if ((await this.policy(agentId)).revision !== policy.revision) throw new WorkspacePermissionError("Listing policy changed during execution.");
    return result;
  }
  private async complete(agentId: AgentId, query: string, limit: number, options?: PathCompletionOptions): Promise<readonly PathCompletion[]> {
    if (!Number.isSafeInteger(limit) || limit < 0 || query.includes("\\") || query.startsWith("/") || query.split("/").includes("..")) throw new WorkspaceError("Invalid completion request.");
    const record = await this.record(agentId);
    const policy = await this.policy(agentId);
    return this.withSparseCheckout(record, () => options?.match === "exact" ? this.completeExact(agentId, record, policy, query, limit, options) :
      this.completeFromList(agentId, record, policy, query, limit, options));
  }
  private async completeFromList(agentId: AgentId, record: CopyRecord, policy: PolicySnapshot, query: string, limit: number, options?: PathCompletionOptions): Promise<readonly PathCompletion[]> {
    // Same snapshot for the listing and the folder check; a later change is caught by the fence below.
    const files = await this.list(agentId, record.copy.id, {}, policy);
    const candidates = new Map<string, PathCompletion>();
    for (const item of files) {
      const pieces = item.file.path.split("/");
      for (let i = 1; i <= pieces.length; i++) {
        const path = pieces.slice(0, i).join("/");
        const directory = i < pieces.length;
        // Filters run before the limit so later matches are never cut off.
        // A dot-prefixed segment hides itself and everything below it.
        if (options?.hidden === "exclude" && pieces[i - 1]!.startsWith(".")) break;
        if (directory && options?.kind === "file") continue;
        if (!directory && options?.kind === "directory") continue;
        const display = `${path}${directory ? "/" : ""}`;
        const matches = options?.match === "name-or-path"
          ? path.toLocaleLowerCase("en").includes(query.toLocaleLowerCase("en")) || pieces[i - 1]!.toLocaleLowerCase("en").includes(query.toLocaleLowerCase("en"))
          : display.startsWith(query);
        const file = { ...item.file, path };
        // A folder that is only traversable toward a permitted child (prompt/deny itself) is not suggested.
        const key = fileKey(file);
        if (!matches || candidates.has(key) || (directory && this.outcome(record, file, true, policy) !== "allow")) continue;
        if (directory && record.copy.liveBacking) {
          try { await this.readPermission(record, file, "list", policy); }
          catch (error) { if (error instanceof WorkspacePermissionError) continue; throw error; }
        }
        candidates.set(key, { file, display, directory });
      }
    }
    const result = [...candidates.values()].sort((a, b) => a.display.localeCompare(b.display, "en") || a.file.rootId.localeCompare(b.file.rootId, "en")).slice(0, limit);
    if ((await this.policy(agentId)).revision !== policy.revision) throw new WorkspacePermissionError("Completion policy changed during execution.");
    return result;
  }
  /**
   * Exact mode: probes only `query` (a trailing `/` is ignored) in each approved root, metadata only, no tree scan.
   * Policy-denied, protected, hidden-excluded, absent or wrong-kind entries are omitted; integrity problems
   * (symlink/hardlink/special, identity races) throw rather than returning a partial answer.
   */
  private async completeExact(agentId: AgentId, record: CopyRecord, policy: PolicySnapshot, query: string, limit: number, options: PathCompletionOptions): Promise<readonly PathCompletion[]> {
    const path = query.endsWith("/") ? query.slice(0, -1) : query;
    safeRelative(path);
    const pieces = path.split("/");
    if (options.hidden === "exclude" && pieces.some((piece) => piece.startsWith("."))) return [];
    const result: PathCompletion[] = [];
    for (const root of record.copy.roots) {
      if (result.length >= limit) break;
      const { source, rootIdentity } = this.location(record, root, this.readArea(record));
      const file = { workspaceId: root.workspaceId, rootId: root.id, path };
      // Same gates as the listing walk: no protected ancestor, each ancestor traversable under both rule sets.
      let reachable = true;
      for (let i = 1; i <= pieces.length && reachable; i++) {
        const prefix = pieces.slice(0, i).join("/");
        if (this.protected(root, prefix, source)) reachable = false;
        else if (i < pieces.length) {
          const ancestor = { ...file, path: prefix };
          reachable = [policy.read, record.policy.read].every((rules) => this.traverse(rules, ancestor));
        }
      }
      if (!reachable || this.outcome(record, file, true, policy) !== "allow") continue;
      try { await this.readPermission(record, file, "list", policy); }
      catch (error) { if (error instanceof WorkspacePermissionError) continue; throw error; }
      const identity = { rootIdentity };
      // A non-directory ancestor means the path does not exist in this root (not an integrity failure).
      const parentPath = pieces.slice(0, -1).join("/");
      if (parentPath && sourceEntry(source, parentPath, identity).kind !== "directory") continue;
      const entry = sourceEntry(source, path, identity);
      if (entry.kind === "absent") continue;
      const directory = entry.kind === "directory";
      if (!directory) readableFingerprint(entry); // regular single-link file identity or fail closed
      if ((options.kind === "file" && directory) || (options.kind === "directory" && !directory)) continue;
      result.push({ file, display: directory ? `${path}/` : path, directory });
    }
    const latest = await this.policy(agentId);
    if (latest.revision !== policy.revision || result.some((item) => this.outcome(record, item.file, true, latest) !== "allow")) throw new WorkspacePermissionError("Completion policy changed during execution.");
    return result;
  }
  private async preview(agentId: AgentId, options: PreviewReadableFilesOptions): Promise<readonly PathCompletion[]> {
    const limit = Math.min(options.limit, 10);
    if (!Number.isSafeInteger(limit) || limit <= 0 || !isAbsolute(options.cwd)) return [];
    options.signal?.throwIfAborted();
    const record = await this.record(agentId);
    return this.withSparseCheckout(record, () => this.previewBacking(record, options, limit));
  }
  private async previewBacking(record: CopyRecord, options: PreviewReadableFilesOptions, limit: number): Promise<readonly PathCompletion[]> {
    const agentId = record.copy.agentId;
    const policy = await this.policy(agentId);
    const cwd = resolve(options.cwd);
    // Only the approved root that is exactly the Pi cwd; fail closed when none or ambiguous.
    const matches = record.copy.roots.filter((root) => resolve(root.publishDirectory) === cwd);
    if (matches.length !== 1) return [];
    const root = matches[0]!;
    const { source, rootIdentity } = this.location(record, root, this.readArea(record));
    const readable = async (path: string): Promise<boolean> => {
      try {
        safeRelative(path);
        const file = { workspaceId: root.workspaceId, rootId: root.id, path };
        if (this.protected(root, path, source) || this.outcome(record, file, true, policy) !== "allow") return false;
        await this.readPermission(record, file, "list", policy);
        return true;
      } catch { return false; }
    };
    const preferred: string[] = [];
    const budget = createEnumerationBudget(PREVIEW_ENUMERATION_BUDGET.entries, PREVIEW_ENUMERATION_BUDGET.depth, PREVIEW_ENUMERATION_BUDGET.inspections);
    for (const item of options.preferred.slice(0, 8)) {
      options.signal?.throwIfAborted();
      if (typeof item?.path !== "string" || item.path.split("/").length > PREVIEW_ENUMERATION_BUDGET.depth || (item.rootId !== undefined && item.rootId !== root.id) || preferred.includes(item.path) || (options.hidden === "exclude" && hiddenPath(item.path))) continue;
      budget.inspections += item.path.split("/").length;
      if (budget.inspections > budget.maxInspections || !await readable(item.path)) continue;
      // Exact no-follow check; symlinks/specials/absent are dropped.
      try { if (sourceEntry(source, item.path, { rootIdentity }).kind !== "file") continue; } catch { continue; }
      preferred.push(item.path);
    }
    const shallow: { path: string; directory: boolean }[] = [];
    try {
      // Single level: the pinned no-follow walk shows each inspected entry to this callback first;
      // a readable folder is recorded and `false` stops descent. Unsafe entries are skipped.
      await enumerate(source, async (path, directory) => {
        if (shallow.length >= 64 || (options.hidden === "exclude" && hiddenPath(path)) || !await readable(path)) return false;
        if (directory) shallow.push({ path, directory });
        return !directory;
      }, { rootIdentity, budget, skipHardlinks: !!record.copy.liveBacking, ...(options.signal ? { signal: options.signal } : {}), onFile: (path) => { shallow.push({ path, directory: false }); } });
    } catch (error) { options.signal?.throwIfAborted(); if (!(error instanceof WorkspaceError) || error instanceof WorkspaceBudgetError) throw error; }
    const top = preferred.filter((path) => !path.includes("/")).map((path) => ({ path, directory: false }));
    const nested = preferred.filter((path) => path.includes("/")).map((path) => ({ path, directory: false }));
    const seen = new Set<string>();
    const result = [...top, ...shallow, ...nested].filter((entry) => !seen.has(entry.path) && !!seen.add(entry.path)).slice(0, limit)
      .map(({ path, directory }): PathCompletion => ({ file: { workspaceId: root.workspaceId, rootId: root.id, path }, display: directory ? `${path}/` : path, directory }));
    options.signal?.throwIfAborted();
    if ((await this.policy(agentId)).revision !== policy.revision) throw new WorkspacePermissionError("Preview policy changed during execution.");
    return result;
  }
  private async validateDirectory(agentId: AgentId, file: FileIdentity, copyId: string): Promise<void> {
    const record = await this.record(agentId, copyId);
    if (record.copy.id !== copyId) throw new WorkspacePermissionError("Directory belongs to a different working copy.");
    const policy = await this.policy(agentId);
    const root = this.root(record, file);
    await this.readPermission(record, file, "list", policy);
    return this.withSparseCheckout(record, async () => {
      const { source, rootIdentity } = this.location(record, root, this.readArea(record));
      const entry = sourceEntry(source, file.path, { rootIdentity });
      if (entry.kind !== "directory") throw new WorkspacePermissionError("Selected path is not an accessible directory.");
      if ((await this.policy(agentId)).revision !== policy.revision) throw new WorkspacePermissionError("Directory policy changed during validation.");
    });
  }
  private async checkWriteParameters(authorization: AuthorizedOperation, before: FileImage, image: FileImage): Promise<void> {
    const parameters = authorization.request.parameters;
    const bytes = await this.bytes(image);
    let expected: Buffer | undefined;
    let mode = before.version.kind === "file" ? before.version.mode : 0o644;
    if (typeof parameters.content === "string") expected = Buffer.from(parameters.content);
    else if (parameters.edits !== undefined || typeof parameters.oldText === "string") {
      const raw = parameters.edits ?? [{ oldText: parameters.oldText, newText: parameters.newText }];
      if (!Array.isArray(raw) || !raw.length || raw.length > 1000) throw new WorkspacePermissionError("Invalid authorized edits.");
      const edits = raw.map((edit) => {
        if (!edit || typeof edit !== "object" || Array.isArray(edit) || typeof edit.oldText !== "string" || typeof edit.newText !== "string") throw new WorkspacePermissionError("Invalid authorized edit.");
        return { oldText: edit.oldText, newText: edit.newText };
      });
      const source = text(await this.bytes(before));
      if (source === undefined) throw new WorkspacePermissionError("Authorized edit requires text.");
      expected = Buffer.from(applyExactReplacements(source, edits));
    } else if (parameters.sha256 === null && image.version.kind === "absent") return;
    else if (typeof parameters.sha256 === "string") {
      if (parameters.mode !== undefined) {
        if (typeof parameters.mode !== "number") throw new WorkspacePermissionError("Invalid authorized mode.");
        mode = parameters.mode;
      }
      if (image.version.kind === "file" && image.version.sha256 === parameters.sha256 && image.version.mode === mode) return;
    }
    if (!expected || image.version.kind !== "file" || image.version.mode !== mode || !bytes.equals(expected)) throw new WorkspacePermissionError("File image differs from authorized write parameters.");
  }
  private async authorizedWritePreimage(record: CopyRecord, policy: PolicySnapshot, authorization: AuthorizedOperation, file: FileIdentity): Promise<WriteCapture> {
    await this.permission(record, file, "write", "staged", policy, authorization);
    if (!record.copy.liveBacking) {
      const before = await this.image(record, file, "staged");
      const path = join(this.root(record, file).stagedDirectory, file.path);
      if (hash({ target: authorization.request.target, path, version: before.version }) !== authorization.target.fingerprint ||
          path !== authorization.target.canonicalPaths[0]) throw new WorkspaceConflictError("Staged file changed after authorization.");
      return { before };
    }
    // Live journal recovery must not depend on reviving a consumed prompt proof.
    await this.permission(record, file, "read", "staged", policy);
    await this.permission(record, file, "read", "publish", policy);
    await this.permission(record, file, "write", "publish", policy);
    return this.withSparseCheckout(record, async () => {
      const createsFile = this.createsFile(authorization.request);
      const target = this.sparseTarget(record, file, false, createsFile);
      this.assertSparseProof(authorization, target.path, target.preimage);
      const previous = createsFile && target.entry.kind === "absent" ? this.settledSparseParent(record, file) : undefined;
      if (previous && !sameInode(target.parent, previous)) {
        if (target.parent) this.assertOwnedReplacement(record, file, target.parent);
        const rebindParent = this.captureSparseParentRebind(await this.database(), record, file, previous);
        return { before: absent(file), rebindParent, ...(target.missingParent ? { missingParent: target.missingParent } :
          { outgoing: this.sparseAbsentRow(record, file, target.parent!) }) };
      }
      if (!target.missingParent) return this.captureSparseOutgoing(record, file, target);
      this.assertSparseOwnedParent(record, file);
      return { before: absent(file), missingParent: target.missingParent };
    });
  }
  private async writeBeforeImage(authorization: AuthorizedOperation, cancellation?: Cancellation): Promise<FileVersion> {
    cancellation?.signal?.throwIfAborted();
    const request = authorization.request;
    if (request.target.kind !== "file") throw new WorkspacePermissionError("Write authorization needs an exact file target.");
    const record = await this.record(request.agentId, request.target.copyId);
    const policy = await this.policy(request.agentId);
    if (authorization.policyRevision !== policy.revision) throw new WorkspacePermissionError("Stale write authorization.");
    await this.checkAuthorization(record, authorization, ["write"], request.target.file, false);
    if (record.copy.liveBacking) await this.requireSparseLiveQuiescence();
    const { before } = await this.authorizedWritePreimage(record, policy, authorization, request.target.file);
    await this.options.revalidateAuthorization!(authorization);
    cancellation?.signal?.throwIfAborted();
    return before.version;
  }
  private async writeStaged(authorization: AuthorizedOperation, image: FileImage, cancellation?: Cancellation): Promise<void> {
    const target = authorization.request.target;
    const record = await this.record(authorization.request.agentId, target.kind === "file" ? target.copyId : undefined);
    if (record.copy.reviewMode === "live") {
      await this.publishLock(() => this.writeAuthorized(authorization, image, cancellation), cancellation?.signal);
    } else await this.writeAuthorized(authorization, image, cancellation);
  }

  private async writeAuthorized(authorization: AuthorizedOperation, image: FileImage, cancellation?: Cancellation): Promise<void> {
    cancellation?.signal?.throwIfAborted();
    const request = authorization.request;
    if (request.operation !== "write" || request.target.kind !== "file" || request.target.area !== "staged" || fileKey(request.target.file) !== fileKey(image.file)) throw new WorkspacePermissionError("Write authorization has the wrong operation or target.");
    const record = await this.record(request.agentId, request.target.copyId);
    const policy = await this.policy(request.agentId);
    const target = await this.resolveTarget(request, policy);
    if (authorization.policyRevision !== policy.revision || target.fingerprint !== authorization.target.fingerprint || hash(target.reference) !== hash(authorization.target.reference)) throw new WorkspacePermissionError("Stale write authorization.");
    await this.checkAuthorization(record, authorization, ["write"], image.file);
    if (record.copy.liveBacking) await this.requireSparseLiveQuiescence();
    const capture = await this.authorizedWritePreimage(record, policy, authorization, image.file);
    const expected = capture.before;
    await this.checkWriteParameters(authorization, expected, image);
    if (record.copy.reviewMode === "live") {
      await this.applyLiveWrite(record, policy, authorization, capture, image, cancellation);
      return;
    }
    await this.replace(record, image, "staged", expected, async () => {
      cancellation?.signal?.throwIfAborted();
      const latest = await this.policy(request.agentId);
      if (latest.revision !== authorization.policyRevision) throw new WorkspacePermissionError("Write policy changed before replacement.");
      await this.permission(record, image.file, "write", "staged", latest, authorization);
    });
    await this.notify(request.agentId);
  }
  private capturedBaseline(record: CopyRecord, file: FileIdentity): FileImage | undefined {
    return record.baseline.find((image) => fileKey(image.file) === fileKey(file));
  }
  private baselineImage(record: CopyRecord, file: FileIdentity): FileImage {
    const baseline = this.capturedBaseline(record, file);
    if (!baseline && record.copy.liveBacking) throw new WorkspaceConflictError(`No captured live baseline for ${file.path}.`);
    return baseline ?? absent(file);
  }
  private visibleBaseline(record: CopyRecord, policy: PolicySnapshot): FileImage[] {
    return record.baseline.filter((image) => this.outcome(record, image.file, true, policy) === "allow");
  }

  private liveFiles(record: CopyRecord, baseline: readonly FileImage[], policy: PolicySnapshot): FileImage[] {
    const files = new Map(baseline.filter((image) => image.version.kind !== "absent").map((image) => [fileKey(image.file), image]));
    for (const [key, image] of Object.entries(record.liveImages ?? {})) {
      if (this.outcome(record, image.file, true, policy) !== "allow") continue;
      if (image.version.kind === "absent") files.delete(key); else files.set(key, image);
    }
    return ordered([...files.values()]);
  }

  private async assertChildPublishTarget(record: CopyRecord): Promise<void> {
    if (!record.parentCopyId) return;
    const parent = (await this.database()).copies[record.parentCopyId];
    if (parent?.copy.reviewMode === "live") throw new WorkspaceConflictError("Child changes remain staged: transfer into live root review is not supported.");
  }

  private async requireLiveQuiescence(publishRoots?: readonly string[], signal?: AbortSignal): Promise<void> {
    return this.publishLock(async () => {
      const database = await this.database();
      for (const entry of Object.values(database.journals)) {
        const { transaction } = entry;
        const record = database.copies[transaction.plan.copyId];
        if (record?.copy.reviewMode !== "live" || !["pending", "recovery-required"].includes(transaction.status)) continue;
        if (publishRoots && !transaction.plan.writes.some(({ file }) => {
          const liveRoot = this.root(record, file).publishDirectory.toLowerCase();
          return publishRoots.some(root => inside(root.toLowerCase(), liveRoot, true) || inside(liveRoot, root.toLowerCase(), true));
        })) continue;
        signal?.throwIfAborted();
        if (await this.abandonChangedUntouchedIntent(entry, record, { signal })) continue;
        signal?.throwIfAborted();
        throw new WorkspaceConflictError(`Live review requires recovery in the owning session: ${transaction.id}`);
      }
    }, signal);
  }

  private async requireSparseLiveQuiescence(): Promise<void> {
    const database = await this.database();
    for (const { transaction: { plan, status } } of Object.values(database.journals)) {
      if (!["pending", "recovery-required"].includes(status)) continue;
      if (database.copies[plan.copyId]?.copy.reviewMode === "live" || plan.kind === "live-apply" || plan.kind === "live-review") {
        // Sparse admission never reads another journal's paths to decide whether to abandon it.
        throw new WorkspaceConflictError("An unresolved live publication blocks sparse writes and review decisions. Recover it in its owning session before retrying.");
      }
    }
  }

  private async applyLiveWrite(record: CopyRecord, policy: PolicySnapshot, proof: AuthorizedOperation, { before, outgoing, missingParent, rebindParent }: WriteCapture, after: FileImage, cancellation?: Cancellation): Promise<void> {
    const sparse = record.copy.liveBacking !== undefined;
    if (!sparse) await this.requireLiveQuiescence(undefined, cancellation?.signal);
    const file = after.file;
    const root = this.root(record, file);
    const prior = record.liveImages?.[fileKey(file)];
    const baseline = this.capturedBaseline(record, file);
    const firstTouch = sparse && !baseline;
    if (firstTouch && prior) throw new WorkspaceConflictError(`Owned live baseline is missing: ${file.path}`);
    const owned = prior ?? baseline ?? (firstTouch ? before : absent(file));
    const staged = firstTouch ? absent(file) : owned;
    // Refresh only a settled file. A pending edit or a file/absence transition is not an editor baseline.
    const refreshBaseline = outgoing !== undefined && !prior && baseline?.version.kind === "file" && before.version.kind === "file" && !same(before, baseline);
    if ((!refreshBaseline && !same(before, owned)) || (!missingParent && !same(await this.image(record, file, "publish"), before)) ||
        (sparse && !same(await this.image(record, file, "staged"), staged))) {
      throw new WorkspaceConflictError(`Live file changed outside review: ${file.path}`);
    }
    if (same(before, after)) return;
    // Recovery must be able to recheck permission without reviving a consumed prompt proof.
    await this.permission(record, file, "read", "publish", policy);
    await this.permission(record, file, "write", "publish", policy);
    const plan: PublishPlan = { agentId: record.copy.agentId, copyId: record.copy.id, targetId: root.publishTargetId,
      policyRevision: policy.revision, proposalRevision: this.revision(record, this.liveFiles(record, this.visibleBaseline(record, policy), policy)),
      kind: "live-apply", expected: [before], writes: [after], ...(outgoing ? { sparseOutgoing: { schemaVersion: 1, rows: [outgoing] } } : {}) };
    await this.options.revalidateAuthorization!(proof);
    const preimage = sparse ? outgoing?.fingerprint ?? hash(missingParent) : undefined;
    const transaction = await this.persistPending(record, plan, { before: [staged], after: [after] }, cancellation?.signal,
      undefined, undefined, preimage ? { firstTouch, preimage: rebindParent ? hash({ preimage, rebindParent }) : preimage,
        ...(refreshBaseline ? { refreshBaseline: true } : {}), ...(rebindParent ? { rebindParent } : {}) } : undefined, missingParent);
    await this.apply(transaction, cancellation, proof);
    await this.commit(plan.agentId, transaction.id, { rebaseStagedDraft: false, ...cancellation });
  }

  private assertSparseBaselineRefresh(record: CopyRecord, plan: PublishPlan, staged: readonly FileImage[], write?: JournalRecord["sparseWrite"]): void {
    if (write?.refreshBaseline === undefined) return;
    const before = plan.expected[0];
    const baseline = before && this.capturedBaseline(record, before.file);
    if (!record.copy.liveBacking || write.refreshBaseline !== true || write.firstTouch || plan.kind !== "live-apply" || plan.expected.length !== 1 ||
        !before || before.version.kind !== "file" || baseline?.version.kind !== "file" || record.liveImages?.[fileKey(before.file)] ||
        !staged[0] || !same(baseline, staged[0]) || same(baseline, before)) {
      throw new WorkspaceConflictError("Sparse baseline refresh no longer matches a settled file.");
    }
  }

  private async changes(before: readonly FileImage[], after: readonly FileImage[], includeDisplayContext = false): Promise<ProposedChange[]> {
    const old = new Map(before.map((image) => [fileKey(image.file), image]));
    const next = new Map(after.map((image) => [fileKey(image.file), image]));
    const changes: ProposedChange[] = [];
    for (const key of [...new Set([...old.keys(), ...next.keys()])].sort()) {
      const file = (old.get(key) ?? next.get(key))!.file;
      const a = old.get(key) ?? absent(file);
      const b = next.get(key) ?? absent(file);
      if (same(a, b)) continue;
      const first = text(await this.bytes(a));
      const last = text(await this.bytes(b));
      const binary = first === undefined || last === undefined;
      const textDiff = binary ? [] : textChanges(first, last, includeDisplayContext);
      changes.push({ id: hash([a, b]), kind: a.version.kind === "absent" ? "add" : b.version.kind === "absent" ? "delete" : "modify", before: [a], after: [b], binary,
        hunks: textDiff.map(({ hunk }) => hunk),
        ...(includeDisplayContext && textDiff.length ? { displayContext: textDiff.flatMap(({ displayContext }) => displayContext ? [displayContext] : []) } : {}),
      });
    }
    const consumed = new Set<string>();
    const renames: ProposedChange[] = [];
    for (const deletion of changes.filter((change) => change.kind === "delete")) {
      const addition = changes.find((change) => change.kind === "add" && !consumed.has(change.id) && hash(change.after[0]!.version) === hash(deletion.before[0]!.version));
      if (!addition) continue;
      consumed.add(deletion.id); consumed.add(addition.id);
      renames.push({ id: hash([deletion.id, addition.id]), kind: "rename", before: [deletion.before[0]!, addition.before[0]!], after: [deletion.after[0]!, addition.after[0]!], binary: deletion.binary || addition.binary, hunks: [] });
    }
    return [...changes.filter((change) => !consumed.has(change.id)), ...renames].sort((a, b) => fileKey(a.before[0]!.file).localeCompare(fileKey(b.before[0]!.file), "en"));
  }
  private async proposal(agentId: AgentId, recoveryPolicy?: PolicySnapshot): Promise<Proposal> {
    const record = await this.record(agentId);
    return this.withSparseCheckout(record, async () => {
      const policy = recoveryPolicy ?? await this.policy(agentId);
      const baseline = this.visibleBaseline(record, policy);
      const files = record.copy.reviewMode === "live" ? this.liveFiles(record, baseline, policy) : await this.scan(record, policy);
      const changes = (await this.changes(baseline, files, true)).map((change) => {
        const contributors = [...new Set(change.before.flatMap(({ file }) => record.contributors?.[fileKey(file)] ?? []))].sort();
        return contributors.length ? { ...change, contributors } : change;
      });
      return { agentId, copyId: record.copy.id, revision: this.revision(record, files), baselineRevision: record.copy.baselineRevision, changes };
    });
  }
  private async diffFromBase(agentId: AgentId, base: WorkspaceSnapshot): Promise<Proposal> {
    const database = await this.database();
    const record = await this.record(agentId);
    const saved = database.snapshots[base.id];
    // Legacy children have no provable parent snapshot ID. Keep their own snapshots and
    // persisted review baseline usable; never infer lineage from matching file contents.
    const ownBase = base.copyId === record.copy.id;
    const exactParentBase = record.parentSnapshotId !== undefined && base.copyId === record.parentCopyId && base.id === record.parentSnapshotId;
    if (!saved || saved.id !== base.id || hash(saved) !== hash(base) || (!ownBase && !exactParentBase)) throw new WorkspacePermissionError("Snapshot is not the copy's permitted base.");
    const policy = await this.policy(agentId);
    this.requireCompleteView(record);
    const files = await this.scan(record, policy);
    return { agentId, copyId: record.copy.id, revision: this.revision(record, files), baselineRevision: hash(base.files), changes: await this.changes(base.files.filter((image) => decision(policy.read, image.file) === "allow" && decision(record.policy.read, image.file) === "allow"), files) };
  }
  private async merge(base: FileImage, desired: FileImage, current: FileImage): Promise<FileImage> {
    if (same(current, base) || same(current, desired)) return desired;
    if (same(desired, base)) return current;
    if (base.version.kind !== "file" || desired.version.kind !== "file" || current.version.kind !== "file") throw new WorkspaceConflictError(`File type/addition/deletion conflict: ${base.file.path}`);
    const a = text(await this.bytes(base)); const b = text(await this.bytes(desired)); const c = text(await this.bytes(current));
    if (a === undefined || b === undefined || c === undefined) throw new WorkspaceConflictError(`Binary file changed: ${base.file.path}`);
    let mode = current.version.mode;
    if (desired.version.mode !== base.version.mode) {
      if (mode !== base.version.mode && mode !== desired.version.mode) throw new WorkspaceConflictError(`File mode conflict: ${base.file.path}`);
      mode = desired.version.mode;
    }
    return this.made(base.file, Buffer.from(mergeText(a, b, c)), mode);
  }
  private async readTargets(agentId: AgentId, files: readonly FileIdentity[]): Promise<readonly FileImage[]> {
    const record = await this.record(agentId);
    return this.withSparseCheckout(record, async () => {
      const result: FileImage[] = [];
      for (const file of files) {
        if (record.copy.liveBacking) await this.permission(record, file, "read", "staged");
        await this.permission(record, file, "read", "publish");
        result.push(await this.image(record, file, "publish", true));
      }
      return result;
    });
  }
  private targetId(record: CopyRecord, files: readonly FileIdentity[]): string {
    const targets = [...new Set(files.map((file) => this.root(record, file).publishTargetId))].sort();
    return targets.length === 1 ? targets[0]! : `targets:${hash(targets)}`;
  }
  private async prepare(agentId: AgentId, revision: string, selection: ChangeSelection, kind: PublishPlan["kind"]): Promise<PublishPlan> {
    if (kind === "undo" || kind === "reject" || kind === "live-apply" || kind === "live-review") throw new WorkspaceError("Use the dedicated undo or rejection preflight.");
    const record = await this.record(agentId);
    if ((record.parentCopyId !== undefined) !== (kind === "child-merge")) throw new WorkspaceError("Child results must target parent staging through child-merge.");
    await this.assertChildPublishTarget(record);
    if (record.copy.reviewMode === "live") {
      return (await this.prepareLiveReview(agentId, revision, { kind: "decision", keep: selection, reject: [] }))!;
    }
    const proposal = await this.proposal(agentId);
    if (proposal.revision !== revision) throw new WorkspaceConflictError("Stale proposal revision; refresh review.");
    if (!selection.length || new Set(selection.map((item) => item.changeId)).size !== selection.length) throw new WorkspaceError("Selection must be nonempty and unique.");
    const policy = await this.policy(agentId);
    const expected: FileImage[] = [];
    const writes: FileImage[] = [];
    for (const item of selection) {
      const change = proposal.changes.find((candidate) => candidate.id === item.changeId);
      if (!change) throw new WorkspaceError("Selection contains an unknown change.");
      let selected = [...change.after];
      if (item.scope.kind === "hunks") {
        if (change.binary || change.kind === "rename" || change.before.length !== 1 || !item.scope.hunkIds.length || new Set(item.scope.hunkIds).size !== item.scope.hunkIds.length) throw new WorkspaceError("Invalid hunk selection.");
        const old = change.before[0]!; const next = change.after[0]!;
        const a = text(await this.bytes(old)); const b = text(await this.bytes(next));
        if (a === undefined || b === undefined) throw new WorkspaceError("Binary hunk selection.");
        const changes = textChanges(a, b);
        const chosen = item.scope.hunkIds.map((id) => { const found = changes.find((candidate) => candidate.hunk.id === id); if (!found) throw new WorkspaceError("Unknown hunk ID."); return found; });
        const body = applyEdits(lines(a), chosen.flatMap((entry) => entry.edits));
        const all = chosen.length === changes.length;
        selected = next.version.kind === "absent" && all ? [next] : [await this.made(old.file, Buffer.from(body), old.version.kind === "file" ? old.version.mode : 0o644)];
      }
      for (let index = 0; index < selected.length; index++) {
        const desired = selected[index]!;
        await this.permission(record, desired.file, "publish", "publish", policy);
        await this.permission(record, desired.file, "read", "publish", policy);
        const current = await this.image(record, desired.file, "publish");
        expected.push(current);
        writes.push(await this.merge(change.before[index]!, desired, current));
      }
    }
    const plan: PublishPlan = { agentId, copyId: record.copy.id, targetId: this.targetId(record, writes.map((image) => image.file)), proposalRevision: proposal.revision, policyRevision: policy.revision, kind, expected, writes };
    await this.rebases(record, plan);
    return plan;
  }
  private async prepareReject(agentId: AgentId, revision: string, selection: ChangeSelection): Promise<PublishPlan> {
    const record = await this.record(agentId);
    if (record.copy.reviewMode === "live") {
      return (await this.prepareLiveReview(agentId, revision, { kind: "decision", keep: [], reject: selection }))!;
    }
    const policy = await this.policy(agentId);
    const proposal = await this.proposal(agentId);
    if (proposal.revision !== revision || !selection.length || new Set(selection.map((item) => item.changeId)).size !== selection.length) {
      throw new WorkspaceConflictError("Rejection snapshot is stale or invalid.");
    }
    const expected: FileImage[] = []; const writes: FileImage[] = [];
    for (const item of selection) {
      const change = proposal.changes.find((candidate) => candidate.id === item.changeId);
      if (!change) throw new WorkspaceError("Rejection selection contains an unknown change.");
      if (item.scope.kind === "hunks") throw new WorkspaceError("Hunk rejection requires a live text modification; reject other changes as a whole.");
      for (const image of change.after) {
        await this.permission(record, image.file, "read", "staged", policy);
        await this.permission(record, image.file, "write", "staged", policy);
      }
      expected.push(...change.after); writes.push(...change.before);
    }
    return { agentId, copyId: record.copy.id, targetId: this.targetId(record, writes.map((image) => image.file)), proposalRevision: revision,
      policyRevision: policy.revision, kind: "reject", expected, writes };
  }
  private async liveReviewContext(agentId: AgentId, revision: string) {
    const record = await this.record(agentId);
    if (record.copy.reviewMode !== "live" || record.parentCopyId) throw new WorkspacePermissionError("Live review requires an owned live root.");
    const proposal = await this.proposal(agentId);
    if (proposal.copyId !== record.copy.id || proposal.revision !== revision) throw new WorkspaceConflictError("Stale live review snapshot; reopen review.");
    return { record, proposal, policy: await this.policy(agentId) };
  }

  private async liveReviewPermissions(record: CopyRecord, file: FileIdentity, policy: PolicySnapshot): Promise<void> {
    await this.permission(record, file, "read", "publish", policy);
    await this.permission(record, file, "publish", "publish", policy);
    await this.permission(record, file, "read", "staged", policy);
    await this.permission(record, file, "write", "staged", policy);
  }

  private async liveHunk(change: ProposedChange | undefined, hunkId: string) {
    if (!change || change.kind === "rename" || change.binary) throw new WorkspaceError("Only a pending text hunk can be edited.");
    const before = change.before[0]!; const after = change.after[0]!;
    const a = text(await this.bytes(before)); const b = text(await this.bytes(after));
    const hunk = a === undefined || b === undefined ? undefined : textChanges(a, b).find(entry => entry.hunk.id === hunkId)?.hunk;
    if (!hunk || b === undefined) throw new WorkspaceConflictError("The selected text hunk no longer exists.");
    const source = lines(b);
    const start = hunk.newStart - 1;
    const end = start + hunk.newLines;
    return { before, after, prefix: source.slice(0, start).join(""), content: source.slice(start, end).join(""), suffix: source.slice(end).join("") };
  }

  private async readLiveHunk(agentId: AgentId, revision: string, changeId: string, hunkId: string): Promise<LiveHunkSnapshot> {
    const { record, proposal, policy } = await this.liveReviewContext(agentId, revision);
    const selected = await this.liveHunk(proposal.changes.find(change => change.id === changeId), hunkId);
    const file = selected.after.file;
    await this.liveReviewPermissions(record, file, policy);
    return this.withSparseCheckout(record, async () => {
      const sparse = record.copy.liveBacking ? await this.captureSparseOutgoing(record, file) : undefined;
      const parent = sparse?.outgoing.parent ?? this.liveParent(record, file);
      const expected = sparse?.before ?? await this.image(record, file, "publish");
      await this.guardLiveHunk(selected, expected);
      if (sparse) this.assertSparseOutgoingPreimage(record, sparse.outgoing);
      return { content: selected.content, expected, parent, ...(sparse ? { sparseOutgoing: sparse.outgoing } : {}) };
    });
  }

  private async guardLiveHunk(selected: Awaited<ReturnType<Backend["liveHunk"]>>, live: FileImage): Promise<void> {
    if (same(selected.after, live)) return;
    const current = live.version.kind === "file" ? text(await this.bytes(live)) : undefined;
    if (selected.after.version.kind !== "file" || current === undefined) throw new WorkspaceConflictError("Live hunk changed outside review.");
    const { prefix, content, suffix } = selected;
    // Use a marker impossible in text files to guard every selected line or the empty insertion point.
    this.projectSnippet(prefix, content, suffix, "\0\n", current);
  }

  private projectSnippet(prefix: string, content: string, suffix: string, replacement: string, current: string): string {
    const start = lines(prefix).length;
    const joinNext = replacement.length > 0 && !replacement.endsWith("\n") && suffix.length > 0;
    const next = joinNext ? lines(suffix)[0]! : "";
    return projectReviewEdit(prefix + content + suffix, prefix + replacement + suffix, current,
      [{ start, end: start + lines(content).length + Number(joinNext), lines: lines(replacement + next) }]);
  }

  private reviewTransition(original: readonly string[], edits: readonly { id: string; edit: LineEdit }[], from: (id: string) => boolean, to: (id: string) => boolean): LineEdit[] {
    let offset = 0;
    const result: LineEdit[] = [];
    for (const { id, edit } of edits) {
      const included = from(id);
      const start = edit.start + offset;
      const length = included ? edit.lines.length : edit.end - edit.start;
      if (included !== to(id)) result.push({ start, end: start + length, lines: included ? original.slice(edit.start, edit.end) : edit.lines });
      if (included) offset += length - (edit.end - edit.start);
    }
    return result;
  }

  private async projectLiveReview(base: FileImage, desired: FileImage, current: FileImage, edits?: readonly LineEdit[]): Promise<FileImage> {
    if (same(current, base)) return desired;
    if (same(desired, base) && !edits?.length) return current;
    if (!edits || base.version.kind !== "file" || desired.version.kind !== "file" || current.version.kind !== "file") {
      throw new WorkspaceConflictError(`Cannot project this review change over changed content: ${base.file.path}`);
    }
    const a = text(await this.bytes(base)); const b = text(await this.bytes(desired)); const c = text(await this.bytes(current));
    if (a === undefined || b === undefined || c === undefined) throw new WorkspaceConflictError(`Binary file changed outside review: ${base.file.path}`);
    if (desired.version.mode !== base.version.mode && current.version.mode !== base.version.mode) throw new WorkspaceConflictError(`File mode changed outside review: ${base.file.path}`);
    const mode = desired.version.mode === base.version.mode ? current.version.mode : desired.version.mode;
    return this.made(base.file, Buffer.from(projectReviewEdit(a, b, c, edits)), mode);
  }

  private async latestLiveDecision(agentId: AgentId): Promise<PublishTransaction | undefined> {
    const record = await this.record(agentId);
    if (record.copy.reviewMode !== "live" || record.parentCopyId) return undefined;
    return this.latestLiveDecisionIn(await this.database(), record);
  }

  private latestLiveDecisionIn(database: Database, record: CopyRecord): PublishTransaction | undefined {
    const entries = Object.values(database.journals).filter(({ transaction: { plan, status } }) =>
      status === "applied" && plan.agentId === record.copy.agentId && plan.copyId === record.copy.id && plan.kind === "live-review");
    const undone = new Set(entries.flatMap(({ transaction: { plan } }) => plan.liveReview?.intent.kind === "undo" ? [plan.liveReview.intent.journalId] : []));
    return entries.sort((a, b) => (b.appliedOrder ?? 0) - (a.appliedOrder ?? 0))
      .find(({ transaction }) => transaction.plan.liveReview?.intent.kind === "decision" && !undone.has(transaction.id))?.transaction;
  }

  private async prepareLiveReview(agentId: AgentId, revision: string, intent: LiveReviewIntent): Promise<PublishPlan | undefined> {
    const context = await this.liveReviewContext(agentId, revision);
    return this.withSparseCheckout(context.record, () => this.buildLiveReview(agentId, revision, intent, context));
  }
  private async buildLiveReview(agentId: AgentId, revision: string, intent: LiveReviewIntent, { record, proposal, policy }: Awaited<ReturnType<Backend["liveReviewContext"]>>): Promise<PublishPlan | undefined> {
    const expected: FileImage[] = []; const writes: FileImage[] = [];
    const baselineBefore: FileImage[] = []; const baselineAfter: FileImage[] = [];
    const ownedBefore: FileImage[] = []; const ownedAfter: FileImage[] = []; const withoutKept: FileImage[] = [];
    const inverse: NonNullable<LiveReviewImages["inverse"]>[number][] = [];
    const paths = new Set<string>();
    const parents: RootIdentities["publish"][] = [];
    const outgoing: SparsePublishPreimage[] = [];
    const restoring = intent.kind === "undo" ? await this.parkedForUndo(intent.journalId, record) : [];
    const current = async (base: FileImage, owned: FileImage) => {
      const { file } = owned;
      const key = fileKey(file);
      if (paths.has(key)) throw new WorkspaceError("Live review contains overlapping paths.");
      paths.add(key);
      await this.liveReviewPermissions(record, file, policy);
      if (!same(base, this.baselineImage(record, file)) || !same(owned, record.liveImages?.[key] ?? base) ||
          !same(owned, await this.image(record, file, "staged"))) throw new WorkspaceConflictError(`Owned review image changed: ${file.path}`);
      if (record.copy.liveBacking) {
        const restoredParent = restoring.find(dir => fileKey(dir.file) === fileKey({ ...file, path: parentPath(file.path) }));
        if (restoredParent) {
          this.assertSparseOwnedParent(record, file, restoredParent.identity);
          if (owned.version.kind !== "absent" || !this.verifyParked(record, restoredParent)) {
            throw new WorkspaceConflictError(`Missing verified parked parent for Undo: ${file.path}`);
          }
          parents.push(restoredParent.identity);
          outgoing.push(this.sparseAbsentRow(record, file, restoredParent.identity));
          return absent(file);
        }
        const captured = await this.captureSparseOutgoing(record, file);
        outgoing.push(captured.outgoing);
        parents.push(captured.outgoing.parent);
        return captured.before;
      }
      parents.push(restoring.find(dir => fileKey(dir.file) === fileKey({ ...file, path: parentPath(file.path) }))?.identity ?? this.liveParent(record, file));
      return this.image(record, file, "publish");
    };
    const add = (base: FileImage, nextBase: FileImage, owned: FileImage, nextOwned: FileImage, guard: FileImage, live: FileImage, nextLive: FileImage, ranges: NonNullable<LiveReviewImages["inverse"]>[number] = null) => {
      inverse.push(ranges);
      baselineBefore.push(base); baselineAfter.push(nextBase); ownedBefore.push(owned); ownedAfter.push(nextOwned);
      withoutKept.push(guard); expected.push(live); writes.push(nextLive);
    };

    if (intent.kind === "snippet") {
      const selected = await this.liveHunk(proposal.changes.find(change => change.id === intent.changeId), intent.hunkId);
      const { before, after, prefix, suffix } = selected;
      const live = await current(before, after);
      if (intent.snapshot.content !== selected.content || !same(intent.snapshot.expected, live) ||
          hash(intent.snapshot.parent) !== hash(parents[0]) || (record.copy.liveBacking &&
            hash(intent.snapshot.sparseOutgoing ?? null) !== hash(outgoing[0]))) throw new WorkspaceConflictError("Live hunk changed while the editor was open; the saved snippet was not applied.");
      await this.guardLiveHunk(selected, live);
      const content = text(await this.blobs.get(intent.content));
      if (content === undefined) throw new WorkspaceError("The replacement must be UTF-8 text.");
      if (content === selected.content) return undefined;
      const mode = after.version.kind === "file" ? after.version.mode : before.version.kind === "file" ? before.version.mode : 0o644;
      const next = await this.made(after.file, Buffer.from(prefix + content + suffix), mode);
      const nextLive = same(after, live) ? next : await this.made(after.file,
        Buffer.from(this.projectSnippet(prefix, selected.content, suffix, content, text(await this.bytes(live))!)),
        live.version.kind === "file" ? live.version.mode : mode);
      add(before, before, after, next, next, live, nextLive);
    } else if (intent.kind === "undo") {
      const entry = await this.latestLiveDecision(agentId);
      if (entry?.id !== intent.journalId || !entry.plan.liveReview) throw new WorkspaceConflictError("Only the latest live decision group can be undone.");
      const prior = entry.plan.liveReview.images;
      for (const [i, oldBase] of prior.baselineBefore.entries()) {
        const key = fileKey(oldBase.file);
        const base = this.baselineImage(record, oldBase.file);
        const owned = record.liveImages?.[key] ?? base;
        const live = await current(base, owned);
        if (hash(parents[i]) !== hash(prior.parents[i])) throw new WorkspaceConflictError(`Reviewed parent changed since the decision: ${oldBase.file.path}`);
        const after = prior.ownedAfter[i]!;
        const guard = prior.withoutKept[i]!;
        const ranges = prior.inverse?.[i];
        const restoredBase = await this.projectLiveReview(prior.baselineAfter[i]!, oldBase, base, ranges?.baseline);
        await this.projectLiveReview(after, guard, owned, ranges?.keep);
        await this.projectLiveReview(after, guard, live, ranges?.keep);
        const restored = await this.projectLiveReview(after, prior.ownedBefore[i]!, owned, ranges?.reject);
        const restoredLive = await this.projectLiveReview(after, prior.ownedBefore[i]!, live, ranges?.reject);
        add(base, restoredBase, owned, restored, restored, live, restoredLive);
      }
    } else {
      const selections = new Map<string, { keep?: ChangeSelection[number]["scope"]; reject?: ChangeSelection[number]["scope"] }>();
      for (const action of ["keep", "reject"] as const) for (const item of intent[action]) {
        const pair = selections.get(item.changeId) ?? {};
        if (pair[action]) throw new WorkspaceError("Duplicate live selection.");
        pair[action] = item.scope;
        selections.set(item.changeId, pair);
      }
      if (!selections.size) throw new WorkspaceError("Select pending live changes first.");
      for (const [id, { keep, reject }] of selections) {
        const change = proposal.changes.find(item => item.id === id);
        if (!change) throw new WorkspaceConflictError("Selected live change is no longer pending.");
        if (keep?.kind === "whole" || reject?.kind === "whole") {
          if (keep && reject) throw new WorkspaceError("Keep and Reject selections overlap.");
          for (const [i, base] of change.before.entries()) {
            const owned = change.after[i]!;
            const live = await current(base, owned);
            const a = base.version.kind === "file" ? text(await this.bytes(base)) : undefined;
            const b = owned.version.kind === "file" ? text(await this.bytes(owned)) : undefined;
            const edits = a === undefined || b === undefined ? undefined : textChanges(a, b).flatMap(({ edits }) => edits);
            const forward = edits?.map((edit, id) => ({ id: String(id), edit }));
            const backwards = a === undefined || !forward ? undefined : this.reviewTransition(lines(a), forward, () => true, () => false);
            const reverted = await this.projectLiveReview(owned, base, live, backwards);
            add(base, keep ? owned : base, owned, keep ? owned : base, base, live, keep ? live : reverted,
              backwards && edits ? { baseline: keep ? backwards : [], keep: keep ? backwards : [], reject: reject ? edits : [] } : null);
          }
          continue;
        }
        if (change.kind === "rename" || change.binary) throw new WorkspaceError("Only text changes have selectable hunks.");
        const [base] = change.before; const [owned] = change.after;
        const live = await current(base!, owned!);
        const a = text(await this.bytes(base!)); const b = text(await this.bytes(owned!));
        if (a === undefined || b === undefined) throw new WorkspaceError("Only text changes have selectable hunks.");
        const hunks = textChanges(a, b);
        const kept = new Set(keep?.hunkIds); const rejected = new Set(reject?.hunkIds);
        if ((keep && (!kept.size || kept.size !== keep.hunkIds.length)) || (reject && (!rejected.size || rejected.size !== reject.hunkIds.length)) ||
            [...kept, ...rejected].some(id => !hunks.some(({ hunk }) => hunk.id === id)) || [...kept].some(id => rejected.has(id))) {
          throw new WorkspaceConflictError("Live hunk selection is stale, duplicate, or overlapping.");
        }
        if (base!.version.kind !== "file" || owned!.version.kind !== "file") {
          if (hunks.length !== 1 || kept.size + rejected.size !== 1) throw new WorkspaceError("Review this addition or deletion as a whole.");
          const reverted = await this.projectLiveReview(owned!, base!, live);
          add(base!, keep ? owned! : base!, owned!, keep ? owned! : base!, base!, live, keep ? live : reverted);
          continue;
        }
        const make = (include: (id: string) => boolean, mode: number) => this.made(base!.file,
          Buffer.from(applyEdits(lines(a), hunks.filter(({ hunk }) => include(hunk.id)).flatMap(entry => entry.edits))), mode);
        const nextBase = await make(id => kept.has(id), base!.version.mode);
        const nextOwned = await make(id => !rejected.has(id), owned!.version.mode);
        const guard = await make(id => !kept.has(id) && !rejected.has(id), owned!.version.mode);
        const edits = hunks.flatMap(({ hunk, edits }) => edits.map(edit => ({ id: hunk.id, edit })));
        const transition = (from: (id: string) => boolean, to: (id: string) => boolean) => this.reviewTransition(lines(a), edits, from, to);
        const all = () => true; const none = () => false;
        const remains = (id: string) => !rejected.has(id);
        const undecided = (id: string) => remains(id) && !kept.has(id);
        await this.projectLiveReview(owned!, guard, live, transition(all, undecided));
        const nextLive = await this.projectLiveReview(owned!, nextOwned, live, transition(all, remains));
        add(base!, nextBase, owned!, nextOwned, guard, live, nextLive, {
          baseline: transition(id => kept.has(id), none), keep: transition(remains, undecided), reject: transition(remains, all),
        });
      }
    }
    const images: LiveReviewImages = { parents, baselineBefore, baselineAfter, ownedBefore, ownedAfter, withoutKept, inverse };
    return { agentId, copyId: record.copy.id, targetId: this.targetId(record, writes.map(({ file }) => file)), policyRevision: policy.revision,
      proposalRevision: revision, kind: "live-review", expected, writes, liveReview: { intent, images },
      ...(record.copy.liveBacking ? { sparseOutgoing: { schemaVersion: 1, rows: outgoing } } : {}),
      ...(intent.kind === "undo" ? { undoOf: intent.journalId } : {}) };
  }

  private async latestAppliedPublication(agentId: AgentId): Promise<PublishTransaction | undefined> {
    const database = await this.database();
    const copyId = database.agents[agentId];
    if (copyId && database.copies[copyId]?.copy.reviewMode === "live") return this.latestLiveDecision(agentId);
    const entries = Object.values(database.journals).filter(({ transaction }) => transaction.plan.agentId === agentId &&
      transaction.status === "applied" && transaction.plan.kind !== "reject" && transaction.plan.kind !== "live-apply" && transaction.plan.kind !== "live-review");
    if (!entries.length) return undefined;
    if (entries.some((entry) => entry.appliedOrder === undefined) && entries.every((entry) => entry.appliedOrder === undefined) && entries.length > 1) {
      throw new WorkspaceConflictError("Legacy journal does not record commit order; cannot determine the latest publication safely.");
    }
    const latest = entries.sort((a, b) => (b.appliedOrder ?? 0) - (a.appliedOrder ?? 0))[0]!.transaction;
    const copy = await this.record(agentId);
    if (latest.plan.copyId !== copy.copy.id) throw new WorkspaceConflictError("Latest publication belongs to a stale working copy.");
    return latest.plan.kind === "undo" ? undefined : latest;
  }
  private async appliedEntry(agentId: AgentId, id: string): Promise<PublishTransaction> {
    const record = (await this.database()).journals[id];
    if (!record || record.transaction.status !== "applied" || record.transaction.plan.agentId !== agentId) throw new WorkspaceError("Applied journal entry is not owned by this agent.");
    return record.transaction;
  }
  private async prepareUndo(agentId: AgentId, id: string): Promise<PublishPlan> {
    const entry = await this.appliedEntry(agentId, id);
    const record = await this.record(agentId);
    if (record.copy.reviewMode === "live") {
      return (await this.prepareLiveReview(agentId, (await this.proposal(agentId)).revision, { kind: "undo", journalId: id }))!;
    }
    const policy = await this.policy(agentId);
    const expected: FileImage[] = []; const writes: FileImage[] = [];
    for (let index = 0; index < entry.plan.writes.length; index++) {
      const after = entry.plan.writes[index]!;
      await this.permission(record, after.file, "publish", "publish", policy);
      await this.permission(record, after.file, "read", "publish", policy);
      const current = await this.image(record, after.file, "publish");
      expected.push(current);
      writes.push(await this.merge(after, entry.plan.expected[index]!, current));
    }
    const plan: PublishPlan = { agentId, copyId: record.copy.id, targetId: this.targetId(record, writes.map((image) => image.file)), proposalRevision: (await this.proposal(agentId)).revision, policyRevision: policy.revision, kind: "undo", undoOf: id, expected, writes };
    await this.rebases(record, plan);
    return plan;
  }
  private async rebases(record: CopyRecord, plan: PublishPlan): Promise<{ before: FileImage[]; after: FileImage[] }> {
    const before: FileImage[] = []; const after: FileImage[] = [];
    for (let index = 0; index < plan.writes.length; index++) {
      const write = plan.writes[index]!;
      const baseline = record.baseline.find((image) => fileKey(image.file) === fileKey(write.file)) ?? absent(write.file);
      const staged = await this.image(record, write.file, "staged");
      before.push(staged);
      // The draft already contains every selected edit. First incorporate editor/parent
      // changes from preflight, rather than merging the selected edits a second time.
      const incorporated = await this.merge(baseline, staged, plan.expected[index]!);
      after.push(plan.kind === "undo" ? await this.merge(plan.expected[index]!, write, incorporated) : incorporated);
    }
    return { before, after };
  }
  private publishLock<T>(action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return withFileLock(this.directory, "publish.lock", action, { reentrant: true, ...(signal ? { signal } : {}), ...(this.options.lockTimeoutMs === undefined ? {} : { timeoutMs: this.options.lockTimeoutMs }) });
  }
  private async capturePublicationAuthority(record: CopyRecord, files: readonly FileIdentity[], recoveryPolicy?: PolicySnapshot) {
    const database = await this.database();
    const scopes: PublicationPolicyScope[] = [];
    const policies = new Map<string, PolicySnapshot>();
    const seen = new Set<string>();
    let copy = record;
    for (;;) {
      if (seen.has(copy.copy.id) || database.agents[copy.copy.agentId] !== copy.copy.id) throw new WorkspacePermissionError("Publication copy/parent identity is no longer current.");
      seen.add(copy.copy.id);
      const current = database.copies[copy.copy.id];
      if (recoveryPolicy && (!current || current.parentCopyId || copy.parentCopyId || recoveryPolicy.agentId !== copy.copy.agentId ||
          !isPolicyAttenuated(recoveryPolicy, current.policy) || hash(current.policy) !== hash(copy.policy))) {
        throw new WorkspacePermissionError("Journal recovery permissions exceed the current workspace ceiling.");
      }
      const policy = recoveryPolicy ?? await this.policy(copy.copy.agentId);
      policies.set(copy.copy.id, policy);
      const roots = [...new Map(files.map((file) => { const root = this.root(copy, file); return [root.id, root] as const; })).values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
      scopes.push({ agentId: copy.copy.agentId, copyId: copy.copy.id, policyRevision: policy.revision,
        permissions: policyPermissions(policy), ceiling: policyPermissions(copy.policy), roots: roots.map((mapping) => {
          const identities = { staged: this.rootIdentity(copy, mapping, "staged"), publish: this.rootIdentity(copy, mapping, "publish") };
          for (const area of ["staged", "publish"] as const) {
            const pin = nativeSafety().pin(area === "staged" ? mapping.stagedDirectory : mapping.publishDirectory);
            try { if (pin.dev !== identities[area].dev || pin.ino !== identities[area].ino) throw new WorkspaceConflictError("Approved publication root inode changed."); }
            finally { nativeSafety().close(pin.fd); }
          }
          return { mapping: structuredClone(mapping), identities: structuredClone(identities) };
        }),
      });
      if (!copy.parentCopyId) break;
      const parent = database.copies[copy.parentCopyId];
      if (!parent) throw new WorkspacePermissionError("Publication parent copy is missing.");
      copy = await this.record(parent.copy.agentId, parent.copy.id);
    }
    const receipt: PublicationPolicyReceipt = { schemaVersion: 1, scopes, ...(publicationRuleModel ? { ruleModel: publicationRuleModel } : {}) };
    return { receipt, policies };
  }
  private publicationReceipt(entry: JournalRecord): PublicationPolicyReceipt {
    const receipt = entry.policyReceipt;
    const plan = entry.transaction.plan;
    if (!receipt || receipt.schemaVersion !== 1 || !Array.isArray(receipt.scopes) || !receipt.scopes.length) throw new WorkspacePermissionError("Legacy/unknown journal has no supported policy receipt. Retain the journal and native evidence for manual reconciliation; retrying cannot restore the receipt.");
    if (receipt.ruleModel !== undefined && receipt.ruleModel !== publicationRuleModel) {
      throw new WorkspacePermissionError("Unsupported journal policy rule model. Retain the journal and native evidence for manual reconciliation.");
    }
    if (receipt.scopes[0]!.agentId !== plan.agentId || receipt.scopes[0]!.copyId !== plan.copyId || receipt.scopes[0]!.policyRevision !== plan.policyRevision) throw new WorkspacePermissionError("Journal policy receipt does not bind its original plan.");
    return receipt;
  }
  private publicationRevisions(entry: JournalRecord): readonly PublishPolicyRevisionBinding[] {
    const receipt = this.publicationReceipt(entry);
    let revisions: readonly PublishPolicyRevisionBinding[] = publicationPolicyRevisions(receipt);
    for (const authorization of entry.transaction.policyReauthorizations ?? []) {
      if (!authorization.id || !authorization.authorizedAt || !authorization.preflightFingerprint || authorization.semanticFingerprint !== publicationPolicyFingerprint(receipt) ||
          authorization.planFingerprint !== hash(entry.transaction.plan) || hash(authorization.previous) !== hash(revisions) ||
          !Array.isArray(authorization.revisions) || authorization.revisions.length !== revisions.length || authorization.revisions.some((binding, i) =>
            binding.agentId !== revisions[i]!.agentId || binding.copyId !== revisions[i]!.copyId || typeof binding.revision !== "string" || !binding.revision)) throw new WorkspacePermissionError("Invalid journal policy reauthorization chain.");
      revisions = authorization.revisions;
    }
    return revisions;
  }
  private legacyDarwinPolicyReceipt(receipt: PublicationPolicyReceipt): boolean {
    return publicationRuleModel === "darwin-exact-v1" && receipt.ruleModel === undefined;
  }
  private legacyDarwinReceiptOnlyError(): WorkspacePermissionError {
    return new WorkspacePermissionError("Legacy Darwin receipt may omit alias restrictions and cannot authorize receipt-only recovery. Use the original installed policy revisions; if unavailable, retain the journal and native evidence for manual reconciliation.");
  }
  private assertPublicationPolicyMatch(original: PublicationPolicyReceipt, current: PublicationPolicyReceipt, message: string, recoveryPolicy?: PolicySnapshot): void {
    if (this.legacyDarwinPolicyReceipt(original)) {
      if (recoveryPolicy) throw this.legacyDarwinReceiptOnlyError();
      if (hash(publicationPolicyRevisions(original)) !== hash(publicationPolicyRevisions(current))) {
        throw new WorkspacePermissionError(`${message} Legacy Darwin recovery requires the original installed policy revisions. If unavailable, retain the journal and native evidence for manual reconciliation.`);
      }
    }
    if (!publicationPoliciesMatch(original, current)) throw new WorkspacePermissionError(message);
  }
  private async publicationAuthority(entry: JournalRecord, record: CopyRecord, message: string, recoveryPolicy?: PolicySnapshot) {
    const receipt = this.publicationReceipt(entry);
    await this.verifyCheckout(record);
    const actual = await this.capturePublicationAuthority(record, entry.transaction.plan.writes.map((image) => image.file), recoveryPolicy);
    this.assertPublicationPolicyMatch(receipt, actual.receipt, `${message} Effective permissions, ceilings or roots are not equivalent.`, recoveryPolicy);
    if (hash(publicationPolicyRevisions(actual.receipt)) !== hash(this.publicationRevisions(entry))) throw new WorkspacePermissionError(message);
    return actual;
  }
  private async preflightRecovery(entry: JournalRecord, record: CopyRecord, policy: PolicySnapshot): Promise<string> {
    record = await this.sparsePublicationRecord(record, entry);
    const plan = entry.transaction.plan;
    const outgoingRows = this.sparseOutgoingRows(record, plan, entry.liveParents);
    const pendingDirectories = this.verifySparseDirectoryIntents(record, entry, true);
    this.verifySparseParking(record, entry);
    this.verifyCommandAncestors(record, entry.commandAncestors);
    if (record.copy.baselineRevision !== entry.baselineRevision || this.targetId(record, plan.writes.map((image) => image.file)) !== plan.targetId) throw new WorkspaceConflictError("Recovery baseline or publish target changed.");
    if (!plan.writes.length || plan.writes.length !== plan.expected.length || plan.writes.length !== entry.stageBefore.length || plan.writes.length !== entry.stageAfter.length) throw new WorkspaceError("Invalid recovery image receipt.");
    const keys = new Set(plan.writes.map((image) => fileKey(image.file)));
    if (keys.size !== plan.writes.length || [...entry.transaction.appliedPaths, ...entry.rebasedPaths].some((file) => !keys.has(fileKey(file)))) throw new WorkspaceError("Invalid recovery progress receipt.");
    const verified: unknown[] = [];
    const stagedReject = plan.kind === "reject" && record.copy.reviewMode !== "live";
    const publishImages = this.publishImages(record, plan);
    this.checkLiveNoopReceipts(record, entry, publishImages);
    for (let index = 0; index < plan.writes.length; index++) {
      const write = plan.writes[index]!; const expected = plan.expected[index]!;
      const before = entry.stageBefore[index]!; const after = entry.stageAfter[index]!;
      if ([expected, before, after].some((image) => fileKey(image.file) !== fileKey(write.file))) throw new WorkspaceError("Recovery image paths differ.");
      if (!stagedReject) {
        await this.permission(record, write.file, "read", "publish", policy);
        await this.permission(record, write.file, plan.kind === "live-apply" ? "write" : "publish", "publish", policy);
      }
      await this.permission(record, write.file, "read", "staged", policy);
      await this.permission(record, write.file, "write", "staged", policy);
      for (const [area, outgoing, incoming, progressed] of [
        ["publish", expected, publishImages[index]!, entry.transaction.appliedPaths], ["staged", before, after, entry.rebasedPaths],
      ] as const) {
        if (stagedReject && area === "publish") continue;
        const progress = stagedReject ? entry.transaction.appliedPaths : progressed;
        const done = progress.some(file => fileKey(file) === fileKey(write.file));
        if (record.copy.liveBacking && area === "staged") {
          verified.push({ area, ...await this.sparseStageState(record, entry, index, done), done });
          continue;
        }
        const unchanged = record.copy.reviewMode === "live" && this.checkUnchangedLiveRow(entry, index, area, outgoing, incoming);
        if (area === "publish" && incoming.version.kind === "absent" && done && this.hasParkedParent(entry, record, write.file)) {
          if (record.copy.liveBacking) {
            await this.verifySparsePublication(record, entry, index, incoming);
            verified.push({ area, parkedParent: write.file, evidence: same(outgoing, incoming) ? "unchanged" : "exchanged" });
          } else {
            if (!same(await this.image(record, write.file, area), incoming)) throw new WorkspaceConflictError("A parked directory path was repopulated.");
            verified.push({ area, parkedParent: write.file });
          }
          continue;
        }
        if (area === "publish" && outgoing.version.kind === "absent" && !progress.some(file => fileKey(file) === fileKey(write.file)) &&
            (record.copy.liveBacking ? pendingDirectories.has(fileKey({ ...write.file, path: parentPath(write.file.path) })) :
              entry.directories?.some(intent => fileKey(intent.file) === fileKey({ ...write.file, path: parentPath(write.file.path) })) &&
              this.directoryState(record, { ...write.file, path: parentPath(write.file.path) }).kind === "absent") &&
            !mutationWasStarted(this.mutationDirectory(`${entry.transaction.id}-publish-${index}`))) {
          verified.push({ area, pendingParent: write.file });
          continue;
        }
        const binding = this.mutationBinding(record, write.file, area, entry.liveParents?.[index]);
        const bytes = await this.bytes(incoming);
        const row = area === "publish" ? outgoingRows?.[index] : undefined;
        const current = await this.image(record, write.file, area);
        const operationDirectory = this.mutationDirectory(`${entry.transaction.id}-${area === "publish" ? "publish" : "stage"}-${index}`);
        const evidenceOptions = { ...binding, expected: await this.mutationPreimage(outgoing, row?.identity),
          ...(incoming.version.kind === "absent" ? {} : { bytes, mode: incoming.version.mode }) };
        const evidence = unchanged ? "absent" : record.copy.liveBacking ?
          this.inspectSparsePublication(record, incoming, entry.liveParents?.[index], operationDirectory, evidenceOptions) :
          inspectMutationEvidence(operationDirectory, evidenceOptions);
        if (record.copy.liveBacking && done && !unchanged && evidence !== "exchanged") {
          throw new WorkspaceConflictError(`Sparse ${area} has no verified exchange evidence: ${write.file.path}`);
        }
        if (row && evidence !== "exchanged") this.assertSparseOutgoingPreimage(record, row);
        if (done && !same(current, incoming)) throw new WorkspaceConflictError(area === "publish" ? "Previously published file changed after its recorded replacement." : "Previously rebased staged file changed.");
        if (evidence === "exchanged" ? !same(current, incoming) : !same(current, outgoing)) throw new WorkspaceConflictError(`Recovery ${area} content changed or has no verified outgoing evidence: ${write.file.path}`);
        verified.push({ area, current, evidence, done });
      }
    }
    return hash({ plan: hash(plan), baseline: record.copy.baselineRevision, verified,
      ...(record.copy.liveBacking && entry.directories?.length ? { directories: entry.directories, pendingDirectories: [...pendingDirectories] } : {}),
      ...(entry.sparseWrite?.rebindParent ? { rebindParent: entry.sparseWrite.rebindParent } : {}) });
  }
  private async authorizeEquivalentRecovery(entry: JournalRecord, signal?: AbortSignal, recoveryPolicy?: PolicySnapshot): Promise<JournalRecord> {
    const plan = entry.transaction.plan;
    const record = await this.record(plan.agentId, plan.copyId);
    await this.validateSparseJournal(record, entry);
    const original = this.publicationReceipt(entry);
    const previous = this.publicationRevisions(entry);
    const actual = await this.capturePublicationAuthority(record, plan.writes.map((image) => image.file), recoveryPolicy);
    this.assertPublicationPolicyMatch(original, actual.receipt,
      "Recovery policy is not semantically equivalent; tightened or widened permissions require a separately approved action.", recoveryPolicy);
    const preflightFingerprint = await this.preflightRecovery(entry, record, actual.policies.get(record.copy.id)!).catch(error => {
      if (record.copy.liveBacking && entry.sparseIntent === undefined) throw this.legacySparseKeepError(error);
      throw error;
    });
    const stable = await this.capturePublicationAuthority(record, plan.writes.map((image) => image.file), recoveryPolicy);
    if (hash(stable.receipt) !== hash(actual.receipt)) throw new WorkspacePermissionError("Policy changed during recovery preflight; retry explicitly.");
    const revisions = publicationPolicyRevisions(actual.receipt);
    if (hash(previous) === hash(revisions)) return entry;
    if (this.legacyDarwinPolicyReceipt(original)) throw new WorkspacePermissionError("Legacy Darwin journal has a changed policy authorization chain. Retain it and the native evidence for manual reconciliation.");
    const authorization = { id: `policy-recovery-${randomUUID()}`, authorizedAt: new Date().toISOString(), semanticFingerprint: publicationPolicyFingerprint(original),
      planFingerprint: hash(plan), preflightFingerprint, previous: structuredClone(previous), revisions };
    await this.update(async (database) => {
      const persisted = database.journals[entry.transaction.id]!;
      if (hash(persisted) !== hash(entry)) throw new WorkspaceConflictError("Journal changed during equivalent-policy recovery authorization.");
      const latest = await this.capturePublicationAuthority(record, plan.writes.map((image) => image.file), recoveryPolicy);
      if (hash(latest.receipt) !== hash(actual.receipt)) throw new WorkspacePermissionError("Policy changed before durable recovery authorization.");
      persisted.transaction = { ...persisted.transaction, policyReauthorizations: [...(persisted.transaction.policyReauthorizations ?? []), authorization] };
    }, signal);
    await this.options.fault?.({ point: "after-policy-reauthorization", journalId: entry.transaction.id, file: plan.writes[0]!.file, index: 0 });
    return this.journalRecord(entry.transaction.id);
  }
  private async recordPending(plan: PublishPlan, signal?: AbortSignal): Promise<PublishTransaction> {
    return this.publishLock(async () => {
      const record = await this.record(plan.agentId, plan.copyId);
      if (plan.kind !== "reject") await this.assertChildPublishTarget(record);
      if (plan.kind === "live-apply") throw new WorkspacePermissionError("Live mutations require a direct tool authorization.");
      if (plan.kind === "live-review" || plan.liveReview) {
        if (plan.kind !== "live-review" || !plan.liveReview) throw new WorkspacePermissionError("Invalid live review plan.");
        if (record.copy.liveBacking) await this.requireSparseLiveQuiescence();
        else await this.requireLiveQuiescence(undefined, signal);
        const canonical = await this.prepareLiveReview(plan.agentId, plan.proposalRevision, plan.liveReview.intent);
        if (!canonical || hash(canonical) !== hash(plan)) throw new WorkspaceConflictError("Live review no longer matches its preflight.");
        const { ownedBefore, ownedAfter } = canonical.liveReview!.images;
        return this.persistPending(record, canonical, { before: [...ownedBefore], after: [...ownedAfter] }, signal);
      }
      if (record.copy.reviewMode === "live") throw new WorkspaceConflictError("Legacy live preflight is stale; reopen review.");
      if (!record.parentCopyId && plan.kind !== "reject") {
        await this.requireLiveQuiescence(plan.writes.map(({ file }) => this.root(record, file).publishDirectory), signal);
      }
      const proposal = await this.proposal(plan.agentId);
      const policy = await this.policy(plan.agentId);
      if (proposal.revision !== plan.proposalRevision || policy.revision !== plan.policyRevision || !plan.writes.length || plan.writes.length !== plan.expected.length || new Set(plan.writes.map((image) => fileKey(image.file))).size !== plan.writes.length) throw new WorkspaceConflictError("Publish plan is stale or invalid.");
      if (plan.targetId !== this.targetId(record, plan.writes.map((image) => image.file))) throw new WorkspaceError("Publish target identity mismatch.");
      const area = plan.kind === "reject" ? "staged" : "publish";
      if (plan.kind === "reject") {
        const selected = proposal.changes.filter((change) => change.after.some((image) => plan.expected.some((expected) => same(image, expected))));
        const canonical = await this.prepareReject(plan.agentId, plan.proposalRevision, selected.map((change) => ({ changeId: change.id, scope: { kind: "whole" } })));
        const pairs = (value: PublishPlan) => value.expected.map((image, index) => hash([image, value.writes[index]])).sort();
        if (hash(pairs(plan)) !== hash(pairs(canonical))) throw new WorkspaceConflictError("Rejected images do not match the proposal.");
      }
      for (let index = 0; index < plan.writes.length; index++) {
        const image = plan.writes[index]!;
        if (fileKey(image.file) !== fileKey(plan.expected[index]!.file)) throw new WorkspaceError("Expected/write paths differ.");
        await this.bytes(image);
        await this.permission(record, image.file, area === "staged" ? "write" : "publish", area, policy);
        if (!same(await this.image(record, image.file, area), plan.expected[index]!)) throw new WorkspaceConflictError("Publish destination changed after preflight.");
      }
      const rebase = plan.kind === "reject" ? { before: [...plan.expected], after: [...plan.writes] } : await this.rebases(record, plan);
      return this.persistPending(record, plan, rebase, signal);
    }, signal);
  }

  private liveKeep(record: CopyRecord, plan: PublishPlan): boolean {
    return record.copy.reviewMode === "live" && (plan.kind === "accept" || plan.kind === "yolo");
  }

  private publishImages(record: CopyRecord, plan: PublishPlan): readonly FileImage[] {
    return this.liveKeep(record, plan) ? plan.expected : plan.writes;
  }

  private assertSparseOwnedParent(record: CopyRecord, file: FileIdentity, parent?: RootIdentities["publish"]): void {
    if (!record.copy.liveBacking) return;
    const key = fileKey(file);
    const owned = record.sparseParents?.[key];
    if (!this.capturedBaseline(record, file) && !record.liveImages?.[key] && !owned) return;
    if (!owned || !parent || owned.dev !== parent.dev || owned.ino !== parent.ino) {
      throw new WorkspaceConflictError(`Owned live parent identity changed or is missing: ${file.path}`);
    }
  }
  private settledSparseParent(record: CopyRecord, file: FileIdentity): RootIdentities["publish"] | undefined {
    const key = fileKey(file);
    const tracked = record.sparseCreatedFiles?.[key];
    if (this.capturedBaseline(record, file)?.version.kind === "absent" && !record.liveImages?.[key] && (tracked === undefined || tracked === null)) {
      return record.sparseParents?.[key];
    }
  }
  private rebindParkingIntent(prior: JournalRecord | undefined, record: CopyRecord, file: FileIdentity, previous: RootIdentities["publish"]): DirectoryIntent | undefined {
    if (!prior) return;
    const { transaction: { plan, status }, cleanupDirectories } = prior;
    if (status !== "applied" || plan.copyId !== record.copy.id || plan.agentId !== record.copy.agentId || plan.kind !== "live-review" ||
        plan.liveReview?.intent.kind !== "decision" || !plan.liveReview.intent.reject.length) return;
    const key = fileKey({ ...file, path: parentPath(file.path) });
    return cleanupDirectories?.find(candidate => fileKey(candidate.file) === key && sameInode(candidate.identity, previous));
  }
  private captureSparseParentRebind(database: Database, record: CopyRecord, file: FileIdentity, previous: RootIdentities["publish"]): SparseParentRebind {
    let parking: { prior: JournalRecord; intent: DirectoryIntent } | undefined;
    for (const prior of Object.values(database.journals)) {
      const intent = this.rebindParkingIntent(prior, record, file, previous);
      if (intent && (!parking || (prior.appliedOrder ?? 0) > (parking.prior.appliedOrder ?? 0))) parking = { prior, intent };
    }
    if (!parking) throw new WorkspaceConflictError(`Owned live parent identity changed or is missing: ${file.path}`);
    const rebind = { rejectId: parking.prior.transaction.id, previous, parkingFingerprint: hash(parking.intent) };
    this.assertSparseParentRebind(database, record, file, rebind);
    return rebind;
  }
  private assertSparseParentRebind(database: Database, record: CopyRecord, file: FileIdentity, rebind: SparseParentRebind): void {
    if (!sameInode(this.settledSparseParent(record, file), rebind.previous)) throw new WorkspaceConflictError(`Parked live parent binding changed: ${file.path}`);
    const prior = database.journals[rebind.rejectId];
    if (prior) {
      this.assertDirectoryPlan(record, prior.cleanupDirectories, prior.parkedDirectories);
      this.assertSparseIntentFingerprint(prior);
    }
    const intent = this.rebindParkingIntent(prior, record, file, rebind.previous);
    if (!intent || prior?.transaction.id !== rebind.rejectId || !Array.isArray(prior.parkedDirectories) || !prior.parkedDirectories.includes(fileKey(intent.file)) ||
        prior.parkingFingerprint !== this.parkingFingerprint(prior) || hash(intent) !== rebind.parkingFingerprint || !this.verifyParked(record, intent, true)) {
      throw new WorkspaceConflictError(`Original Reject parking evidence changed: ${file.path}`);
    }
  }
  private assertOwnedReplacement(record: CopyRecord, file: FileIdentity, parent: RootIdentities["publish"]): void {
    let directory = { ...file, path: parentPath(file.path) };
    let owned = record.ownedDirectories?.[fileKey(directory)];
    if (!owned || !sameInode(owned.identity, parent)) throw new WorkspaceConflictError(`Owned live parent identity changed or is missing: ${file.path}`);
    for (;;) {
      const attached = this.directoryState(record, directory);
      const ancestor = { ...file, path: parentPath(directory.path) };
      const ancestorState = this.directoryState(record, ancestor);
      if (attached.kind !== "directory" || attached.dev !== owned.identity.dev || attached.ino !== owned.identity.ino ||
          ancestorState.kind !== "directory" || ancestorState.dev !== owned.parent.dev || ancestorState.ino !== owned.parent.ino) {
        throw new WorkspaceConflictError(`Owned live parent identity changed or is missing: ${file.path}`);
      }
      const next = ancestor.path && record.ownedDirectories?.[fileKey(ancestor)];
      if (!next || !sameInode(next.identity, owned.parent)) return;
      directory = ancestor;
      owned = next;
    }
  }
  private hasOwnedDirectoryAncestor(record: CopyRecord, file: FileIdentity): boolean {
    if (!record.ownedDirectories) return false;
    for (let path = parentPath(file.path); path; path = parentPath(path)) {
      const directory = { ...file, path };
      const intent = record.ownedDirectories[fileKey(directory)];
      if (!intent) continue;
      const current = this.directoryState(record, directory);
      if (current.kind === "directory" && current.dev === intent.identity.dev && current.ino === intent.identity.ino) return true;
    }
    return false;
  }
  private liveParent(record: CopyRecord, file: FileIdentity): RootIdentities["publish"] {
    const root = this.root(record, file);
    const entry = sourceEntry(root.publishDirectory, parentPath(file.path), { rootIdentity: this.rootIdentity(record, root, "publish") });
    if (entry.kind !== "directory" || !entry.dev || !entry.ino) throw new WorkspaceConflictError(`Live writes require an existing project parent directory: ${file.path}`);
    const parent = { dev: entry.dev, ino: entry.ino };
    this.assertSparseOwnedParent(record, file, parent);
    return parent;
  }

  private mutationBinding(record: CopyRecord, file: FileIdentity, area: "staged" | "publish", parent?: RootIdentities["publish"]) {
    const mapping = this.root(record, file);
    const root = area === "publish" ? mapping.publishDirectory : mapping.stagedDirectory;
    if (area === "publish" && record.copy.reviewMode === "live") {
      if (!parent || hash(parent) !== hash(this.liveParent(record, file))) throw new WorkspaceConflictError(`Live parent identity changed: ${file.path}`);
      const relativeParent = parentPath(file.path);
      // Until the writer can pin a separate parent identity under the approved root, anchor
      // nested writes at the existing parent so the writer cannot recreate a removed parent.
      if (relativeParent) return { root: join(root, relativeParent), path: basename(file.path), rootIdentity: parent };
    }
    return { root, path: file.path, rootIdentity: this.rootIdentity(record, mapping, area) };
  }

  private directoryState(record: CopyRecord, file: FileIdentity) {
    const root = this.root(record, file, true);
    return sourceEntry(root.publishDirectory, file.path, { rootIdentity: this.rootIdentity(record, root, "publish") });
  }
  private planDirectoryCleanup(record: CopyRecord, plan: PublishPlan, ownedAfter: readonly FileImage[]): DirectoryIntent[] {
    if (plan.liveReview?.intent.kind !== "decision" && plan.kind !== "reject") return [];
    const retained = new Map(record.baseline.map(image => [fileKey(image.file), image]));
    for (const image of Object.values(record.liveImages ?? {})) retained.set(fileKey(image.file), image);
    for (const image of ownedAfter) retained.set(fileKey(image.file), image);
    const beneath = (dir: FileIdentity, file: FileIdentity) => dir.rootId === file.rootId && dir.workspaceId === file.workspaceId && file.path.startsWith(`${dir.path}/`);
    return Object.values(record.ownedDirectories ?? {}).filter(({ file }) => plan.writes.some((write, index) =>
      write.version.kind === "absent" && plan.expected[index]?.version.kind === "file" && beneath(file, write.file)) &&
      ![...retained.values()].some(image => image.version.kind !== "absent" && beneath(file, image.file)))
      .sort((a, b) => b.file.path.split("/").length - a.file.path.split("/").length || a.file.path.localeCompare(b.file.path));
  }
  private verifyParked(record: CopyRecord, intent: DirectoryIntent, allowReplacement = false): boolean {
    const native = nativeSafety();
    const depot = pinDirectory(join(this.privateDirectory, "native-operations"), undefined, true);
    try {
      const entry = native.inspect(depot.fd, intent.donor, false, 0);
      if (entry.kind === "absent") return false;
      if (entry.kind !== "directory" || entry.dev !== intent.identity.dev || entry.ino !== intent.identity.ino ||
          (!allowReplacement && this.directoryState(record, intent.file).kind !== "absent")) throw new WorkspaceConflictError(`Uncertain parked directory; retained evidence: ${intent.file.path}`);
      const dir = native.pinAt(depot.fd, intent.donor, false);
      try {
        if (dir.dev !== intent.identity.dev || dir.ino !== intent.identity.ino || native.list(dir.fd).length) throw new WorkspaceConflictError(`Parked directory contains unexpected data; retained evidence: ${intent.file.path}`);
      } finally { native.close(dir.fd); }
      return true;
    } finally { native.close(depot.fd); }
  }
  private verifySparseParking(record: CopyRecord, entry: JournalRecord): void {
    if (!record.copy.liveBacking || !entry.cleanupDirectories?.length) return;
    const parked = new Map<string, DirectoryIntent>();
    for (const intent of entry.cleanupDirectories) {
      const key = fileKey(intent.file);
      if (this.verifyParked(record, intent)) parked.set(key, intent);
      else if (entry.parkedDirectories?.includes(key)) throw new WorkspaceConflictError(`Parked directory evidence is missing: ${intent.file.path}`);
    }
    if (!parked.size) return;
    // Parking starts only after every publish and staged rebase. An unrecorded rename
    // still has to be connected to the exact attached or independently parked parent.
    const complete = (paths: readonly FileIdentity[]) => paths.length === entry.transaction.plan.writes.length;
    if (!complete(entry.transaction.appliedPaths) || !complete(entry.rebasedPaths)) throw new WorkspaceConflictError("Directory parking precedes file progress.");
    for (const intent of parked.values()) {
      const parent = { ...intent.file, path: parentPath(intent.file.path) };
      const parkedParent = parked.get(fileKey(parent));
      const identity = parkedParent?.identity ?? this.directoryState(record, parent);
      if (identity.dev !== intent.parent.dev || identity.ino !== intent.parent.ino || ("kind" in identity && identity.kind !== "directory")) {
        throw new WorkspaceConflictError(`Parked directory parent identity changed: ${intent.file.path}`);
      }
    }
  }
  private hasParkedParent(entry: JournalRecord, record: CopyRecord, file: FileIdentity): boolean {
    return (entry.cleanupDirectories ?? []).some(intent => intent.file.rootId === file.rootId && file.path.startsWith(`${intent.file.path}/`) && this.verifyParked(record, intent));
  }
  private parkingFingerprint(entry: JournalRecord): string {
    return hash({ id: entry.transaction.id, intent: entry.sparseIntent, cleanup: entry.cleanupDirectories, parked: entry.parkedDirectories });
  }
  private async directoriesForUndo(id: string, record: CopyRecord, database: Database): Promise<DirectoryIntent[]> {
    const prior = database.journals[id];
    const decision = prior?.transaction.plan.liveReview?.intent;
    if (!prior || prior.transaction.id !== id || prior.transaction.status !== "applied" || prior.transaction.plan.copyId !== record.copy.id ||
        prior.transaction.plan.agentId !== record.copy.agentId || prior.transaction.plan.kind !== "live-review" || decision?.kind !== "decision") {
      throw new WorkspacePermissionError("Directory Undo journal ownership changed.");
    }
    if (this.latestLiveDecisionIn(database, record)?.id !== id) throw new WorkspaceConflictError("Only the latest live decision group can be undone.");
    if (record.copy.liveBacking) {
      this.assertDirectoryPlan(record, prior.cleanupDirectories, prior.parkedDirectories);
      if (prior.sparseIntent === undefined && !id.startsWith("journal-v1-")) {
        await this.assertLegacySparseKeep(record, prior);
        return [];
      }
      this.assertSparseIntentFingerprint(prior);
      if (decision.reject.length) {
        if (prior.parkingFingerprint !== this.parkingFingerprint(prior)) throw new WorkspaceConflictError("Original Reject parking evidence changed.");
      } else if (prior.cleanupDirectories?.length || prior.parkedDirectories?.length) {
        throw new WorkspaceError("Keep cannot own parked directories.");
      }
    }
    return (prior.cleanupDirectories ?? []).filter(intent => prior.parkedDirectories?.includes(fileKey(intent.file))).reverse();
  }
  private async parkedForUndo(id: string, record: CopyRecord): Promise<DirectoryIntent[]> {
    const dirs = await this.directoriesForUndo(id, record, await this.database());
    for (const intent of dirs) {
      if (!this.verifyParked(record, intent)) throw new WorkspaceConflictError(`Undo directory evidence is missing: ${intent.file.path}`);
    }
    return dirs;
  }
  private async parkOwnedDirectories(entry: JournalRecord, record: CopyRecord, signal?: AbortSignal, recoveryPolicy?: PolicySnapshot): Promise<DirectoryIntent[]> {
    const parked: DirectoryIntent[] = [];
    if (!entry.cleanupDirectories?.length) return parked;
    const native = nativeSafety();
    const depot = pinDirectory(join(this.privateDirectory, "native-operations"), undefined, true);
    try {
      for (const intent of entry.cleanupDirectories) {
        signal?.throwIfAborted();
        const policy = (await this.publicationAuthority(entry, record, "Policy changed before directory cleanup.", recoveryPolicy)).policies.get(record.copy.id)!;
        await this.permission(record, intent.file, "write", "publish", policy);
        await this.verifyCheckout(record);
        signal?.throwIfAborted();
        if (!this.verifyParked(record, intent)) {
          const state = this.directoryState(record, intent.file);
          const parentPathname = parentPath(intent.file.path);
          const parentState = this.directoryState(record, { ...intent.file, path: parentPathname });
          if (state.kind !== "directory" || state.dev !== intent.identity.dev || state.ino !== intent.identity.ino ||
              parentState.dev !== intent.parent.dev || parentState.ino !== intent.parent.ino) continue;
          const root = this.root(record, intent.file);
          const parent = pinDirectory(join(root.publishDirectory, parentPathname), intent.parent);
          try {
            const leaf = basename(intent.file.path);
            const dir = native.pinAt(parent.fd, leaf, false);
            try {
              if (dir.dev !== intent.identity.dev || dir.ino !== intent.identity.ino || native.list(dir.fd).length) continue;
              await this.options.fault?.({ point: "before-directory-park", journalId: entry.transaction.id, file: intent.file, index: parked.length });
              if (record.copy.liveBacking) {
                const latest = (await this.publicationAuthority(entry, record, "Policy changed before directory cleanup.", recoveryPolicy)).policies.get(record.copy.id)!;
                await this.permission(record, intent.file, "write", "publish", latest);
                this.verifySparseParking(record, await this.revalidateSparseIntent(record, entry));
                await this.verifyCheckout(record);
              }
              signal?.throwIfAborted();
              const attached = this.directoryState(record, { ...intent.file, path: parentPathname });
              const leafState = native.inspect(parent.fd, leaf, false, 0);
              if (leafState.dev !== intent.identity.dev || leafState.ino !== intent.identity.ino || native.list(dir.fd).length) continue;
              if (attached.dev !== intent.parent.dev || attached.ino !== intent.parent.ino) continue;
              native.mutate(parent.fd, leaf, depot.fd, intent.donor, false);
              try {
                const afterParent = this.directoryState(record, { ...intent.file, path: parentPathname });
                if (afterParent.dev !== intent.parent.dev || afterParent.ino !== intent.parent.ino || !this.verifyParked(record, intent)) throw new WorkspaceConflictError(`Directory cleanup did not retain its identity: ${intent.file.path}`);
              } catch (error) {
                // Never delete a raced entry. Restore without overwriting, or leave evidence in the private depot.
                if (native.inspect(parent.fd, leaf, false, 0).kind === "absent") {
                  native.mutate(depot.fd, intent.donor, parent.fd, leaf, false);
                }
                throw error;
              }
              await this.options.fault?.({ point: "after-directory-park", journalId: entry.transaction.id, file: intent.file, index: parked.length });
            } finally { native.close(dir.fd); }
          } finally { native.close(parent.fd); }
        }
        parked.push(intent);
        await this.update(database => {
          const stored = database.journals[entry.transaction.id]!;
          stored.parkedDirectories = [...new Set([...(stored.parkedDirectories ?? []), fileKey(intent.file)])];
        });
      }
      return parked;
    } finally { native.close(depot.fd); }
  }
  private createDirectoryIntent(depot: number, file: FileIdentity, parent: RootIdentities["publish"], mode: number): DirectoryIntent {
    const native = nativeSafety();
    const donor = `live-parent-${randomUUID()}`;
    const pin = native.pinAt(depot, donor, true);
    try {
      if (pin.dev !== parent.dev) throw new WorkspaceConflictError("Live directory creation requires private journal storage on the same filesystem.");
      fchmodSync(pin.fd, mode);
      native.sync(pin.fd);
      return { file, donor, parent, identity: { dev: pin.dev, ino: pin.ino } };
    } finally { native.close(pin.fd); }
  }
  private missingDirectoryFiles(file: FileIdentity, proof: MissingParentProof): FileIdentity[] {
    if (!inodeIdentity(proof.identity) || !Array.isArray(proof.components) || !proof.components.length ||
        proof.components.some(part => typeof part !== "string" || safeRelative(part).includes("/"))) throw new WorkspaceError("Invalid missing live parent proof.");
    let path = safeRelative(proof.ancestor, true);
    const files = proof.components.map(part => ({ ...file, path: path = path ? `${path}/${part}` : part }));
    if (path !== parentPath(file.path)) throw new WorkspaceError("Missing live parent proof has the wrong target.");
    return files;
  }
  private async prepareMissingDirectoryIntents(record: CopyRecord, file: FileIdentity, proof: MissingParentProof, policy: PolicySnapshot, signal?: AbortSignal): Promise<DirectoryIntent[]> {
    const files = this.missingDirectoryFiles(file, proof);
    for (const directory of files) await this.permission(record, directory, "write", "publish", policy);
    signal?.throwIfAborted();
    this.assertMissingParent(record, file, proof);
    const depot = pinDirectory(join(this.privateDirectory, "native-operations"), undefined, true);
    try {
      let parent = proof.identity;
      return files.map(directory => {
        const intent = this.createDirectoryIntent(depot.fd, directory, parent, 0o755);
        parent = intent.identity;
        return intent;
      });
    } finally { nativeSafety().close(depot.fd); }
  }
  private assertDirectoryPlan(record: CopyRecord, dirs?: DirectoryIntent[], progress?: string[]): void {
    if ((dirs !== undefined && !Array.isArray(dirs)) || (progress !== undefined && !Array.isArray(progress))) throw new WorkspaceError("Invalid live directory plan.");
    const keys = new Set<string>(), donors = new Set<string>(), identities = new Set<string>();
    for (const intent of dirs ?? []) {
      if (!intent?.file || typeof intent.file.path !== "string" || !intent.file.path ||
          typeof intent.donor !== "string" || !/^live-parent-[a-f0-9-]+$/u.test(intent.donor) ||
          !inodeIdentity(intent.identity) || !inodeIdentity(intent.parent) || intent.identity.dev !== intent.parent.dev ||
          sameInode(intent.identity, intent.parent)) throw new WorkspaceError("Invalid live directory intent.");
      this.root(record, intent.file, true);
      const key = fileKey(intent.file);
      const identity = `${intent.identity.dev}:${intent.identity.ino}`;
      if (keys.has(key) || donors.has(intent.donor) || identities.has(identity)) throw new WorkspaceError("Duplicate live directory intent.");
      keys.add(key); donors.add(intent.donor); identities.add(identity);
    }
    if (progress && (new Set(progress).size !== progress.length || progress.some(key => !keys.has(key)))) throw new WorkspaceError("Invalid live directory progress.");
  }
  private sparseIntentFingerprint(entry: JournalRecord): string {
    const { transaction: { id, plan }, baselineRevision, stageBefore, stageAfter, liveParents, sparseWrite, missingParent, directories, cleanupDirectories } = entry;
    return hash({ id, plan, baselineRevision, stageBefore, stageAfter, liveParents, sparseWrite, missingParent, directories, cleanupDirectories });
  }
  private assertSparseIntentFingerprint(entry: JournalRecord): void {
    if (!entry.transaction.id.startsWith("journal-v1-") || entry.sparseIntent?.schemaVersion !== 1 ||
        entry.sparseIntent.fingerprint !== this.sparseIntentFingerprint(entry)) {
      throw new WorkspaceError("Invalid or missing versioned sparse journal intent.");
    }
  }
  private assertSparseImageRows(images: readonly FileImage[], keys: readonly string[], label: string): void {
    if (!Array.isArray(images) || images.length !== keys.length || images.some((image, i) => {
      if (!image?.file || fileKey(image.file) !== keys[i] || !image.version) return true;
      const { version, content } = image as FileImage;
      if (version.kind === "absent") return content !== null || Object.keys(version).length !== 1;
      return version.kind !== "file" || !Number.isInteger(version.mode) || version.mode < 0 || version.mode > 0o777 ||
        typeof version.sha256 !== "string" || !/^[0-9a-f]{64}$/u.test(version.sha256) || !Number.isSafeInteger(version.sizeBytes) || version.sizeBytes < 0 ||
        !content || typeof content.id !== "string" || !content.id || content.sha256 !== version.sha256 || content.sizeBytes !== version.sizeBytes;
    })) throw new WorkspaceError(`Invalid sparse ${label} image receipt: count, path, or image differs.`);
  }
  private sparseJournalImageKeys(record: CopyRecord, entry: JournalRecord): string[] {
    const { plan } = entry.transaction;
    if (!Array.isArray(plan.writes) || !plan.writes.length || plan.writes.some(image => !image?.file)) throw new WorkspaceError("Invalid sparse write images.");
    const keys = plan.writes.map(({ file }) => {
      this.root(record, file);
      return fileKey(file);
    });
    if (new Set(keys).size !== keys.length) throw new WorkspaceError("Duplicate sparse write paths.");
    if (plan.targetId !== this.targetId(record, plan.writes.map(({ file }) => file))) throw new WorkspaceError("Invalid sparse publish target.");
    this.assertSparseImageRows(plan.writes, keys, "write");
    this.assertSparseImageRows(plan.expected, keys, "outgoing");
    this.assertSparseImageRows(entry.stageBefore, keys, "stage-before");
    this.assertSparseImageRows(entry.stageAfter, keys, "stage-after");
    return keys;
  }
  private assertSparseReviewImages(entry: JournalRecord, keys: readonly string[]): LiveReviewImages {
    const images = entry.transaction.plan.liveReview?.images;
    const parents = entry.liveParents;
    if (!images || !Array.isArray(parents) || parents.length !== keys.length || !Array.isArray(images.parents) ||
        images.parents.length !== keys.length || images.parents.some((parent, i) => !inodeIdentity(parent) || hash(parents[i]) !== hash(parent))) {
      throw new WorkspaceError("Invalid sparse review parent receipt.");
    }
    for (const rows of [images.baselineBefore, images.baselineAfter, images.ownedBefore, images.ownedAfter, images.withoutKept]) {
      this.assertSparseImageRows(rows, keys, "review");
    }
    if (hash(entry.stageBefore) !== hash(images.ownedBefore) || hash(entry.stageAfter) !== hash(images.ownedAfter)) {
      throw new WorkspaceError("Sparse stage images do not match owned review images.");
    }
    return images;
  }
  private legacySparseKeepError(cause?: unknown): WorkspaceError {
    return new WorkspaceError("Unversioned sparse journal is not a verified metadata-only Keep. Retain the journal and native evidence for manual reconciliation; do not delete them or retry the write.", { cause });
  }
  private async assertLegacySparseKeep(record: CopyRecord, entry: JournalRecord): Promise<void> {
    const { transaction: { plan, id, status, appliedPaths }, rebasedPaths } = entry;
    const committed = status === "applied";
    const decision = plan.liveReview?.intent;
    const fail = () => new WorkspaceError("Historical Keep structure differs.");
    try {
      if (!/^journal-[0-9a-f-]+$/u.test(id) || entry.sparseIntent !== undefined || plan.kind !== "live-review" ||
          plan.agentId !== record.copy.agentId || plan.copyId !== record.copy.id || decision?.kind !== "decision" ||
          !Array.isArray(decision.reject) || decision.reject.length || !Array.isArray(decision.keep) || !decision.keep.length ||
          entry.sparseWrite !== undefined || entry.missingParent !== undefined || entry.directories !== undefined || entry.cleanupDirectories !== undefined ||
          entry.installedDirectories !== undefined || entry.parkedDirectories !== undefined || entry.parkingFingerprint !== undefined || entry.commandAncestors !== undefined ||
          entry.recoveries !== undefined || entry.liveKeptBefore !== undefined || plan.undoOf !== undefined || plan.selection !== undefined) throw fail();
      const keys = this.sparseJournalImageKeys(record, entry);
      const images = this.assertSparseReviewImages(entry, keys);
      const prefix = (paths: readonly FileIdentity[]) => Array.isArray(paths) && paths.length <= keys.length &&
        paths.every((file, i) => !!file && fileKey(file) === keys[i]);
      if (!prefix(appliedPaths) || !prefix(rebasedPaths) || (rebasedPaths.length && appliedPaths.length !== keys.length) ||
          (committed ? !Number.isSafeInteger(entry.appliedOrder) || entry.appliedOrder! < 1 || rebasedPaths.length !== keys.length :
            !["pending", "recovery-required"].includes(status) || entry.appliedOrder !== undefined || record.copy.baselineRevision !== entry.baselineRevision) ||
          hash(plan.expected) !== hash(plan.writes) ||
          hash(images.ownedBefore) !== hash(images.ownedAfter) ||
          (images.inverse !== undefined && (!Array.isArray(images.inverse) || images.inverse.length !== keys.length))) throw fail();
      if (!committed || plan.sparseOutgoing !== undefined) this.sparseOutgoingRows(record, plan, entry.liveParents);
      if (!committed) this.publicationReceipt(entry);
      for (const [i, { file }] of plan.expected.entries()) {
        if (mutationWasStarted(this.mutationDirectory(`${id}-publish-${i}`)) || mutationWasStarted(this.mutationDirectory(`${id}-stage-${i}`))) throw fail();
        if (!committed) {
          const base = this.baselineImage(record, file);
          if (hash(base) !== hash(images.baselineBefore[i]) || hash(record.liveImages?.[keys[i]!] ?? base) !== hash(images.ownedBefore[i])) throw fail();
        }
      }

      // Rebuild each historical selection by its original ID. Re-diffing all selected
      // rows together could pair an addition/deletion differently from the full proposal.
      let index = 0;
      for (const item of decision.keep) {
        if (index >= keys.length || (item?.scope?.kind !== "whole" && item?.scope?.kind !== "hunks")) throw fail();
        const change = async (count: number) => (await this.changes(images.baselineBefore.slice(index, index + count), images.ownedBefore.slice(index, index + count)))
          .find(change => change.id === item.changeId && change.before.length === count);
        const selected = await change(1) ?? (item.scope.kind === "whole" ? await change(2) : undefined);
        if (!selected) throw fail();
        for (const [j, base] of selected.before.entries()) {
          const owned = images.ownedBefore[index]!;
          if (hash(base) !== hash(images.baselineBefore[index]) || hash(selected.after[j]) !== hash(owned)) throw fail();
          await this.assertLegacyKeepRow(images, index, plan.expected[index]!, item.scope);
          index++;
        }
      }
      if (index !== keys.length) throw fail();
    } catch (cause) {
      throw this.legacySparseKeepError(cause);
    }
  }
  private async assertLegacyKeepRow(images: LiveReviewImages, i: number, live: FileImage, scope: ChangeSelection[number]["scope"]): Promise<void> {
    const base = images.baselineBefore[i]!, owned = images.ownedBefore[i]!;
    const next = images.baselineAfter[i]!, guard = images.withoutKept[i]!;
    const a = text(await this.bytes(base)), b = text(await this.bytes(owned)), captured = text(await this.bytes(live));
    const hunks = a === undefined || b === undefined ? [] : textChanges(a, b);
    const kept = new Set(scope.kind === "hunks" ? scope.hunkIds : undefined);
    const invalid = () => new WorkspaceError("Historical Keep images, selection or inverse edits differ.");
    if (scope.kind === "hunks" && (!Array.isArray(scope.hunkIds) || !kept.size || kept.size !== scope.hunkIds.length ||
        [...kept].some(id => !hunks.some(({ hunk }) => hunk.id === id)))) throw invalid();
    let inverse: NonNullable<LiveReviewImages["inverse"]>[number] = null;
    if (scope.kind === "hunks" && base.version.kind === "file" && owned.version.kind === "file") {
      const selected = (id: string) => kept.has(id), undecided = (id: string) => !kept.has(id);
      const edits = hunks.flatMap(({ hunk, edits }) => edits.map(edit => ({ id: hunk.id, edit })));
      const original = lines(a!);
      if (next.version.kind !== "file" || next.version.mode !== base.version.mode || guard.version.kind !== "file" || guard.version.mode !== owned.version.mode ||
          text(await this.bytes(next)) !== applyEdits(original, edits.filter(({ id }) => selected(id)).map(({ edit }) => edit)) ||
          text(await this.bytes(guard)) !== applyEdits(original, edits.filter(({ id }) => undecided(id)).map(({ edit }) => edit))) throw invalid();
      inverse = { baseline: this.reviewTransition(original, edits, selected, () => false),
        keep: this.reviewTransition(original, edits, () => true, undecided), reject: [] };
    } else {
      if (hash(next) !== hash(owned) || hash(guard) !== hash(base) || (scope.kind === "hunks" && hunks.length !== 1)) throw invalid();
      if (scope.kind === "whole" && base.version.kind === "file" && owned.version.kind === "file" && a !== undefined && b !== undefined) {
        const edits = hunks.flatMap(({ edits }) => edits).map((edit, id) => ({ id: String(id), edit }));
        const backwards = this.reviewTransition(lines(a), edits, () => true, () => false);
        inverse = { baseline: backwards, keep: backwards, reject: [] };
      }
    }
    if (images.inverse !== undefined && hash(images.inverse[i]) !== hash(inverse)) throw invalid();
    if (!same(owned, live) && (!same(owned, guard) || inverse?.keep.length)) {
      if (!inverse || owned.version.kind !== "file" || guard.version.kind !== "file" || live.version.kind !== "file" || b === undefined || captured === undefined ||
          (owned.version.mode !== guard.version.mode && owned.version.mode !== live.version.mode)) throw invalid();
      projectReviewEdit(b, text(await this.bytes(guard))!, captured, inverse.keep);
    }
  }
  private assertSparseJournalShape(record: CopyRecord, entry: JournalRecord): void {
    if (!record.copy.liveBacking) return;
    if (entry.baselineRevision !== record.copy.baselineRevision) throw new WorkspaceConflictError("Sparse journal baseline changed.");
    const { plan } = entry.transaction;
    const { missingParent, sparseWrite } = entry;
    this.assertDirectoryPlan(record, entry.directories, entry.installedDirectories);
    this.assertDirectoryPlan(record, entry.cleanupDirectories, entry.parkedDirectories);
    const imageKeys = this.sparseJournalImageKeys(record, entry);
    const rows = this.sparseOutgoingRows(record, plan, entry.liveParents)!;
    const keys = new Set(imageKeys);
    for (const progress of [entry.transaction.appliedPaths, entry.rebasedPaths]) {
      if (!Array.isArray(progress) || new Set(progress.map(fileKey)).size !== progress.length || progress.some(file => !keys.has(fileKey(file)))) {
        throw new WorkspaceError("Invalid sparse file progress receipt.");
      }
    }
    const dirs = entry.directories ?? [];
    const rebind = sparseWrite?.rebindParent;
    if (plan.kind === "live-apply") {
      const before = plan.expected[0]!;
      const baseline = this.capturedBaseline(record, before.file);
      const owned = record.liveImages?.[fileKey(before.file)] ?? baseline;
      if (rows.length !== 1 || !sparseWrite || typeof sparseWrite.firstTouch !== "boolean" || sparseWrite.firstTouch !== (baseline === undefined) ||
          (sparseWrite.firstTouch && owned !== undefined) || entry.stageBefore.length !== 1 || entry.stageAfter.length !== 1 ||
          !same(entry.stageBefore[0]!, owned ?? absent(before.file)) || !same(entry.stageAfter[0]!, plan.writes[0]!) ||
          (owned && !sparseWrite.refreshBaseline && !same(before, owned))) throw new WorkspaceError("Invalid or missing sparse first-touch write receipt.");
      this.assertSparseBaselineRefresh(record, plan, entry.stageBefore, sparseWrite);
      if (!missingParent && (dirs.length || (!rebind && sparseWrite.preimage !== rows[0]!.fingerprint))) {
        throw new WorkspaceError("Missing required missing-parent write receipt.");
      }
    } else {
      if (sparseWrite !== undefined || missingParent !== undefined || !plan.liveReview ||
          (plan.liveReview.intent.kind !== "undo" && dirs.length)) throw new WorkspaceError("Invalid sparse review directory receipt.");
      this.assertSparseReviewImages(entry, imageKeys);
    }
    if (hash(entry.cleanupDirectories ?? []) !== hash(this.planDirectoryCleanup(record, plan, entry.stageAfter))) {
      throw new WorkspaceError("Sparse directory cleanup differs from owned Reject plan.");
    }
    if (!missingParent && rebind === undefined) return;
    const file = plan.expected[0]?.file;
    const parent = entry.liveParents?.[0];
    if (!file || !inodeIdentity(parent) || plan.kind !== "live-apply" || plan.expected.length !== 1 || plan.writes.length !== 1 ||
        plan.writes[0]?.version.kind !== "file" || plan.expected[0]!.version.kind !== "absent" || !sparseWrite ||
        sparseWrite.firstTouch !== (rebind === undefined) || sparseWrite.refreshBaseline) throw new WorkspaceError("Invalid missing-parent write receipt.");
    if (rebind !== undefined && (!rebind || !inodeIdentity(rebind.previous) || sameInode(rebind.previous, parent) ||
        typeof rebind.rejectId !== "string" || !/^journal-(?:v1-)?[a-f0-9-]+$/u.test(rebind.rejectId) ||
        typeof rebind.parkingFingerprint !== "string" || !/^[a-f0-9]{64}$/u.test(rebind.parkingFingerprint))) {
      throw new WorkspaceError("Invalid sparse parent rebind receipt.");
    }
    if (missingParent) {
      const paths = this.missingDirectoryFiles(file, missingParent);
      let nextParent = missingParent.identity;
      if (dirs.length !== paths.length || dirs.some((intent, i) => {
        const matches = fileKey(intent.file) === fileKey(paths[i]!) && sameInode(intent.parent, nextParent) && inodeIdentity(intent.identity);
        nextParent = intent.identity;
        return !matches;
      }) || !sameInode(parent, nextParent)) throw new WorkspaceError("Missing-parent write does not match its directory intents.");
    }
    if (rows[0]!.fingerprint !== this.sparseAbsentRow(record, file, parent).fingerprint) throw new WorkspaceError("Invalid missing-parent file preimage.");
    const preimage = missingParent ? hash(missingParent) : rows[0]!.fingerprint;
    if (sparseWrite.preimage !== (rebind ? hash({ preimage, rebindParent: rebind }) : preimage)) throw new WorkspaceError("Invalid sparse parent binding fingerprint.");
  }
  private async validateSparseJournal(record: CopyRecord, entry: JournalRecord, database?: Database): Promise<void> {
    if (!record.copy.liveBacking) return;
    if (entry.sparseIntent === undefined && !entry.transaction.id.startsWith("journal-v1-")) {
      await this.assertLegacySparseKeep(record, entry);
      return;
    }
    this.assertSparseJournalShape(record, entry);
    const { plan } = entry.transaction;
    const rebind = entry.sparseWrite?.rebindParent;
    if (rebind) this.assertSparseParentRebind(database ?? await this.database(), record, plan.expected[0]!.file, rebind);
    if (plan.liveReview?.intent.kind === "undo") {
      const id = plan.liveReview.intent.journalId;
      if (plan.undoOf !== id || hash(entry.directories ?? []) !== hash(await this.directoriesForUndo(id, record, database ?? await this.database()))) {
        throw new WorkspaceError("Sparse directory restore differs from original Reject parking evidence.");
      }
    }
    this.assertSparseIntentFingerprint(entry);
  }
  private async revalidateSparseIntent(record: CopyRecord, entry: JournalRecord): Promise<JournalRecord> {
    const database = await this.database();
    const persisted = database.journals[entry.transaction.id];
    if (!persisted || this.sparseIntentFingerprint(persisted) !== this.sparseIntentFingerprint(entry) ||
        !["pending", "recovery-required"].includes(persisted.transaction.status)) throw new WorkspaceConflictError("Sparse journal intent changed before mutation.");
    await this.validateSparseJournal(database.copies[record.copy.id]!, persisted, database);
    return persisted;
  }
  private async sparsePublicationRecord(record: CopyRecord, entry: JournalRecord, database?: Database): Promise<CopyRecord> {
    await this.validateSparseJournal(record, entry, database);
    if (!record.copy.liveBacking || !entry.sparseWrite?.rebindParent) return record;
    // Only this journal sees the new binding until its file and ownership commit together.
    const { file } = entry.transaction.plan.expected[0]!;
    return { ...record, sparseParents: { ...record.sparseParents, [fileKey(file)]: entry.liveParents![0]! } };
  }
  /** Recover from donor/attachment identities, including a rename whose progress was not recorded. */
  private verifySparseDirectoryIntents(record: CopyRecord, entry: JournalRecord, allowPending = false): ReadonlySet<string> {
    const pending = new Set<string>();
    if (!record.copy.liveBacking) return pending;
    if (entry.sparseWrite?.rebindParent && !entry.missingParent) {
      this.assertOwnedReplacement(record, entry.transaction.plan.expected[0]!.file, entry.liveParents![0]!);
    }
    if (!entry.directories?.length) return pending;
    const dirs = entry.directories;
    const native = nativeSafety();
    const depot = pinDirectory(join(this.privateDirectory, "native-operations"), undefined, true);
    try {
      for (const intent of dirs) {
        const key = fileKey(intent.file);
        if (!/^live-parent-[a-f0-9-]+$/u.test(intent.donor) || !inodeIdentity(intent.identity) || !inodeIdentity(intent.parent)) {
          throw new WorkspaceError("Invalid live directory intent.");
        }
        const parent = { ...intent.file, path: parentPath(intent.file.path) };
        const parentPending = pending.has(fileKey(parent));
        const state = this.directoryState(record, intent.file);
        const donor = native.inspect(depot.fd, intent.donor, false, 0);
        if (!parentPending) {
          const attachedParent = this.directoryState(record, parent);
          if (attachedParent.kind !== "directory" || attachedParent.dev !== intent.parent.dev || attachedParent.ino !== intent.parent.ino) {
            throw new WorkspaceConflictError(`Live directory parent identity changed: ${intent.file.path}`);
          }
        }
        if (!parentPending && state.kind === "directory" && sameInode({ dev: state.dev!, ino: state.ino! }, intent.identity) && donor.kind === "absent") continue;
        if (!allowPending || entry.installedDirectories?.includes(key) || state.kind !== "absent" || donor.kind !== "directory" ||
            donor.dev !== intent.identity.dev || donor.ino !== intent.identity.ino) throw new WorkspaceConflictError(`Live directory destination changed: ${intent.file.path}`);
        pending.add(key);
      }
      return pending;
    } finally { native.close(depot.fd); }
  }
  private async prepareDirectoryIntents(record: CopyRecord, plan: PublishPlan, policy: PolicySnapshot, modes?: ReadonlyMap<string, number>, signal?: AbortSignal, launch?: ReadonlyMap<string, RootIdentities["publish"]>): Promise<DirectoryIntent[]> {
    if (record.copy.reviewMode !== "live" || plan.kind !== "live-apply") return [];
    const intents = new Map<string, DirectoryIntent>();
    const native = nativeSafety();
    const depot = pinDirectory(join(this.privateDirectory, "native-operations"), undefined, true);
    try {
      for (const image of plan.writes) {
        if (image.version.kind !== "file") continue;
        const file = image.file;
        let parent = this.rootIdentity(record, this.root(record, file), "publish");
        let path = "";
        for (const leaf of file.path.split("/").slice(0, -1)) {
          signal?.throwIfAborted();
          path = path ? `${path}/${leaf}` : leaf;
          const directory = { ...file, path };
          const key = fileKey(directory);
          const pending = intents.get(key);
          if (pending) { parent = pending.identity; continue; }
          const entry = this.directoryState(record, directory);
          const captured = launch?.get(path);
          if (entry.kind === "directory" && entry.dev && entry.ino && !modes?.has(path)) {
            if (launch && (!captured || entry.dev !== captured.dev || entry.ino !== captured.ino)) throw new WorkspaceConflictError(`Live command parent changed: ${path}`);
            parent = captured ?? { dev: entry.dev, ino: entry.ino }; continue;
          }
          if (entry.kind !== "absent" || (modes && !modes.has(path))) throw new WorkspaceConflictError(`Live parent changed or is not a directory: ${path}`);
          await this.permission(record, directory, "write", "publish", policy);
          const intent = this.createDirectoryIntent(depot.fd, directory, parent, modes?.get(path) ?? 0o755);
          intents.set(key, intent);
          parent = intent.identity;
        }
      }
      if (modes && intents.size !== modes.size) throw new WorkspaceConflictError("A new empty directory without an eligible file is unsupported.");
      return [...intents.values()];
    } finally { native.close(depot.fd); }
  }
  private async installDirectories(entry: JournalRecord, record: CopyRecord, signal?: AbortSignal, proof?: AuthorizedOperation, recoveryPolicy?: PolicySnapshot): Promise<void> {
    if (!entry.directories?.length) return;
    const native = nativeSafety();
    const depot = pinDirectory(join(this.privateDirectory, "native-operations"), undefined, true);
    try {
      for (const [index, intent] of entry.directories.entries()) {
        signal?.throwIfAborted();
        const policy = (await this.publicationAuthority(entry, record, "Policy changed before directory creation.", recoveryPolicy)).policies.get(record.copy.id)!;
        await this.permission(record, intent.file, "write", "publish", policy);
        if (record.copy.liveBacking) await this.options.fault?.({ point: "before-directory-install", journalId: entry.transaction.id, file: intent.file, index });
        // The first successful install necessarily invalidates the exact absence authorization.
        if (proof && (!entry.missingParent || index === 0)) await this.options.revalidateAuthorization!(proof);
        if (record.copy.liveBacking) {
          const latest = (await this.publicationAuthority(entry, record, "Policy changed before directory creation.", recoveryPolicy)).policies.get(record.copy.id)!;
          await this.permission(record, intent.file, "write", "publish", latest);
        }
        const persisted = record.copy.liveBacking ? await this.revalidateSparseIntent(record, entry) : entry;
        await this.verifyCheckout(record);
        signal?.throwIfAborted();
        if (proof && entry.missingParent && index === 0) this.assertMissingParent(record, entry.transaction.plan.writes[0]!.file, entry.missingParent);
        this.verifySparseDirectoryIntents(record, persisted, true);
        this.verifyCommandAncestors(record, entry.commandAncestors);
        const root = this.root(record, intent.file);
        const parent = pinDirectory(join(root.publishDirectory, parentPath(intent.file.path)), intent.parent);
        try {
          const leaf = basename(intent.file.path);
          const current = native.inspect(parent.fd, leaf, false, 0);
          const donor = native.inspect(depot.fd, intent.donor, false, 0);
          if (current.kind === "absent" && donor.kind === "directory" && donor.dev === intent.identity.dev && donor.ino === intent.identity.ino) {
            const prepared = native.pinAt(depot.fd, intent.donor, false);
            try {
              if (prepared.dev !== intent.identity.dev || prepared.ino !== intent.identity.ino || native.list(prepared.fd).length) {
                throw new WorkspaceConflictError(`Prepared live directory changed: ${intent.file.path}`);
              }
              native.mutate(depot.fd, intent.donor, parent.fd, leaf, false);
              if (record.copy.liveBacking) await this.options.fault?.({ point: "after-directory-install", journalId: entry.transaction.id, file: intent.file, index });
            } finally { native.close(prepared.fd); }
          } else if (current.kind !== "directory" || current.dev !== intent.identity.dev || current.ino !== intent.identity.ino || donor.kind !== "absent") {
            throw new WorkspaceConflictError(`Live directory destination changed: ${intent.file.path}`);
          }
          this.verifyCommandAncestors(record, entry.commandAncestors);
          const installed = this.directoryState(record, intent.file);
          if (installed.dev !== intent.identity.dev || installed.ino !== intent.identity.ino) throw new WorkspaceConflictError(`Installed live directory moved: ${intent.file.path}`);
          await this.update(database => {
            const stored = database.journals[entry.transaction.id]!;
            stored.installedDirectories = [...new Set([...(stored.installedDirectories ?? []), fileKey(intent.file)])];
          });
        } finally { native.close(parent.fd); }
      }
    } finally { native.close(depot.fd); }
  }
  private verifyCommandAncestors(record: CopyRecord, ancestors?: readonly { file: FileIdentity; identity: RootIdentities["publish"] }[]): void {
    for (const { file, identity } of ancestors ?? []) {
      const current = this.directoryState(record, file);
      if (current.kind !== "directory" || current.dev !== identity.dev || current.ino !== identity.ino) throw new WorkspaceConflictError(`Live command parent changed: ${file.path || "."}`);
    }
  }
  private async persistPending(record: CopyRecord, inputPlan: PublishPlan, rebase: { before: FileImage[]; after: FileImage[] }, signal?: AbortSignal, directoryModes?: ReadonlyMap<string, number>, launch?: ReadonlyMap<string, RootIdentities["publish"]>, sparseWrite?: JournalRecord["sparseWrite"], missingParent?: MissingParentProof): Promise<PublishTransaction> {
    let plan = inputPlan;
    if (!!record.copy.liveBacking !== (plan.sparseOutgoing !== undefined || missingParent !== undefined)) throw new WorkspaceError("Invalid sparse publication receipt for this copy.");
    await this.verifyCheckout(record);
    const authority = await this.capturePublicationAuthority(record, plan.writes.map((image) => image.file));
    if (authority.policies.get(record.copy.id)!.revision !== plan.policyRevision) throw new WorkspacePermissionError("Policy changed before recording pending publication.");
    // Keep the version visible even if the versioned receipt is missing.
    const id = `journal-${record.copy.liveBacking ? "v1-" : ""}${randomUUID()}`;
    if (launch && plan.writes[0]) await this.options.fault?.({ point: "before-command-admission", journalId: id, file: plan.writes[0].file, index: 0 });
    const ancestors = new Map<string, { file: FileIdentity; identity: RootIdentities["publish"] }>();
    if (launch) for (const { file } of plan.writes) {
      for (let path = parentPath(file.path); ; path = parentPath(path)) {
        const identity = launch.get(path);
        const ancestor = { ...file, path };
        if (identity) ancestors.set(fileKey(ancestor), { file: ancestor, identity: { dev: identity.dev, ino: identity.ino } });
        else if (!directoryModes?.has(path)) throw new WorkspaceConflictError(`Live command parent was not captured: ${path}`);
        if (!path) break;
      }
    }
    const commandAncestors = launch ? [...ancestors.values()] : undefined;
    this.verifyCommandAncestors(record, commandAncestors);
    const undo = plan.liveReview?.intent;
    const directories = missingParent ? await this.prepareMissingDirectoryIntents(record, plan.writes[0]!.file, missingParent, authority.policies.get(record.copy.id)!, signal) :
      undo?.kind === "undo" ? await this.parkedForUndo(undo.journalId, record) : sparseWrite ? [] :
        await this.prepareDirectoryIntents(record, plan, authority.policies.get(record.copy.id)!, directoryModes, signal, launch);
    const cleanupDirectories = this.planDirectoryCleanup(record, plan, rebase.after);
    for (const dir of [...directories, ...cleanupDirectories]) await this.permission(record, dir.file, "write", "publish", authority.policies.get(record.copy.id)!);
    const pendingParent = (file: FileIdentity) => directories.find(intent => fileKey(intent.file) === fileKey({ ...file, path: parentPath(file.path) }));
    const liveParents = record.copy.reviewMode === "live" ? plan.writes.map(({ file }, index) => pendingParent(file)?.identity ??
      (sparseWrite?.rebindParent ? plan.sparseOutgoing?.rows[index]?.parent : undefined) ??
      ancestors.get(fileKey({ ...file, path: parentPath(file.path) }))?.identity ?? this.liveParent(record, file)) : undefined;
    // The donor's actual identity, not the absence proof, is the future native mutation parent.
    if (missingParent) plan = { ...plan, sparseOutgoing: { schemaVersion: 1, rows: [this.sparseAbsentRow(record, plan.writes[0]!.file, liveParents![0]!)] } };
    const transaction: PublishTransaction = { id, plan: structuredClone(plan), status: "pending", appliedPaths: [], createdAt: new Date().toISOString() };
    const outgoingRows = this.sparseOutgoingRows(record, plan, liveParents);
    const entry: JournalRecord = { transaction, baselineRevision: record.copy.baselineRevision, stageBefore: rebase.before, stageAfter: rebase.after, rebasedPaths: [], policyReceipt: authority.receipt,
      ...(liveParents ? { liveParents } : {}), ...(sparseWrite ? { sparseWrite } : {}), ...(missingParent ? { missingParent } : {}), ...(commandAncestors ? { commandAncestors } : {}), ...(directories.length ? { directories } : {}), ...(cleanupDirectories.length ? { cleanupDirectories } : {}), ...(this.liveKeep(record, plan) ? { liveKeptBefore: plan.writes.map(({ file }) => this.baselineImage(record, file)) } : {}) };
    if (record.copy.liveBacking) entry.sparseIntent = { schemaVersion: 1, fingerprint: this.sparseIntentFingerprint(entry) };
    await this.update(async (database) => {
      await this.verifyCheckout(record);
      const latest = await this.capturePublicationAuthority(record, plan.writes.map((image) => image.file));
      if (hash(latest.receipt) !== hash(authority.receipt)) throw new WorkspacePermissionError("Policy changed while recording pending publication.");
      const current = database.copies[plan.copyId]!;
      const publicationRecord = await this.sparsePublicationRecord(current, entry, database);
      if (sparseWrite) {
        const file = plan.expected[0]!.file;
        this.assertSparseOwnedParent(publicationRecord, file, liveParents?.[0]);
        if (hash(current.liveImages) !== hash(record.liveImages)) throw new WorkspaceConflictError("Live baseline changed before journaling.");
      }
      if (liveParents) {
        for (const [index, expected] of plan.expected.entries()) {
          if (record.copy.liveBacking) await this.permission(record, expected.file, "read", "staged", latest.policies.get(record.copy.id)!);
          if (!pendingParent(expected.file)) this.mutationBinding(publicationRecord, expected.file, "publish", liveParents[index]);
          if (plan.liveReview && hash(plan.liveReview.images.parents[index]) !== hash(liveParents[index])) {
            throw new WorkspaceConflictError("The review parent changed before journaling.");
          }
          if (((!record.copy.liveBacking || !pendingParent(expected.file)) && !same(await this.image(record, expected.file, "publish"), expected)) ||
              !same(await this.image(record, expected.file, "staged"), rebase.before[index]!)) {
            throw new WorkspaceConflictError(`Live project or mirror changed before journaling: ${expected.file.path}`);
          }
        }
      }

      if (missingParent) this.assertMissingParent(record, plan.writes[0]!.file, missingParent);
      const pending = this.verifySparseDirectoryIntents(record, entry, true);
      for (const row of outgoingRows ?? []) {
        const parent = pendingParent(row.file);
        if (!parent || !pending.has(fileKey(parent.file))) this.assertSparseOutgoingPreimage(record, row);
      }
      this.verifyCommandAncestors(record, commandAncestors);
      signal?.throwIfAborted();
      // A first-touch baseline is durable in plan.expected before either destination is mutated.
      // Commit promotes it into the baseline together with the staged image and journal status.
      database.journals[transaction.id] = entry;
    }, signal);
    if (liveParents) this.freshLiveIntents.add(transaction.id);
    return this.recoveryTransaction(entry);
  }
  private recoveryTransaction(entry: JournalRecord): PublishTransaction {
    const { transaction, reason, stageBefore, stageAfter } = entry;
    const { plan } = transaction;
    // Report a journal's intent, not an assertion that no native evidence exists.
    const metadataOnly = plan.kind === "live-review" && !!plan.liveReview && !entry.directories?.length && !entry.cleanupDirectories?.length &&
      Array.isArray(plan.writes) && plan.writes.length > 0 && Array.isArray(plan.expected) && Array.isArray(stageBefore) && Array.isArray(stageAfter) &&
      stageBefore.length === plan.writes.length && hash(plan.expected) === hash(plan.writes) && hash(stageBefore) === hash(stageAfter);
    return { ...transaction, ...(metadataOnly ? { recoveryMetadataOnly: true } : {}),
      ...(typeof reason === "string" && transaction.status !== "applied" ? { recoveryReason: reason } : {}) };
  }
  private async journalRecord(id: string): Promise<JournalRecord> {
    const record = (await this.database()).journals[id];
    if (!record) throw new WorkspaceError("Unknown publish transaction.");
    return record;
  }
  private sparseOutgoingRows(record: CopyRecord, plan: PublishPlan, parents: JournalRecord["liveParents"]): readonly SparsePublishPreimage[] | undefined {
    const receipt = plan.sparseOutgoing;
    if (receipt === undefined && !record.copy.liveBacking) return undefined;
    if (receipt === undefined) throw new WorkspaceError("Missing required sparse publication receipt.");
    if (!record.copy.liveBacking || (plan.kind !== "live-apply" && plan.kind !== "live-review") || !receipt ||
        receipt.schemaVersion !== 1 || !Array.isArray(receipt.rows) || !receipt.rows.length ||
        receipt.rows.length !== plan.expected.length || receipt.rows.length !== plan.writes.length || receipt.rows.length !== parents?.length) {
      throw new WorkspaceError("Invalid sparse publication receipt.");
    }
    const seen = new Set<string>();
    for (const [index, row] of receipt.rows.entries()) {
      const expected = plan.expected[index]!;
      const key = row?.file && fileKey(row.file);
      if (!key || seen.has(key) || key !== fileKey(expected.file) || key !== fileKey(plan.writes[index]!.file) ||
          typeof row.fingerprint !== "string" || !/^[a-f0-9]{64}$/u.test(row.fingerprint) ||
          !inodeIdentity(row.parent) || !sameInode(parents[index], row.parent) ||
          (expected.version.kind === "file" ? !inodeIdentity(row.identity) : expected.version.kind !== "absent" || Object.hasOwn(row, "identity"))) {
        throw new WorkspaceError("Invalid sparse publication preimage row.");
      }
      this.root(record, row.file);
      seen.add(key);
    }
    return receipt.rows;
  }
  private matchesSparseOutgoingPreimage(record: CopyRecord, row: SparsePublishPreimage): boolean {
    const { entry, parent, preimage } = this.sparseTarget(record, row.file);
    return preimage === row.fingerprint && sameInode(parent, row.parent) && (row.identity ?
      entry.kind === "file" && entry.dev === row.identity.dev && entry.ino === row.identity.ino : entry.kind === "absent");
  }
  private assertSparseOutgoingPreimage(record: CopyRecord, row: SparsePublishPreimage): void {
    if (!this.matchesSparseOutgoingPreimage(record, row)) throw new WorkspaceConflictError(`Live destination identity changed: ${row.file.path}`);
  }

  private inspectSparseExchange(incoming: FileImage, directory: string, options: Parameters<typeof inspectMutationEvidence>[1],
    destination: () => ReturnType<typeof sourceTarget>, area: "live" | "staged"): ReturnType<typeof inspectMutationEvidence> {
    let pin;
    try { pin = pinDirectory(directory, undefined, true); }
    catch (error) { if (isCode(error, "ENOENT")) return "absent"; throw error; }
    const native = nativeSafety();
    try {
      const before = native.inspect(pin.fd, "manifest.json", false, 0);
      const evidence = inspectMutationEvidence(directory, options);
      native.close(pinDirectory(directory, pin, true).fd);
      if (evidence !== "exchanged") return evidence;
      // The validated native intent names the installed candidate. Never adopt a current occupant by content alone.
      const manifest = readPinnedFile(pin.fd, "manifest.json", 64 * 1024, true);
      if (before.kind !== "file" || readableFingerprint(before) !== readableFingerprint(manifest)) {
        throw new WorkspaceConflictError("Native mutation receipt changed during sparse exchange verification.");
      }
      const receipt = JSON.parse(manifest.bytes.toString("utf8")) as { version?: unknown; parent?: unknown; candidate?: unknown };
      const { entry: target, parent } = destination();
      const candidate = receipt?.candidate;
      if (receipt?.version !== 1 || !inodeIdentity(receipt.parent) || !sameInode(parent, receipt.parent) ||
          (incoming.version.kind === "absent" ? candidate !== undefined || target.kind !== "absent" :
        !inodeIdentity(candidate) || target.kind !== "file" || target.dev !== candidate.dev || target.ino !== candidate.ino ||
        ("mtime" in candidate && candidate.mtime !== target.mtime))) {
        throw new WorkspaceConflictError(`Installed ${area} destination identity changed or is unverifiable: ${incoming.file.path}`);
      }
      return evidence;
    } finally { native.close(pin.fd); }
  }
  private inspectSparsePublication(record: CopyRecord, incoming: FileImage, parent: RootIdentities["publish"] | undefined,
    directory: string, options: Parameters<typeof inspectMutationEvidence>[1], capture?: (fingerprint: string) => void): ReturnType<typeof inspectMutationEvidence> {
    return this.inspectSparseExchange(incoming, directory, options, () => {
      const target = this.sparseTarget(record, incoming.file);
      if (!parent || !sameInode(target.parent, parent)) throw new WorkspaceConflictError(`Installed live destination identity changed or is unverifiable: ${incoming.file.path}`);
      capture?.(target.preimage);
      return { entry: target.entry, parent };
    }, "live");
  }
  private checkUnchangedLiveRow(entry: JournalRecord, index: number, area: "publish" | "staged", before: FileImage, after: FileImage): boolean {
    if (!same(before, after)) return false;
    const directory = this.mutationDirectory(`${entry.transaction.id}-${area === "publish" ? "publish" : "stage"}-${index}`);
    if (mutationWasStarted(directory)) throw new WorkspaceConflictError(`Unexpected native mutation evidence for unchanged live row (${area}): ${after.file.path}`);
    return true;
  }
  private checkLiveNoopReceipts(record: CopyRecord, entry: JournalRecord, published: readonly FileImage[]): void {
    if (record.copy.reviewMode !== "live") return;
    // A later no-op row with native evidence must block replay of earlier changed rows, too.
    for (const [index, incoming] of published.entries()) {
      this.checkUnchangedLiveRow(entry, index, "publish", entry.transaction.plan.expected[index]!, incoming);
      this.checkUnchangedLiveRow(entry, index, "staged", entry.stageBefore[index]!, entry.stageAfter[index]!);
    }
  }
  private async sparseStageState(record: CopyRecord, entry: JournalRecord, index: number, requireApplied: boolean) {
    const before = entry.stageBefore[index]!;
    const after = entry.stageAfter[index]!;
    const unchanged = this.checkUnchangedLiveRow(entry, index, "staged", before, after);
    const directory = this.mutationDirectory(`${entry.transaction.id}-stage-${index}`);
    let evidence: ReturnType<typeof inspectMutationEvidence> = "absent";
    if (!unchanged && mutationWasStarted(directory)) {
      const binding = this.mutationBinding(record, after.file, "staged");
      const options = { ...binding, expected: await this.mutationPreimage(before),
        ...(after.version.kind === "file" ? { bytes: await this.bytes(after), mode: after.version.mode } : {}) };
      evidence = this.inspectSparseExchange(after, directory, options, () => sourceTarget(binding.root, binding.path, binding), "staged");
    }
    const current = await this.image(record, after.file, "staged");
    if (evidence !== "exchanged" && !unchanged && (requireApplied || same(current, after))) {
      throw new WorkspaceConflictError(`Sparse staged rebase has no verified exchange evidence: ${after.file.path}`);
    }
    if (!same(current, evidence === "exchanged" ? after : before)) {
      throw new WorkspaceConflictError(`Sparse staged content changed: ${after.file.path}`);
    }
    return { current, evidence };
  }
  private async verifyParkedSparsePublication(record: CopyRecord, entry: JournalRecord, index: number, incoming: FileImage): Promise<void> {
    const original = entry.transaction.plan.expected[index]!;
    const row = entry.transaction.plan.sparseOutgoing!.rows[index]!;
    const parentPathname = parentPath(incoming.file.path);
    const key = fileKey({ ...incoming.file, path: parentPathname });
    const intent = entry.cleanupDirectories?.find(candidate => fileKey(candidate.file) === key);
    const fail = () => new WorkspaceConflictError(`Parked sparse publication has no verified exchange evidence: ${incoming.file.path}`);
    if (!intent || !sameInode(intent.identity, row.parent) || !sameInode(entry.liveParents?.[index], row.parent)) throw fail();
    const expected = await this.mutationPreimage(original, row.identity);
    const root = resolve(this.root(record, incoming.file).publishDirectory, parentPathname);
    const leaf = basename(incoming.file.path);
    const native = nativeSafety();
    const depotPath = join(this.privateDirectory, "native-operations");
    const depot = pinDirectory(depotPath, undefined, true);
    try {
      const parked = native.pinAt(depot.fd, intent.donor, false);
      try {
        if (!sameInode(parked, row.parent)) throw fail();
        if (expected.kind === "absent") {
          // An unchanged absence needs its original binding, but did not perform a native deletion.
          if (row.fingerprint !== this.sparseAbsentRow(record, incoming.file, row.parent).fingerprint) throw fail();
        } else {
          if (!expected.identity || !expected.bytes) throw fail();
          const name = `${entry.transaction.id}-publish-${index}`;
          const operation = native.pinAt(depot.fd, name, false);
          try {
            assertPrivatePin(operation);
            // v1 binds the original parent path; the pinned donor supplies its inode after parking.
            const { dev, ino } = expected.identity;
            const signature = JSON.stringify({ root, path: leaf, expected: { kind: "file", mode: expected.mode,
              hash: createHash("sha256").update(expected.bytes).digest("hex"), identity: { dev, ino } }, incoming: null, mode: 0o600 });
            const receipt = readPinnedFile(operation.fd, "manifest.json", 64 * 1024, true);
            const manifest = JSON.parse(receipt.bytes.toString("utf8")) as
              { version?: unknown; signature?: unknown; operation?: unknown; root?: unknown; parent?: unknown; candidate?: unknown };
            if (manifest?.version !== 1 || manifest.signature !== signature || manifest.operation !== "delete" || manifest.candidate !== undefined ||
                !inodeIdentity(manifest.root) || !sameInode(parked, manifest.root) || !inodeIdentity(manifest.parent) || !sameInode(parked, manifest.parent)) throw fail();
            const slot = native.inspect(operation.fd, "slot", true, expected.bytes.length);
            const visible = native.inspect(depot.fd, name, false, 0);
            const currentReceipt = native.inspect(operation.fd, "manifest.json", false, 0);
            if (slot.kind !== "file" || slot.dev !== dev || slot.ino !== ino || slot.mode !== expected.mode || !slot.bytes?.equals(expected.bytes) ||
                visible.kind !== "directory" || visible.dev !== operation.dev || visible.ino !== operation.ino || currentReceipt.kind !== "file" ||
                readableFingerprint(currentReceipt) !== readableFingerprint(receipt) || native.inspect(operation.fd, "conflict.json", false, 0).kind !== "absent" ||
                native.inspect(operation.fd, "restoring.json", false, 0).kind !== "absent") throw fail();
          } finally { native.close(operation.fd); }
        }
        const visible = native.inspect(depot.fd, intent.donor, false, 0);
        if (visible.kind !== "directory" || visible.dev !== parked.dev || visible.ino !== parked.ino || native.list(parked.fd).length ||
            this.directoryState(record, intent.file).kind !== "absent") throw fail();
        native.close(pinDirectory(depotPath, depot, true).fd);
      } finally { native.close(parked.fd); }
    } catch (error) {
      if (isCode(error, "ENOENT")) throw fail();
      throw error;
    } finally { native.close(depot.fd); }
  }
  private async verifySparsePublication(record: CopyRecord, entry: JournalRecord, index: number, incoming: FileImage): Promise<string | null | undefined> {
    const plan = entry.transaction.plan;
    const original = plan.expected[index]!;
    const row = plan.sparseOutgoing!.rows[index]!;
    const unchanged = this.checkUnchangedLiveRow(entry, index, "publish", original, incoming);
    this.verifySparseDirectoryIntents(record, entry);
    if (incoming.version.kind === "absent" && entry.transaction.appliedPaths.some(file => fileKey(file) === fileKey(incoming.file)) &&
        this.hasParkedParent(entry, record, incoming.file)) {
      await this.verifyParkedSparsePublication(record, entry, index, incoming);
      return null;
    }
    if (unchanged) {
      this.assertSparseOutgoingPreimage(record, row);
      return incoming.version.kind === "absent" ? null : row.fingerprint;
    }
    const parent = entry.liveParents?.[index];
    const binding = this.mutationBinding(record, incoming.file, "publish", parent);
    const directory = this.mutationDirectory(`${entry.transaction.id}-publish-${index}`);
    let fingerprint: string | undefined;
    const evidence = this.inspectSparsePublication(record, incoming, parent, directory, { ...binding, expected: await this.mutationPreimage(original, row.identity),
      ...(incoming.version.kind === "file" ? { bytes: await this.bytes(incoming), mode: incoming.version.mode } : {}) }, value => { fingerprint = value; });
    if (evidence !== "exchanged") throw new WorkspaceConflictError("Sparse publication has no verified exchange evidence.");
    return incoming.version.kind === "absent" ? null : fingerprint;
  }
  private missingDirectoriesUninstalled(entry: JournalRecord): boolean {
    if (!entry.missingParent || !entry.directories?.length || entry.installedDirectories?.length) return false;
    const native = nativeSafety();
    const depot = pinDirectory(join(this.privateDirectory, "native-operations"), undefined, true);
    try {
      // A donor may already have moved even when no installation progress was recorded.
      return entry.directories.every(intent => {
        const donor = native.inspect(depot.fd, intent.donor, false, 0);
        return donor.kind === "directory" && donor.dev === intent.identity.dev && donor.ino === intent.identity.ino;
      });
    } finally { native.close(depot.fd); }
  }
  private async abandonChangedUntouchedIntent(entry: JournalRecord, record: CopyRecord, rollback: StaleLiveIntentRollback): Promise<boolean> {
    const { signal, ownerRecovery } = rollback;
    signal?.throwIfAborted();
    try {
      if (!ownerRecovery && (entry.transaction.appliedPaths.length || entry.rebasedPaths.length)) return false;
      this.publicationReceipt(entry);
      await this.validateSparseJournal(record, entry);
      await this.verifyCheckout(record);
      if (entry.missingParent) {
        if (!this.missingDirectoriesUninstalled(entry)) return false;
        try { this.assertMissingParent(record, entry.transaction.plan.expected[0]!.file, entry.missingParent); }
        catch { return await this.abandonUntouchedLiveIntent(entry, record, "Missing live parent changed before any verified installation.", rollback); }
        return false;
      }
      const rows = this.sparseOutgoingRows(record, entry.transaction.plan, entry.liveParents);
      for (const [index, expected] of entry.transaction.plan.expected.entries()) {
        signal?.throwIfAborted();
        if (record.copy.liveBacking) await this.permission(record, expected.file, "read", "publish", ownerRecovery?.policy);
        const row = rows?.[index];
        if (!same(await this.image(record, expected.file, "publish"), expected) ||
            (row && !this.matchesSparseOutgoingPreimage(record, row))) {
          const reason = this.recoveryTransaction(entry).recoveryMetadataOnly ? "Project destination changed before the review metadata was committed." :
            "Project destination changed before any verified replacement.";
          return await this.abandonUntouchedLiveIntent(entry, record, reason, rollback);
        }
      }
    } catch { /* Unreadable, ambiguous, or different checkout: keep recovery evidence. */ }
    signal?.throwIfAborted();
    return false;
  }
  private async abandonUntouchedLiveIntent(entry: JournalRecord, record: CopyRecord, reason: string, { signal, ownerRecovery }: StaleLiveIntentRollback = {}): Promise<boolean> {
    signal?.throwIfAborted();
    const recoveryPolicy = ownerRecovery?.policy;
    const { transaction, rebasedPaths, recoveries } = entry;
    const { plan, id } = transaction;
    if (record.copy.reviewMode !== "live" || !["pending", "recovery-required"].includes(transaction.status) || recoveries?.length) return false;
    const receipt = this.publicationReceipt(entry);
    await this.validateSparseJournal(record, entry);
    if (record.copy.liveBacking && entry.sparseIntent === undefined) return false;
    const progressed = transaction.appliedPaths.length || rebasedPaths.length;
    const review = plan.liveReview?.intent;
    // Progress on a pure Keep (or its Undo) records checks, not exchanges.
    const metadataOnly = ownerRecovery && record.copy.liveBacking && (review?.kind === "undo" || (review?.kind === "decision" && !review.reject.length)) &&
      !entry.directories?.length && !entry.cleanupDirectories?.length && entry.appliedOrder === undefined &&
      record.copy.baselineRevision === entry.baselineRevision && plan.writes.every((write, i) =>
        same(plan.expected[i]!, write) && same(entry.stageBefore[i]!, entry.stageAfter[i]!));
    if (progressed && !metadataOnly) return false;
    if (entry.directories?.length && !this.missingDirectoriesUninstalled(entry)) return false;
    const rows = this.sparseOutgoingRows(record, plan, entry.liveParents);
    const images = this.publishImages(record, plan);
    for (const [index, outgoing] of plan.expected.entries()) {
      signal?.throwIfAborted();
      if (record.copy.liveBacking) await this.permission(record, outgoing.file, "read", "staged", recoveryPolicy);
      const staged = this.mutationDirectory(`${id}-stage-${index}`);
      if (mutationWasStarted(staged) || !same(await this.image(record, outgoing.file, "staged"), entry.stageBefore[index]!)) return false;
      const directory = this.mutationDirectory(`${id}-publish-${index}`);
      const incoming = images[index]!;
      if (!mutationWasStarted(directory)) {
        // A changed destination alone cannot distinguish a stale preimage from an
        // exchange whose native directory was lost. Donors prove the missing-parent case.
        const row = rows?.[index];
        if (row && !entry.missingParent && !same(outgoing, incoming) && !this.matchesSparseOutgoingPreimage(record, row)) return false;
        continue;
      }
      if (entry.missingParent || metadataOnly || same(outgoing, incoming)) return false;
      const binding = this.mutationBinding(await this.sparsePublicationRecord(record, entry), outgoing.file, "publish", entry.liveParents?.[index]);
      const evidence = inspectMutationEvidence(directory, {
        ...binding, expected: await this.mutationPreimage(outgoing, rows?.[index]?.identity),
        ...(incoming.version.kind === "file" ? { bytes: await this.bytes(incoming), mode: incoming.version.mode } : {}),
      });
      if (evidence !== "prepared") return false;
    }
    const admitExchange: MutationAdmission | undefined = this.legacyDarwinPolicyReceipt(receipt) ? async exchange => {
      // All callers converge here, after the stale checks and native metadata preparation.
      // Keep waits and filesystem preflight out of the policy broker's synchronous fence.
      await this.publicationAuthority(entry, record, "Legacy Darwin rollback policy changed.", recoveryPolicy);
      if (this.options.withCurrentPolicyRevisions) await this.options.withCurrentPolicyRevisions(publicationPolicyRevisions(receipt), exchange);
      else exchange(); // Resolver-only backends recheck at the last available boundary.
    } : undefined;
    return this.update(database => {
      const current = database.journals[id];
      if (!current || hash(current) !== hash(entry) || (metadataOnly && database.copies[plan.copyId]?.copy.baselineRevision !== entry.baselineRevision)) return false;
      current.reason = reason;
      current.transaction = { ...current.transaction, status: "rolled-back" };
      return true;
    }, signal, admitExchange);
  }
  private async markRecovery(id: string, reason: string): Promise<void> {
    await this.update((database) => {
      const entry = database.journals[id];
      if (!entry || entry.transaction.status === "applied" || entry.transaction.status === "rolled-back") throw new WorkspaceError("Cannot mark a completed transaction for recovery.");
      entry.reason = reason; entry.transaction = { ...entry.transaction, status: "recovery-required" };
    });
  }
  private async recordProgress(id: string, paths: readonly FileIdentity[]): Promise<void> {
    const entry = await this.journalRecord(id);
    const record = await this.sparsePublicationRecord(await this.record(entry.transaction.plan.agentId), entry);
    const plan = entry.transaction.plan;
    const published = this.publishImages(record, plan);
    for (const file of paths) {
      const index = published.findIndex(image => fileKey(image.file) === fileKey(file));
      const written = published[index];
      const area = plan.kind === "reject" && record.copy.reviewMode !== "live" ? "staged" : "publish";
      if (!written || !same(await this.image(record, file, area), written)) throw new WorkspaceConflictError("Cannot journal an unverified replacement.");
      if (record.copy.liveBacking) await this.verifySparsePublication(record, entry, index, written);
    }
    await this.update((database) => {
      const current = database.journals[id]!;
      if (!["pending", "recovery-required"].includes(current.transaction.status)) throw new WorkspaceError("Transaction is not pending.");
      const all = new Map([...current.transaction.appliedPaths, ...paths].map((file) => [fileKey(file), file]));
      current.transaction = { ...current.transaction, appliedPaths: [...all.values()] };
    });
  }
  private async apply(transaction: PublishTransaction, cancellation?: Cancellation, proof?: AuthorizedOperation, recoveryPolicy?: PolicySnapshot): Promise<void> {
    return this.publishLock(async () => {
      const entry = await this.journalRecord(transaction.id);
      if (hash(entry.transaction.plan) !== hash(transaction.plan)) throw new WorkspaceError("Journal transaction was altered.");
      if (entry.transaction.status === "applied") return;
      if (entry.transaction.status === "rolled-back") throw new WorkspaceError("Transaction was rolled back.");
      const fresh = this.freshLiveIntents.delete(transaction.id);
      const plan = entry.transaction.plan;
      const owner = await this.record(plan.agentId, plan.copyId);
      try {
        const record = await this.sparsePublicationRecord(owner, entry);
        const area = plan.kind === "reject" && record.copy.reviewMode !== "live" ? "staged" : "publish";
        const operation = area === "staged" || plan.kind === "live-apply" ? "write" : "publish";
        const images = this.publishImages(record, plan);
        const outgoingRows = this.sparseOutgoingRows(record, plan, entry.liveParents);
        const authority = await this.publicationAuthority(entry, record, "Publish policy revision changed.", recoveryPolicy);
        const needsDraftCheck = area === "publish" ? entry.transaction.appliedPaths.length !== plan.writes.length :
          entry.transaction.status === "pending" && !entry.transaction.appliedPaths.length && !mutationWasStarted(this.mutationDirectory(`${transaction.id}-stage-0`));
        if (needsDraftCheck) {
          const policy = authority.policies.get(record.copy.id)!;
          const revision = record.copy.liveBacking ? this.revision(record, this.liveFiles(record, this.visibleBaseline(record, policy), policy)) :
            (await this.proposal(plan.agentId, recoveryPolicy)).revision;
          if (revision !== plan.proposalRevision) throw new WorkspaceConflictError("Staged draft changed during publish.");
        }
        this.verifyCommandAncestors(record, entry.commandAncestors);
        this.verifySparseParking(record, entry);
        this.checkLiveNoopReceipts(record, entry, images);
        await this.installDirectories(entry, owner, cancellation?.signal, proof, recoveryPolicy);
        this.verifySparseDirectoryIntents(record, entry);
        for (let index = 0; index < plan.writes.length; index++) {
          cancellation?.signal?.throwIfAborted();
          const write = images[index]!;
          const policy = (await this.publicationAuthority(entry, record, "Publish policy revision changed.", recoveryPolicy)).policies.get(record.copy.id)!;
          await this.permission(record, write.file, operation, area, policy);
          this.verifyCommandAncestors(record, entry.commandAncestors);
          const unchanged = record.copy.reviewMode === "live" && this.checkUnchangedLiveRow(entry, index, area, plan.expected[index]!, write);
          if (area === "publish" && write.version.kind === "absent" && entry.transaction.appliedPaths.some(file => fileKey(file) === fileKey(write.file)) &&
              this.hasParkedParent(entry, record, write.file)) {
            if (record.copy.liveBacking) await this.verifySparsePublication(record, entry, index, write);
            continue;
          }
          this.mutationBinding(record, write.file, area, entry.liveParents?.[index]);
          const current = await this.image(record, write.file, area);
          const operationId = `${transaction.id}-${area === "staged" ? "stage" : "publish"}-${index}`;
          const started = !unchanged && mutationWasStarted(this.mutationDirectory(operationId));
          const progressed = entry.transaction.appliedPaths.some((file) => fileKey(file) === fileKey(write.file));
          const outgoing = outgoingRows?.[index];
          if (outgoing && !started && (!progressed || same(plan.expected[index]!, write))) this.assertSparseOutgoingPreimage(record, outgoing);
          if ((area === "staged" || record.copy.reviewMode === "live") && !started && !progressed && !same(current, plan.expected[index]!)) {
            throw new WorkspaceConflictError("Destination changed after the review intent was recorded.");
          }
          if (unchanged) {
            if (!same(current, write)) throw new WorkspaceConflictError("Destination changed after the review intent was recorded.");
          } else if (started || !same(current, write)) {
            if (!same(current, write) && progressed) throw new WorkspaceConflictError("Previously published file changed after its recorded replacement.");
            if (!started && !same(current, plan.expected[index]!)) throw new WorkspaceConflictError("Publish destination changed; explicit recovery required.");
            await this.options.fault?.({ point: "before-publish-write", journalId: transaction.id, file: write.file, index });
            if (record.copy.liveBacking) await this.revalidateSparseIntent(owner, entry);
            await this.replace(record, write, area, plan.expected[index]!, async () => {
              cancellation?.signal?.throwIfAborted();
              const latest = (await this.publicationAuthority(entry, record, "Policy changed immediately before replacement.", recoveryPolicy)).policies.get(record.copy.id)!;
              await this.permission(record, write.file, operation, area, latest);
              if (proof && !entry.missingParent) await this.options.revalidateAuthorization!(proof);
              if (entry.sparseWrite) {
                await this.permission(record, write.file, "read", "staged", latest);
                if (!same(await this.image(record, write.file, "staged"), entry.stageBefore[index]!)) {
                  throw new WorkspaceConflictError(`Private live preimage changed: ${write.file.path}`);
                }

              }
              if (record.copy.liveBacking) await this.revalidateSparseIntent(owner, entry);
              if (outgoing) this.assertSparseOutgoingPreimage(record, outgoing);
              this.verifySparseDirectoryIntents(record, entry);
              this.verifyCommandAncestors(record, entry.commandAncestors);
              cancellation?.signal?.throwIfAborted();
            }, { operationId, journalId: transaction.id, index, parent: entry.liveParents?.[index], ancestors: entry.commandAncestors,
              ...(record.copy.liveBacking && (entry.directories?.length || entry.sparseWrite?.rebindParent) ? { verifyDirectories: () => this.verifySparseDirectoryIntents(record, entry) } : {}),
              ...(outgoing?.identity ? { outgoingIdentity: outgoing.identity } : {}) }, cancellation?.signal);
            await this.options.fault?.({ point: "after-publish-write", journalId: transaction.id, file: write.file, index });
          }
          await this.recordProgress(transaction.id, [write.file]);
          await this.options.fault?.({ point: "after-progress", journalId: transaction.id, file: write.file, index });
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        const abandoned = fresh && await this.journalRecord(transaction.id)
          .then(current => this.abandonUntouchedLiveIntent(current, owner, reason, { signal: cancellation?.signal })).catch(() => false);
        if (!abandoned) await this.markRecovery(transaction.id, reason);
        throw error;
      }
    }, cancellation?.signal);
  }
  private async replace(record: CopyRecord, image: FileImage, area: "staged" | "publish", expected: FileImage, check?: () => Promise<void>, context?: { operationId: string; journalId: string; index: number; parent?: RootIdentities["publish"] | undefined; ancestors?: JournalRecord["commandAncestors"]; verifyDirectories?: () => unknown; outgoingIdentity?: ExpectedContent["identity"] }, signal?: AbortSignal): Promise<void> {
    const binding = this.mutationBinding(record, image.file, area, context?.parent);
    const bytes = await this.bytes(image);
    const preimage = await this.mutationPreimage(expected, context?.outgoingIdentity);
    try {
      await mutateFile({ ...binding,
        privateDirectory: join(this.privateDirectory, "native-operations"),
        ...(context ? { operationId: context.operationId } : {}),
        ...(signal ? { signal } : {}),
        expected: preimage,
        ...(image.version.kind === "absent" ? {} : { bytes, mode: image.version.mode }),
        beforeReplace: async () => {
          await check?.();
          this.mutationBinding(record, image.file, area, context?.parent);
          if (!same(await this.image(record, image.file, area), expected)) throw new WorkspaceConflictError(`Destination changed before replacement: ${image.file.path}`);
        },
        ...(context ? {
                  afterPreflight: async () => {
                    await this.options.fault?.({ point: area === "publish" ? "after-publish-preflight" : "after-stage-preflight", journalId: context.journalId, file: image.file, index: context.index });
                    await check?.();
                    this.mutationBinding(record, image.file, area, context?.parent);
                    if (record.copy.reviewMode === "live" && !same(await this.image(record, image.file, area), expected)) {
                      throw new WorkspaceConflictError(`Destination changed before replacement: ${image.file.path}`);
                    }
                    await this.verifyCheckout(record);
                  },
                  afterMutation: () => this.options.fault?.({ point: area === "publish" ? "after-publish-exchange" : "after-stage-exchange", journalId: context.journalId, file: image.file, index: context.index }) ?? Promise.resolve(),
                  ...(record.copy.reviewMode === "live" && area === "publish" ? { verifyAfterMutation: async () => {
                                      await this.verifyCheckout(record);
                                      if (record.copy.liveBacking) this.mutationBinding(record, image.file, "publish", context.parent);
                                      context.verifyDirectories?.();
                                      this.verifyCommandAncestors(record, context.ancestors);
                                    } } : {}),
                } : {}),
      });
    } catch (error) {
      if (context && error instanceof AtomicMutationConflictError) {
        const retained: { name: string; kind: string; image?: FileImage }[] = [];
        for (const item of error.retained) {
          if (item.entry.kind === "file" && item.entry.bytes !== undefined && item.entry.mode !== undefined) retained.push({ name: item.name, kind: item.entry.kind, image: await this.made(image.file, item.entry.bytes, item.entry.mode) });
          else retained.push({ name: item.name, kind: item.entry.kind });
        }
        await this.update((database) => {
          const entry = database.journals[context.journalId]!;
          entry.recoveries ??= [];
          entry.recoveries.push({ file: image.file, area, operationDirectory: error.operationDirectory, retained });
        });
      }
      throw error;
    }
  }
  private async commit(agentId: AgentId, id: string, flags: { rebaseStagedDraft: boolean; signal?: AbortSignal }, recoveryPolicy?: PolicySnapshot): Promise<void> {
    return this.publishLock(async () => {
      const entry = await this.journalRecord(id);
      const plan = entry.transaction.plan;
      if (plan.agentId !== agentId) throw new WorkspacePermissionError("Journal ownership mismatch.");
      if (entry.transaction.status === "applied") return;
      if (!["pending", "recovery-required"].includes(entry.transaction.status)) throw new WorkspaceError("Transaction is not pending.");
      if (plan.kind === "undo" && !flags.rebaseStagedDraft) throw new WorkspaceError("Undo requires staged draft rebasing.");
      const owner = await this.record(agentId, plan.copyId);
      try {
        const record = await this.sparsePublicationRecord(owner, entry);
        if (entry.transaction.appliedPaths.length !== plan.writes.length) throw new WorkspaceError("Not every publish path was applied.");
        if (record.copy.baselineRevision !== entry.baselineRevision) throw new WorkspaceConflictError("Review baseline changed during transaction.");
        this.verifySparseParking(record, entry);
        const stagedReject = plan.kind === "reject" && record.copy.reviewMode !== "live";
        const published = this.publishImages(record, plan);
        this.checkLiveNoopReceipts(record, entry, published);
        for (let index = 0; !stagedReject && index < entry.stageAfter.length; index++) {
          flags.signal?.throwIfAborted();
          const after = entry.stageAfter[index]!;
          const policy = (await this.publicationAuthority(entry, record, "Policy changed before staged baseline commit.", recoveryPolicy)).policies.get(record.copy.id)!;
          await this.permission(record, after.file, "write", "staged", policy);
          if (record.copy.liveBacking) {
            await this.permission(record, after.file, "read", "staged", policy);
            await this.verifySparsePublication(record, entry, index, published[index]!);
          }
          const before = entry.stageBefore[index]!;
          const operationId = `${id}-stage-${index}`;
          const stage = record.copy.liveBacking ? await this.sparseStageState(record, entry, index,
            entry.rebasedPaths.some(file => fileKey(file) === fileKey(after.file))) : undefined;
          const current = stage?.current ?? await this.image(record, after.file, "staged");
          const atAfter = same(current, after);
          const unchanged = record.copy.reviewMode === "live" &&
            (stage ? same(before, after) : this.checkUnchangedLiveRow(entry, index, "staged", before, after));
          const started = stage ? stage.evidence !== "absent" : !unchanged && mutationWasStarted(this.mutationDirectory(operationId));
          if (unchanged) {
            if (!atAfter) throw new WorkspaceConflictError("Staged draft changed before baseline commit.");
          } else if (started || !atAfter) {
            if (!started && !same(current, before)) throw new WorkspaceConflictError("Staged draft changed before baseline commit.");
            await this.options.fault?.({ point: "before-stage-rebase", journalId: id, file: after.file, index });
            if (record.copy.liveBacking) await this.revalidateSparseIntent(owner, entry);
            await this.replace(record, after, "staged", before, async () => {
              flags.signal?.throwIfAborted();
              const latest = (await this.publicationAuthority(entry, record, "Policy changed before staged replacement.", recoveryPolicy)).policies.get(record.copy.id)!;
              await this.permission(record, after.file, "write", "staged", latest);
              if (record.copy.liveBacking) {
                await this.permission(record, after.file, "read", "staged", latest);
                await this.revalidateSparseIntent(owner, entry);
                this.mutationBinding(record, after.file, "publish", entry.liveParents?.[index]);
              }
              flags.signal?.throwIfAborted();
            }, { operationId, journalId: id, index }, flags.signal);
            await this.options.fault?.({ point: "after-stage-rebase", journalId: id, file: after.file, index });
            if (record.copy.liveBacking) await this.sparseStageState(record, entry, index, true);
          }
          await this.update((database) => { database.journals[id]!.rebasedPaths = [...new Map([...database.journals[id]!.rebasedPaths, after.file].map((file) => [fileKey(file), file])).values()]; });
        }
        for (let index = 0; index < published.length; index++) {
          if (record.copy.liveBacking) await this.permission(record, published[index]!.file, "read", "staged", recoveryPolicy);
          if (!stagedReject && !(published[index]!.version.kind === "absent" && this.hasParkedParent(entry, record, published[index]!.file))) {
            this.mutationBinding(record, published[index]!.file, "publish", entry.liveParents?.[index]);
          }
          if ((!stagedReject && !same(await this.image(record, published[index]!.file, "publish"), published[index]!)) ||
              !same(await this.image(record, entry.stageAfter[index]!.file, "staged"), entry.stageAfter[index]!)) throw new WorkspaceConflictError("Publication/staged content changed before baseline metadata commit.");
        }
        const parked = await this.parkOwnedDirectories(entry, record, flags.signal, recoveryPolicy);
        await this.update(async (database) => {
          await this.publicationAuthority(entry, record, "Policy changed before baseline metadata commit.", recoveryPolicy);
          this.verifyCommandAncestors(record, entry.commandAncestors);
          for (const intent of parked) {
            if (!this.verifyParked(record, intent)) throw new WorkspaceConflictError(`Parked directory evidence is missing: ${intent.file.path}`);
          }
          const copy = database.copies[plan.copyId]!;
          if (copy.copy.baselineRevision !== entry.baselineRevision) throw new WorkspaceConflictError("Baseline commit raced another transaction.");
          const persisted = database.journals[id]!;
          const publicationCopy = await this.sparsePublicationRecord(copy, persisted, database);
          if (copy.copy.liveBacking && this.sparseIntentFingerprint(persisted) !== this.sparseIntentFingerprint(entry)) throw new WorkspaceConflictError("Sparse journal intent changed before commit.");
          this.verifySparseParking(publicationCopy, persisted);
          if (!copy.copy.liveBacking) this.checkLiveNoopReceipts(publicationCopy, persisted, published);
          const images = new Map(copy.baseline.map((image) => [fileKey(image.file), image]));
          for (const [index, write] of plan.writes.entries()) {
            const key = fileKey(write.file);
            const parent = entry.liveParents?.[index];
            if (copy.copy.liveBacking) {
              await this.sparseStageState(publicationCopy, persisted, index, true);
              const fingerprint = await this.verifySparsePublication(publicationCopy, persisted, index, published[index]!);
              const addedUnderOwnedDirectory = plan.kind === "live-apply" && plan.expected[index]!.version.kind === "absent" &&
                write.version.kind === "file" && this.hasOwnedDirectoryAncestor(copy, write.file);
              if (entry.missingParent || addedUnderOwnedDirectory || copy.sparseCreatedFiles?.[key] !== undefined) {
                if (fingerprint === undefined) throw new WorkspaceConflictError(`Owned live addition has no identity receipt: ${write.file.path}`);
                copy.sparseCreatedFiles ??= {};
                copy.sparseCreatedFiles[key] = fingerprint;
              }
            }
            if (plan.kind === "child-merge" && copy.parentCopyId && !same(write, plan.expected[index]!)) {
              const parent = database.copies[copy.parentCopyId]!;
              parent.contributors ??= {};
              parent.contributors[key] = [...new Set([...(parent.contributors[key] ?? []), agentId, ...(copy.contributors?.[key] ?? [])])].sort();
            }
            if (copy.contributors && (plan.kind === "reject" || same(write, entry.stageAfter[index]!))) delete copy.contributors[key];
            if (plan.liveReview) {
              const { baselineBefore, baselineAfter, ownedBefore, ownedAfter } = plan.liveReview.images;
              const baseline = baselineAfter[index]!;
              const after = ownedAfter[index]!;
              const previous = images.get(key) ?? absent(write.file);
              if (!same(previous, baselineBefore[index]!) || !same(copy.liveImages?.[key] ?? previous, ownedBefore[index]!)) {
                throw new WorkspaceConflictError("Owned review metadata changed before commit.");
              }
              copy.liveImages ??= {};
              if (same(baseline, after)) delete copy.liveImages[key]; else copy.liveImages[key] = after;
              if (baseline.version.kind === "absent" && !copy.copy.liveBacking) images.delete(key); else images.set(key, baseline);
              continue;
            }
            if (copy.copy.reviewMode === "live") {
              const after = entry.stageAfter[index]!;
              if (copy.copy.liveBacking) {
                if (!parent || !entry.sparseWrite || plan.kind !== "live-apply" || entry.sparseWrite.firstTouch === images.has(key)) {
                  throw new WorkspaceConflictError("Sparse live write does not match its first-touch receipt.");
                }
                if (entry.sparseWrite.refreshBaseline || entry.sparseWrite.firstTouch) images.set(key, plan.expected[index]!);
                if (entry.sparseWrite.firstTouch || entry.sparseWrite.rebindParent) {
                  copy.sparseParents ??= {};
                  copy.sparseParents[key] = parent;
                }
              }
              const baseline = plan.kind === "live-apply" || plan.kind === "reject" ? (images.get(key) ?? absent(write.file)) : write;
              copy.liveImages ??= {};
              if (same(baseline, after)) delete copy.liveImages[key]; else copy.liveImages[key] = after;
            }
            if (plan.kind === "reject" || plan.kind === "live-apply") continue;
            if (write.version.kind === "absent") images.delete(key); else images.set(key, write);
          }
          for (const intent of parked) delete copy.ownedDirectories?.[fileKey(intent.file)];
          for (const intent of entry.directories ?? []) {
            if (!entry.installedDirectories?.includes(fileKey(intent.file))) throw new WorkspaceConflictError("Live directory installation has no durable progress receipt.");
            const current = this.directoryState(record, intent.file);
            if (current.dev !== intent.identity.dev || current.ino !== intent.identity.ino) throw new WorkspaceConflictError(`Live directory identity changed before commit: ${intent.file.path}`);
            copy.ownedDirectories ??= {};
            copy.ownedDirectories[fileKey(intent.file)] = intent;
          }
          copy.baseline = ordered([...images.values()]);
          copy.copy = { ...copy.copy, baselineRevision: hash(copy.baseline) };
          if (copy.copy.liveBacking && plan.liveReview?.intent.kind === "decision" && plan.liveReview.intent.reject.length) {
            const stored = database.journals[id]!;
            stored.parkingFingerprint = this.parkingFingerprint(stored);
          }
          database.journals[id]!.appliedOrder = 1 + Object.values(database.journals).reduce((max, entry) => Math.max(max, entry.appliedOrder ?? 0), 0);
          database.journals[id]!.transaction = { ...database.journals[id]!.transaction, status: "applied" };
        }, flags.signal);
      } catch (error) {
        const persisted = await this.journalRecord(id);
        if (persisted.transaction.status !== "applied") await this.markRecovery(id, error instanceof Error ? error.message : String(error));
        throw error;
      }
      await this.notify(agentId);
      if (owner.parentCopyId && plan.kind !== "reject") {
        try {
          const parent = (await this.database()).copies[owner.parentCopyId];
          if (parent) await this.notify(parent.copy.agentId);
        } catch (error) { try { this.options.onObserverError?.(error); } catch { /* Metadata is already committed. */ } }
      }
    }, flags.signal);
  }
  async publish(plan: PublishPlan): Promise<PublishTransaction> {
    return this.publishLock(async () => {
      const transaction = await this.recordPending(plan);
      await this.apply(transaction);
      await this.commit(plan.agentId, transaction.id, { rebaseStagedDraft: plan.kind === "undo" });
      return this.appliedEntry(plan.agentId, transaction.id);
    });
  }
  async recover(agentId: AgentId, id: string, cancellation?: Cancellation, confirmed?: PublishTransaction): Promise<PublishTransaction> {
    return this.publishLock(async () => {
      cancellation?.signal?.throwIfAborted();
      const entry = await this.journalRecord(id);
      if (entry.transaction.plan.agentId !== agentId) throw new WorkspacePermissionError("Journal ownership mismatch.");
      if (confirmed && (agentId !== this.options.receiptRecoveryOwner || hash(confirmed) !== hash(this.recoveryTransaction(entry)))) throw new WorkspacePermissionError("Confirmed recovery journal or owner changed.");
      if (entry.transaction.status === "applied" || entry.transaction.status === "rolled-back") return this.recoveryTransaction(entry);
      if (!["pending", "recovery-required"].includes(entry.transaction.status)) throw new WorkspaceError("Only pending transactions can be explicitly recovered.");
      const owner = await this.record(agentId, entry.transaction.plan.copyId);
      try {
        const receipt = this.publicationReceipt(entry);
        let recoveryPolicy: PolicySnapshot | undefined;
        if (confirmed) {
          if (owner.parentCopyId || receipt.scopes.length !== 1) throw new WorkspacePermissionError("Receipt recovery requires a single root owner.");
          if (this.legacyDarwinPolicyReceipt(receipt)) throw this.legacyDarwinReceiptOnlyError();
          // Never install this policy or give it to a service/runner. Its only consumers
          // are the checks and exact writes of this already recorded transaction.
          recoveryPolicy = { ...receipt.scopes[0]!.permissions, profileId: "journal-recovery", revision: randomUUID() };
          const current = await this.capturePublicationAuthority(owner, entry.transaction.plan.writes.map(image => image.file), recoveryPolicy);
          this.assertPublicationPolicyMatch(receipt, current.receipt, "The journal’s original permissions, ceiling or roots no longer match.", recoveryPolicy);
          cancellation?.signal?.throwIfAborted();
        }
        this.freshLiveIntents.delete(id);
        if (owner.copy.reviewMode === "live" && await this.abandonChangedUntouchedIntent(entry, owner, { ownerRecovery: { policy: recoveryPolicy }, signal: cancellation?.signal })) {
          return this.recoveryTransaction(await this.journalRecord(id));
        }
        cancellation?.signal?.throwIfAborted();
        const authorized = await this.authorizeEquivalentRecovery(entry, cancellation?.signal, recoveryPolicy);
        await this.apply(authorized.transaction, cancellation, undefined, recoveryPolicy);
        await this.commit(agentId, id, { rebaseStagedDraft: entry.transaction.plan.kind === "undo", ...cancellation }, recoveryPolicy);
        return this.appliedEntry(agentId, id);
      } catch (error) {
        const persisted = await this.journalRecord(id);
        const complete = persisted.transaction.status === "applied" || persisted.transaction.status === "rolled-back";
        if (complete && cancellation?.signal?.aborted) return this.recoveryTransaction(persisted);
        if (!complete) await this.markRecovery(id, error instanceof Error ? error.message : String(error));
        throw error;
      }
    }, cancellation?.signal);
  }
  private sparseCommandScope(record: CopyRecord, policy: PolicySnapshot): Pick<CommandRequest, "cwd" | "mounts" | "env"> {
    const root = record.copy.roots[0];
    if (!record.copy.liveBacking || !root || record.copy.roots.length !== 1) throw new WorkspacePermissionError("Sparse commands require one approved live root.");
    const cwd = { workspaceId: root.workspaceId, rootId: root.id, path: "" };
    const prefix = this.logicalPrefix(root);
    if (policy.command === "deny" || record.policy.command === "deny" || this.outcome(record, cwd, true, policy) !== "allow" ||
        prefix === undefined || (prefix !== "" && denyCoversWholeMount(prefix, this.options.sandboxSettings))) {
      throw new WorkspacePermissionError("Sparse live command root is protected or denied.");
    }
    // The staged path is an authorization anchor, never an execution mount.
    return { cwd: root.stagedDirectory, mounts: [], env: {} };
  }
  private sparseCommandTarget(record: CopyRecord, request: OperationRequest, policy: PolicySnapshot): ResolvedTarget {
    const { target, parameters } = request;
    const root = record.copy.roots[0]!;
    if (request.toolId === "subagents" && request.operation === "delegate") {
      if (!root || record.copy.roots.length !== 1 || target.kind !== "command" || target.copyId !== record.copy.id ||
          target.cwd.workspaceId !== root.workspaceId || target.cwd.rootId !== root.id || target.cwd.path !== "") {
        throw new WorkspacePermissionError("Sparse delegation target is outside the bound root.");
      }
      this.root(record, target.cwd, true);
      if (this.outcome(record, target.cwd, true, policy) !== "allow") {
        throw new WorkspacePermissionError("Sparse delegation root is not readable under the persisted and current policy.");
      }
      const prefix = this.logicalPrefix(root);
      if (prefix === undefined || (prefix !== "" && denyCoversWholeMount(prefix, this.options.sandboxSettings)) ||
          protectedRelative(target.cwd.path, this.options.sandboxSettings)) {
        throw new WorkspacePermissionError("Sparse delegation root is protected or unavailable.");
      }
      const source = sourceEntry(root.publishDirectory, "", { rootIdentity: this.rootIdentity(record, root, "publish") });
      return { reference: target, canonicalPaths: [root.stagedDirectory], fingerprint: hash({
        kind: "sparse-subagent-delegation", request, copy: record.copy, identities: record.identities,
        checkout: record.checkoutMarkers, source: { dev: source.dev, ino: source.ino, mode: source.mode, mtime: source.mtime, ctime: source.ctime },
        ceiling: record.policy, policy,
      }) };
    }
    const scope = this.sparseCommandScope(record, policy);
    if (target.kind !== "command" || request.operation !== "command" || parameters.network !== "off" || target.copyId !== record.copy.id ||
        target.cwd.workspaceId !== root.workspaceId || target.cwd.rootId !== root.id || target.cwd.path !== "" || hash(parameters.scope ?? null) !== hash(scope)) {
      throw new WorkspacePermissionError("Sparse commands require the exact brokered root scope and networking off.");
    }
    const { dev, ino, mode, mtime, ctime } = sourceEntry(root.publishDirectory, "", { rootIdentity: this.rootIdentity(record, root, "publish") });
    return { reference: target, canonicalPaths: [scope.cwd], fingerprint: hash({ target, scope, copy: record.copy,
      identities: record.identities, checkout: record.checkoutMarkers, source: { dev, ino, mode, mtime, ctime }, ceiling: record.policy, policy }) };
  }
  private async allocateLiveCommandView(sealGit: boolean) {
    let base: string;
    try { base = await canonicalCommandTempBase(); }
    catch { throw new WorkspacePermissionError("Live command temp path must be a safe literal path."); }
    if (inside(this.project.toLowerCase(), base.toLowerCase(), true)) throw new WorkspacePermissionError("Live command temp must be outside the checkout.");
    const allocation = await mkdtemp(join(base, "pi-command-view-"));
    const native = nativeSafety();
    const parent = pinDirectory(allocation, undefined, true);
    const dispose = async () => {
      try {
        native.close(pinDirectory(allocation, parent, true).fd);
        await rm(allocation, { recursive: true });
      } catch (error) { throw new LiveCommandViewCleanupError(error); }
    };
    const allocate = (name: string) => {
      const child = native.pinAt(parent.fd, name, true);
      try { return { directory: join(allocation, name), identity: { dev: child.dev, ino: child.ino } }; }
      finally { native.close(child.fd); }
    };
    try {
      const runnable = allocate("view"), sealed = sealGit ? allocate("git-ignore") : undefined;
      return { runnable, sealed, dispose, verify() {
        native.close(pinDirectory(allocation, parent, true).fd);
      } };
    } catch (error) {
      await dispose();
      throw error;
    } finally { native.close(parent.fd); }
  }
  private async prepareSparseLiveCommand(authorization: AuthorizedOperation, signal?: AbortSignal): Promise<SparseLiveCommandView> {
    const { request, policyRevision } = authorization;
    const verify = this.options.revalidateAuthorization;
    if (!verify || request.target.kind !== "command" || request.operation !== "command" || this.consumedAuthorizations.has(authorization)) {
      throw new WorkspacePermissionError("An original, unused sparse command authorization is required.");
    }
    this.consumedAuthorizations.add(authorization);
    const checked = async () => {
      signal?.throwIfAborted();
      const record = await this.record(request.agentId);
      const policy = await this.policy(request.agentId);
      await this.requireSparseLiveQuiescence();
      await this.verifyCheckout(record);
      await verify(authorization);
      if (policy.revision !== policyRevision || hash(this.sparseCommandTarget(record, request, policy)) !== hash(authorization.target)) {
        throw new WorkspaceConflictError("Sparse command policy or copy changed after authorization.");
      }
      this.verifyRootDirectories(record);
      signal?.throwIfAborted();
      return { record, policy };
    };
    return this.publishLock(async () => {
      const { record, policy } = await checked();
      const root = record.copy.roots[0]!;
      const fileAt = (path: string): FileIdentity => ({ workspaceId: root.workspaceId, rootId: root.id, path });
      await this.readPermission(record, fileAt(""), "list", policy);
      const { runnable, dispose, verify: verifyView } = await this.allocateLiveCommandView(false);
      try {
        const { verifyReadOnlyRoot } = await seedLiveCommandView({ checkout: this.project, source: root.publishDirectory, sourceIdentity: this.rootIdentity(record, root, "publish"),
          view: runnable.directory, viewIdentity: runnable.identity, limits: { maxFileBytes: this.maximum }, ...(signal ? { signal } : {}),
                    readOnly: true, filterBeforeDiagnostics: true,
          isProtected: path => this.protected(root, path, root.publishDirectory),
          permitRead: async (path, directory) => {
            try { await this.readPermission(record, fileAt(path), directory ? "list" : "read", policy); return true; }
            catch (error) { if (error instanceof WorkspacePermissionError) return false; throw error; }
          },
        });
        const revalidate = async () => { await checked(); verifyView(); verifyReadOnlyRoot(); };
        await revalidate();
        return { directory: runnable.directory, logicalPrefix: this.logicalPrefix(root)!, revalidate, dispose };
      } catch (error) {
        await dispose();
        throw error;
      }
    }, signal);
  }
  private async prepareLiveCommand(agentId: AgentId, copyId: string, revision: string, signal?: AbortSignal): ReturnType<NonNullable<WorkspaceService["prepareLiveCommand"]>> {
    return this.publishLock(async () => {
      signal?.throwIfAborted();
      const record = await this.record(agentId, copyId);
      this.requireCompleteView(record);
      const policy = await this.policy(agentId);
      if (record.copy.reviewMode !== "live" || record.parentCopyId || record.copy.roots.length !== 1 || policy.revision !== revision) {
        throw new WorkspacePermissionError("Writable command views require the original live root and policy.");
      }
      await this.commandScope(agentId, policy, { privateView: true });
      const root = record.copy.roots[0]!;
      const git = await checkoutMarker(this.project, root.publishDirectory);
      const { runnable, sealed, dispose } = await this.allocateLiveCommandView(git !== "no-git");
      try {
        const view = runnable.directory;
        const fileAt = (path: string): FileIdentity => ({ workspaceId: root.workspaceId, rootId: root.id, path });
        const permitRead = async (path: string, directory: boolean) => {
          await this.permission(record, fileAt(path), directory ? "list" : "read", "publish", policy);
          return true;
        };
        const sourceIdentity = this.rootIdentity(record, root, "publish");
        const isProtected = (path: string) => this.protected(root, path, root.publishDirectory);
        const ignore = sealed ? await captureGitIgnoreSnapshot({ checkout: this.project, source: root.publishDirectory, sourceIdentity,
          directory: sealed.directory, directoryIdentity: sealed.identity, expectedCheckoutMarker: git, permitRead, isProtected, signal,
        }, this.options.gitProcess) : undefined;
        if (sealed && !ignore) throw new WorkspaceConflictError("Git ignore capture disappeared before command launch.");
        const seed = await seedLiveCommandView({ checkout: this.project, source: root.publishDirectory, sourceIdentity,
          view, viewIdentity: runnable.identity, limits: { maxFileBytes: this.maximum }, ...(signal ? { signal } : {}), isProtected, permitRead,
          ...(ignore ? { classifyNewPaths: ignore.classify } : {}),
        });
        await this.verifyCheckout(record);
        return { cwd: view, mounts: [{ hostPath: view, guestPath: view, writable: true }], dispose,
          complete: async (completedSignal) => {
            const delta = await seed.collect(completedSignal);
            await this.publishLock(async () => {
              completedSignal?.throwIfAborted();
              const current = await this.record(agentId, copyId);
              const latest = await this.policy(agentId);
              if (latest.revision !== revision || latest.command === "deny" || hash(current.copy.roots) !== hash(record.copy.roots)) throw new WorkspacePermissionError("Live command policy or copy changed.");
              await this.verifyCheckout(current);
              await this.requireLiveQuiescence([root.publishDirectory], completedSignal);
              if (!delta.files.length) {
                if (delta.createdDirectories.length) throw new WorkspaceConflictError("A new empty directory without an eligible file is unsupported.");
                return;
              }
              const directoryModes = new Map(delta.createdDirectories.map(dir => [dir.path, dir.mode]));
              const expected: FileImage[] = [], writes: FileImage[] = [], stageBefore: FileImage[] = [];
              for (const change of delta.files) {
                const file = fileAt(change.path);

                for (let path = parentPath(file.path); ; path = parentPath(path)) {
                  const launch = seed.launchDirectories.get(path);
                  const observed = this.directoryState(current, { ...file, path });
                  if (launch ? observed.dev !== launch.dev || observed.ino !== launch.ino : !directoryModes.has(path) || observed.kind !== "absent") {
                    throw new WorkspaceConflictError(`Live command parent changed: ${file.path}`);
                  }
                  if (!path) break;
                }
                for (const area of ["publish", "staged"] as const) {
                  await this.permission(current, file, "read", area, latest);
                  await this.permission(current, file, "write", area, latest);
                }
                const before = change.before ? await this.made(file, change.before.bytes, change.before.mode) : absent(file);
                const after = change.after ? await this.made(file, change.after.bytes, change.after.mode) : absent(file);
                const mirrored = await this.image(current, file, "staged");
                const owned = current.liveImages?.[fileKey(file)] ?? this.baselineImage(current, file);
                if (!same(before, owned) || !same(before, mirrored) || !same(before, await this.image(current, file, "publish"))) {
                  throw new WorkspaceConflictError(`Live command destination overlaps a change outside review: ${file.path}`);
                }
                expected.push(before); writes.push(after); stageBefore.push(mirrored);
              }
              const plan: PublishPlan = { agentId, copyId, targetId: root.publishTargetId, policyRevision: revision,
                proposalRevision: (await this.proposal(agentId)).revision, kind: "live-apply", expected, writes };
              const transaction = await this.persistPending(current, plan, { before: stageBefore, after: writes }, completedSignal, directoryModes, seed.launchDirectories);
              // Durable admission is the point of no return. The invocation still waits for
              // this batch, but late cancellation must not interrupt individual exchanges.
              try {
                await this.apply(transaction);
                await this.commit(agentId, transaction.id, { rebaseStagedDraft: false });
              } catch (cause) {
                throw new AdmittedLiveCommandError(transaction.id, cause);
              }
            }, completedSignal);
          },
        };
      } catch (error) {
        await dispose();
        throw error;
      }
    }, signal);
  }
  private async commandScope(agentId: AgentId, supplied: PolicySnapshot, options?: CommandScopeOptions): Promise<Pick<CommandRequest, "cwd" | "mounts" | "env">> {
    const record = await this.record(agentId);
    const live = record.copy.reviewMode === "live";
    const policy = await this.policy(agentId);
    if (policy.revision !== supplied.revision || supplied.agentId !== agentId || policy.command === "deny" || record.policy.command === "deny") throw new WorkspacePermissionError("Command policy is stale or denied.");
    if (record.copy.liveBacking) {
      if (!options?.sparseReadOnly) this.requireCompleteView(record);
      return this.withSparseCheckout(record, async () => this.sparseCommandScope(record, policy));
    }
    if (live) {
      await this.requireLiveQuiescence();
      const expected = this.liveFiles(record, record.baseline, policy);
      if (!options?.privateView && hash(await this.scan(record, policy)) !== hash(expected)) throw new WorkspaceConflictError("Live command mirror is not verified; no command ran.");
      if (!options?.privateView && hash(await this.scan(record, policy, undefined, "publish")) !== hash(expected)) {
        throw new WorkspaceConflictError("The project differs from the read-only test mirror (including untracked files). Resolve pending edits and start a new Pi session to capture the current project. No command ran.");
      }
      await this.verifyCheckout(record);
    }
    const mounts: { hostPath: string; guestPath: string; writable: boolean; logicalPrefix?: string }[] = [];
    for (const root of record.copy.roots) {
      const file = { workspaceId: root.workspaceId, rootId: root.id, path: "" };
      const readable = [policy.read, record.policy.read].every((rules) => decision(rules, file) === "allow" && !rules.some((rule) => rule.rootId === root.id && rule.effect !== "allow"));
      const writable = [policy.write, record.policy.write].every((rules) => decision(rules, file) === "allow" && !rules.some((rule) => rule.rootId === root.id && rule.effect !== "allow"));
      if (!readable || (live && options?.privateView && !writable) || (!live && policy.write.some((rule) => rule.rootId === root.id && rule.effect !== "deny") && !writable)) throw new WorkspacePermissionError("Command mounts currently require uniform whole-root permissions; partial rules fail closed.");
      const logicalPrefix = this.logicalPrefix(root);
      if (logicalPrefix === undefined || (logicalPrefix !== "" && denyCoversWholeMount(logicalPrefix, this.options.sandboxSettings))) throw new WorkspacePermissionError("Protected staged path prevents a whole-root command mount.");
      await enumerate(root.stagedDirectory, (path) => {
        if (this.protected(root, path, root.stagedDirectory)) throw new WorkspacePermissionError("Protected staged path prevents a whole-root command mount.");
        return true;
      }, { rejectUnsafe: true, rootIdentity: this.rootIdentity(record, root, "staged") });
      mounts.push({ hostPath: root.stagedDirectory, guestPath: `/workspace/${hash(root.id).slice(0, 16)}`, writable: !live && writable, ...(logicalPrefix ? { logicalPrefix } : {}) });
    }
    return { cwd: mounts[0]!.guestPath, mounts, env: { HOME: "/nonexistent", LANG: "C.UTF-8", PATH: "/usr/local/bin:/usr/bin:/bin" } };
  }
  private async notify(agentId: AgentId): Promise<void> {
    try { await this.emit(await this.current(agentId)); }
    catch (error) { try { this.options.onObserverError?.(error); } catch { /* Presentation cannot change durable state. */ } }
  }
  private async emit(copy: WorkingCopy): Promise<void> {
    let errors: readonly unknown[];
    try { errors = this.options.events?.publish("workspace.changed", { agentId: copy.agentId, copyId: copy.id, revision: copy.revision }) ?? []; }
    catch (error) { errors = [error]; }
    for (const error of errors) {
      try { this.options.onObserverError?.(error); } catch { /* Observers cannot invalidate an already durable commit. */ }
    }
  }
}
