import { createHash, randomUUID } from "node:crypto";
import { UnavailableAttachmentReferenceError } from "./index.ts";
import type { AttachmentPreparationOptions, AttachmentService, AttachmentSkipReason, GeneratedAttachment, PreparedAttachments, ResolvedAttachment, ThreadSnapshot, DraftReference, TokenCounter, QueuedDraftReference } from "./index.ts";
import type { PolicyRevisionFence, PolicyService } from "../policy/index.ts";
import type { ManagedScope } from "../sessions/index.ts";
import type { AgentId, BlobReference, Budget, EntryId, LineRange } from "../types.ts";
import type { FileRead, WorkingCopy, WorkspaceService } from "../workspace/index.ts";
import { WorkspaceConflictError, WorkspacePermissionError, WorkspaceError, WorkingCopyNotFoundError } from "../workspace/paths.ts";
import { isUnreadableThreadError, UnreadableThreadError, type SnapshotTranscriptIndex } from "../sessions/transcripts.ts";
import { blobReference, openPrivateAttachmentStorage, verifyBlob } from "./storage.ts";
import type { AttachmentBlobs, AttachmentPersistence } from "./storage.ts";

export type { AttachmentBlobs, AttachmentPersistence } from "./storage.ts";
export interface AttachmentServiceOptions {
  readonly scope: ManagedScope;
  readonly workspace: Pick<WorkspaceService, "currentWorkingCopy" | "readAllowedFile"> & Partial<Pick<WorkspaceService, "validateReadableDirectory" | "currentWorkingCopyMetadata">>;
  readonly transcripts: SnapshotTranscriptIndex;
  readonly policy: Pick<PolicyService, "effective" | "withCurrentRevisions">;
  /** Must reject a destination that cannot currently receive context. Never prompts. */
  readonly requireDestination: (receivingId: AgentId) => Promise<void>;
  /** Recheck producer authority. Throw UnavailableAttachmentReferenceError only for ordinary per-source unavailability. */
  readonly requireGeneratedReadable: (receivingId: AgentId, attachment: GeneratedAttachment) => Promise<void>;
  /** Must check the current receiving policy/inventory; absent means skills fail closed. */
  readonly requireSkillReadable?: (receivingId: AgentId, name: string) => Promise<void>;
  readonly tokens?: TokenCounter;
  readonly maximumBudget?: Budget;
  readonly persistence?: AttachmentPersistence;
  readonly blobs?: AttachmentBlobs;
  readonly now?: () => string;
  readonly id?: () => string;
  /** Optional composition hook, after durable storage. Does not widen AttachmentService. */
  readonly onGeneratedStored?: (attachment: GeneratedAttachment) => void;
}
interface GeneratedRecord {
  attachment: Omit<GeneratedAttachment, "text">;
  content: BlobReference;
  policyRevision: string;
}
interface BlockRecord extends Omit<ResolvedAttachment, "text"> { content: BlobReference; threadBinding?: string }
interface SendRecord {
  receivingId: AgentId;
  sendId: string;
  request: string;
  references: readonly DraftReference[];
  budget: Budget;
  blocks: readonly BlockRecord[];
  visibleReferences: readonly string[];
  fingerprints: readonly string[];
  piEntryId?: EntryId;
}
interface State {
  version: 1;
  snapshots: ThreadSnapshot[];
  generated: GeneratedRecord[];
  sends: SendRecord[];
  drafts: QueuedDraftReference[];
}
export interface ContextAttachmentService extends AttachmentService {
  queueDraftReference(receivingId: AgentId, reference: DraftReference): Promise<QueuedDraftReference>;
  draftReferences(receivingId: AgentId): Promise<readonly QueuedDraftReference[]>;
  removeDraftReference(receivingId: AgentId, draftId: string): Promise<void>;
  consumeDraftReferences(receivingId: AgentId, sendId: string, draftIds: readonly string[]): Promise<void>;
  close(): Promise<void>;
}
const clone = <T>(value: T): T => structuredClone(value);
const hash = (value: unknown): string => createHash("sha256").update(JSON.stringify(value, (_key, item: unknown) => {
  if (item && typeof item === "object" && !Array.isArray(item)) return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)));
  return item;
}) ?? "undefined").digest("hex");
const defaultTokens: TokenCounter = { estimated: true, count: (text) => Buffer.byteLength(text) };

export function validateRange(range: LineRange | undefined): void {
  if (range && (!Number.isSafeInteger(range.startLine) || range.startLine < 1 ||
    (range.endLine !== undefined && (!Number.isSafeInteger(range.endLine) || range.endLine < range.startLine)))) {
    throw new Error("Invalid inclusive line range");
  }
}
function validateBudget(budget: Budget): void {
  if (!Number.isSafeInteger(budget.maxBytes) || budget.maxBytes < 0 ||
    (budget.maxTokens !== undefined && (!Number.isSafeInteger(budget.maxTokens) || budget.maxTokens < 0))) {
    throw new Error("Invalid attachment budget");
  }
}
function validateReference(reference: DraftReference): void {
  if (reference.kind === "file" || reference.kind === "directory") {
    const path = reference.file.path;
    if (!reference.copyId || !reference.file.workspaceId || !reference.file.rootId || !path ||
      path.startsWith("/") || path.includes("\\") || /[\x00-\x1f\x7f]/.test(path) ||
      path.split("/").some((part) => !part || part === "." || part === "..")) throw new Error("Invalid attachment file identity");
    if (!reference.copyId) throw new Error("Invalid attachment copy ID");
    if (reference.kind === "directory" && path.endsWith("/")) throw new Error("Directory paths must be canonical without a trailing slash");
    if (reference.kind === "file") validateRange(reference.range);
  } else if (reference.kind === "skill") {
    if (!reference.name || reference.name.length > 200 || /[\\x00-\\x1f\\x7f]/.test(reference.name)) throw new Error("Invalid skill reference");
  } else if (reference.kind === "thread") {
    if (!reference.snapshotId) throw new Error("Invalid snapshot ID");
  } else if (reference.kind === "generated") {
    if (!reference.attachmentId) throw new Error("Invalid generated attachment ID");
  } else throw new Error("Unknown attachment reference");
}
export function visibleReference(reference: DraftReference): string {
  if (reference.kind === "file") return `[file ${JSON.stringify(reference.file.path)}${reference.range ? `:${reference.range.startLine}-${reference.range.endLine ?? "EOF"}` : ""}; copy ${reference.copyId}; root ${reference.file.rootId}]`;
  if (reference.kind === "directory") return `[directory ${JSON.stringify(reference.file.path)}; copy ${reference.copyId}; root ${reference.file.rootId}]`;
  if (reference.kind === "skill") return `[skill ${JSON.stringify(reference.name)}]`;
  if (reference.kind === "thread") return `[thread snapshot ${reference.snapshotId}]`;
  return `[generated attachment ${reference.attachmentId}]`;
}
/** This exact envelope is included in aggregate byte/token accounting. */
export function renderAttachmentContext(blocks: readonly ResolvedAttachment[]): string {
  return blocks.map((block) => `[context attachment ${block.id}; ${JSON.stringify(block.provenance)}${block.truncated ? "; truncated" : ""}]\n${block.text}\n[/context attachment]`).join("\n\n");
}

function parseState(value: unknown): State {
  if (value === undefined) return { version: 1, snapshots: [], generated: [], sends: [], drafts: [] };
  const state = value as State;
  if (!state || state.version !== 1 || !Array.isArray(state.snapshots) || !Array.isArray(state.generated) || !Array.isArray(state.sends)) throw new Error("Invalid attachment metadata schema");
  const blob = (value: BlobReference): void => {
    if (!value || !/^[a-f0-9]{64}$/.test(value.id) || value.id !== value.sha256 || !Number.isSafeInteger(value.sizeBytes) || value.sizeBytes < 0) throw new Error("Invalid persisted blob reference");
  };
  const unique = (ids: string[]): void => {
    if (ids.some((id) => typeof id !== "string" || !id) || new Set(ids).size !== ids.length) throw new Error("Invalid persisted attachment IDs");
  };
  state.drafts ??= [];
  if (!Array.isArray(state.drafts)) throw new Error("Invalid persisted draft queue");
  unique(state.drafts.map((item) => item.id));
  for (const draft of state.drafts) {
    if (!draft.receivingId) throw new Error("Invalid draft owner");
    validateReference(draft.reference);
  }
  unique(state.snapshots.map((item) => item.id));
  unique(state.generated.map((item) => item.attachment.id));
  unique(state.sends.map((item) => JSON.stringify([item.receivingId, item.sendId])));
  for (const item of state.snapshots) {
    if (!item.receivingId || !item.sourceId || !item.through || typeof item.createdAt !== "string" || typeof item.truncated !== "boolean") throw new Error("Invalid persisted snapshot");
    blob(item.content);
  }
  for (const item of state.generated) {
    if (!item.attachment.ownerId || !item.attachment.source?.producer || !item.policyRevision ||
        (item.attachment.source.policyRevision !== undefined && (typeof item.attachment.source.policyRevision !== "string" || !item.attachment.source.policyRevision))) throw new Error("Invalid persisted generated attachment");
    blob(item.content);
  }
  for (const item of state.sends) {
    if (!item.receivingId || !item.sendId || !item.request || !Array.isArray(item.references) || !Array.isArray(item.blocks) || !Array.isArray(item.visibleReferences) || !Array.isArray(item.fingerprints)) throw new Error("Invalid persisted send");
    validateBudget(item.budget);
    item.references.forEach(validateReference);
    for (const block of item.blocks) { validateReference(block.reference); blob(block.content); }
    if (hash({ references: item.references, budget: item.budget }) !== item.request) throw new Error("Corrupt attachment send binding");
  }
  return clone(state);
}

/** Async because the default private store acquires exclusive ownership and loads its ledger. */
export async function createAttachmentService(options: AttachmentServiceOptions): Promise<ContextAttachmentService> {
  if (Boolean(options.persistence) !== Boolean(options.blobs)) throw new Error("Inject persistence and blobs together");
  const maximum = clone(options.maximumBudget ?? { maxBytes: 1024 * 1024, maxTokens: 65536 });
  validateBudget(maximum);
  const backend = options.persistence && options.blobs
    ? { persistence: options.persistence, blobs: options.blobs }
    : await openPrivateAttachmentStorage(options.scope.configuration.privateStoreDirectory);
  let state: State;
  try { state = parseState(await backend.persistence.load()); }
  catch (error) { await backend.persistence.close?.(); throw error; }
  const tokens = options.tokens ?? defaultTokens;

  const id = options.id ?? randomUUID;
  const now = options.now ?? (() => new Date().toISOString());
  let queue: Promise<unknown> = Promise.resolve();
  let closed = false;
  let closing: Promise<void> | undefined;
  function serialized<T>(action: () => Promise<T>): Promise<T> {
    if (closing) return Promise.reject(new Error("Attachment service is closing"));
    const result = queue.then(() => {
      if (closed) throw new Error("Attachment service is closed");
      return action();
    });
    queue = result.catch(() => {});
    return result;
  }
  async function commit(next: State): Promise<void> {
    await backend.persistence.save(clone(next));
    state = next;
  }
  function budgetFor(budget: Budget): Budget {
    validateBudget(budget);
    const maxTokens = Math.min(budget.maxTokens ?? Infinity, maximum.maxTokens ?? Infinity);
    return { maxBytes: Math.min(budget.maxBytes, maximum.maxBytes), ...(Number.isFinite(maxTokens) ? { maxTokens } : {}) };
  }
  function fits(text: string, budget: Budget): boolean {
    const count = tokens.count(text);
    if (!Number.isSafeInteger(count) || count < 0) throw new Error("Invalid tokenizer result");
    return Buffer.byteLength(text) <= budget.maxBytes && (budget.maxTokens === undefined || count <= budget.maxTokens);
  }
  function bound(text: string, fitsText: (candidate: string) => boolean): string {
    // Search UTF-16 boundaries without creating lone surrogates; every accepted prefix is checked.
    let low = 0;
    let high = text.length;
    let best = "";
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const end = middle > 0 && /[\uD800-\uDBFF]/.test(text[middle - 1]!) ? middle - 1 : middle;
      const candidate = text.slice(0, end);
      if (fitsText(candidate)) { best = candidate; low = middle + 1; }
      else high = middle - 1;
    }
    return best;
  }
  function fitBlock(block: ResolvedAttachment, preceding: readonly ResolvedAttachment[], budget: Budget): ResolvedAttachment | undefined {
    const fitsBlock = (candidate: ResolvedAttachment) => fits(renderAttachmentContext([...preceding, candidate]), budget);
    if (fitsBlock(block)) return block;
    const partial = { ...block, text: "", truncated: true };
    if (!fitsBlock(partial)) return undefined;
    return { ...partial, text: bound(block.text, text => fitsBlock({ ...partial, text })) };
  }
  const legacySkipReason = (error: unknown): AttachmentSkipReason | undefined =>
    isUnreadableThreadError(error) && error.skipReason === "legacy-prior-root" ? error.skipReason : undefined;
  const legacyOmission = "unavailable:legacy-prior-root:";
  const prunedLegacyOmission = "unavailable:pruned:legacy-prior-root:";
  const threadProvenance = (snapshot: ThreadSnapshot) =>
    `thread ${snapshot.sourceId} through ${snapshot.through}; snapshot ${snapshot.id}; captured ${snapshot.createdAt}`;
  const threadBinding = (record: Pick<SendRecord, "receivingId" | "sendId" | "request">, snapshot: ThreadSnapshot, block: Omit<BlockRecord, "threadBinding">) =>
    hash({ kind: "thread-send-block-v1", receivingId: record.receivingId, sendId: record.sendId, request: record.request, snapshot, block });
  const blockIndices = (record: Pick<SendRecord, "receivingId" | "sendId" | "references">) => new Map(record.references.map((ref, index) => [hash([record.receivingId, record.sendId, index, ref]), index]));

  async function readRevisions(ids: readonly AgentId[]): Promise<PolicyRevisionFence[]> {
    return Promise.all([...new Set(ids)].map(async agentId => ({ agentId, revision: (await options.policy.effective(agentId)).revision })));
  }
  const threadRevisions = (receivingId: AgentId, sourceId: AgentId) =>
    readRevisions([receivingId, sourceId]).catch(() => { throw new UnreadableThreadError(); });
  async function changedPolicies(expected: readonly PolicyRevisionFence[]): Promise<Set<AgentId>> {
    const revisions = new Map((await Promise.all([...new Set(expected.map(item => item.agentId))].map(async id =>
      [id, await options.policy.effective(id).then(policy => policy.revision, () => undefined)] as const))));
    return new Set(expected.filter(item => revisions.get(item.agentId) !== item.revision).map(item => item.agentId));
  }
  async function releaseWithPolicies<T>(expected: readonly PolicyRevisionFence[], release: () => T): Promise<T> {
    if (!expected.length) return release();
    if (!options.policy.withCurrentRevisions) {
      if ((await changedPolicies(expected)).size) throw new UnreadableThreadError();
      return release();
    }
    let result!: T;
    let admitted = false;
    try {
      await options.policy.withCurrentRevisions(expected, () => { result = release(); admitted = true; return undefined; });
    } catch (error) { if (admitted) throw error; throw new UnreadableThreadError(); }
    if (!admitted) throw new UnreadableThreadError();
    return result;
  }

  async function put(text: string): Promise<BlobReference> {
    const reference = await backend.blobs.put(text);
    verifyBlob(reference, text);
    return reference;
  }
  async function get(reference: BlobReference): Promise<string> {
    const text = await backend.blobs.get(reference);
    verifyBlob(reference, text);
    return text;
  }
  async function requireSnapshotSource(snapshot: ThreadSnapshot): Promise<void> {
    const { receivingId, sourceId } = snapshot;
    if (options.transcripts.requireSnapshotReadable) await options.transcripts.requireSnapshotReadable(receivingId, snapshot);
    else if (snapshot.authority !== undefined) throw new UnreadableThreadError();
    else await options.transcripts.requireReadable(receivingId, sourceId);
  }
  async function authorizeSnapshot(receivingId: AgentId, snapshotId: string): Promise<ThreadSnapshot> {
    await options.requireDestination(receivingId);
    const snapshot = state.snapshots.find((item) => item.id === snapshotId && item.receivingId === receivingId);
    if (!snapshot) throw new Error("Unknown or unowned thread snapshot");
    await requireSnapshotSource(snapshot);
    return snapshot;
  }
  async function currentCopyForReference(receivingId: AgentId): Promise<WorkingCopy> {
    try { return await options.workspace.currentWorkingCopy(receivingId); }
    catch (error) {
      if (error instanceof WorkingCopyNotFoundError) throw new UnavailableAttachmentReferenceError("Referenced working copy is no longer available.", { cause: error });
      throw error;
    }
  }
  /** File/directory references only bind copy id + workspace id (never the revision); the
   * per-file read/validation below performs the content/policy checks. No tree scan needed. */
  async function currentCopyIdentity(receivingId: AgentId): Promise<Pick<WorkingCopy, "id" | "workspaceId">> {
    if (!options.workspace.currentWorkingCopyMetadata) return currentCopyForReference(receivingId);
    try { return await options.workspace.currentWorkingCopyMetadata(receivingId); }
    catch (error) {
      if (error instanceof WorkingCopyNotFoundError) throw new UnavailableAttachmentReferenceError("Referenced working copy is no longer available.", { cause: error });
      throw error;
    }
  }
  async function generatedFor(receivingId: AgentId, attachmentId: string): Promise<GeneratedAttachment> {
    const record = state.generated.find((item) => item.attachment.id === attachmentId && item.attachment.ownerId === receivingId);
    if (!record) throw new Error("Unknown or unowned generated attachment");
    const attachment = { ...record.attachment, text: await get(record.content) };
    const currentPolicyRevision = (await options.policy.effective(receivingId)).revision;
    if (currentPolicyRevision !== record.policyRevision || (attachment.source.policyRevision !== undefined && currentPolicyRevision !== attachment.source.policyRevision)) throw new UnavailableAttachmentReferenceError("Generated attachment policy changed; regenerate it");
    if (attachment.source.copyId !== undefined) {
      const copy = await currentCopyForReference(receivingId);
      if (copy.id !== attachment.source.copyId || copy.revision !== attachment.source.revision) throw new UnavailableAttachmentReferenceError("Generated attachment working copy changed; regenerate it");
    }
    await options.requireGeneratedReadable(receivingId, attachment);
    return attachment;
  }
  async function resolveReferences(receivingId: AgentId, sendId: string, references: readonly DraftReference[], budget: Budget, cancellation?: AttachmentPreparationOptions, replay?: { fingerprints: readonly string[] }) {
    await options.requireDestination(receivingId);
    const receiver = references.length ? await readRevisions([receivingId]) : [];
    const blocks: ResolvedAttachment[] = [];
    const fingerprints: string[] = [];
    const skipped: number[] = [];
    const skipReasons: NonNullable<PreparedAttachments["skipReasons"]>[number][] = [];
    const threads = new Map<string, Promise<{ snapshot: ThreadSnapshot; text?: string }>>();
    for (const [index, reference] of references.entries()) {
      cancellation?.signal?.throwIfAborted();
      validateReference(reference);
      const priorFingerprint = replay?.fingerprints[index];
      if (priorFingerprint?.startsWith("unavailable:")) {
        skipped.push(index);
        if (reference.kind === "thread" && [legacyOmission, prunedLegacyOmission].some(prefix => priorFingerprint === prefix + hash(reference))) {
          skipReasons.push({ index, reason: "legacy-prior-root" });
        }
        fingerprints[index] = priorFingerprint;
        continue;
      }
      try {
      let text: string;
      let provenance: string;
      let truncated = false;
      if (reference.kind === "file") {
        const copy = await currentCopyIdentity(receivingId);
        if (copy.id !== reference.copyId || copy.workspaceId !== reference.file.workspaceId) throw new UnavailableAttachmentReferenceError("Attachment working copy no longer selected");
        let file: FileRead;
        try {
          file = await options.workspace.readAllowedFile(receivingId, reference.file, { maxBytes: budget.maxBytes, copyId: reference.copyId, ...(reference.range ? { range: reference.range } : {}), ...cancellation });
        } catch (error) {
          if (error instanceof WorkspacePermissionError || error instanceof WorkspaceConflictError ||
              error instanceof WorkspaceError && error.message === "Binary files cannot be read as text." ||
              error instanceof Error && "code" in error && error.code === "ENOENT") {
            throw new UnavailableAttachmentReferenceError("File reference is unavailable.", { cause: error });
          }
          throw error;
        }
        if (file.copyId !== reference.copyId || hash(file.file) !== hash(reference.file) || hash(file.range) !== hash(reference.range)) throw new Error("Workspace returned a different attachment identity/range");
        text = file.text;
        provenance = `${visibleReference(reference)}; fingerprint ${file.fingerprint}`;
        truncated = file.truncated;
        fingerprints[index] = file.fingerprint;
      } else if (reference.kind === "directory") {
        const copy = await currentCopyIdentity(receivingId);
        if (copy.id !== reference.copyId || copy.workspaceId !== reference.file.workspaceId) throw new UnavailableAttachmentReferenceError("Attachment working copy no longer selected");
        if (!options.workspace.validateReadableDirectory) throw new UnavailableAttachmentReferenceError("Directory validation is unavailable");
        try {
          await options.workspace.validateReadableDirectory(receivingId, reference.file, reference.copyId);
        } catch (error) {
          if (error instanceof WorkspacePermissionError || error instanceof WorkspaceConflictError ||
              error instanceof WorkspaceError && error.message.startsWith("Symlink, hard-linked or special path is forbidden:")) {
            throw new UnavailableAttachmentReferenceError("Directory reference is unavailable.", { cause: error });
          }
          throw error;
        }
        text = reference.file.path;
        provenance = `directory path only; ${visibleReference(reference)}`;
        fingerprints[index] = hash({ kind: "directory", file: reference.file, copyId: reference.copyId });
      } else if (reference.kind === "skill") {
        if (!options.requireSkillReadable) throw new UnavailableAttachmentReferenceError("Skill inventory validation is unavailable");
        await options.requireSkillReadable(receivingId, reference.name);
        text = "";
        provenance = `skill reference ${reference.name}`;
        fingerprints[index] = hash({ kind: "skill", name: reference.name });
      } else if (reference.kind === "thread") {
        let pending = threads.get(reference.snapshotId);
        if (!pending) {
          pending = authorizeSnapshot(receivingId, reference.snapshotId).then(snapshot => ({ snapshot }));
          threads.set(reference.snapshotId, pending);
        }
        const thread = await pending.catch(error => {
          if (isUnreadableThreadError(error)) throw new UnavailableAttachmentReferenceError("Thread reference is no longer readable.", { cause: error });
          throw error;
        });
        const { snapshot } = thread;
        fingerprints[index] = snapshot.content.sha256;
        if (replay) continue;
        text = thread.text ??= await get(snapshot.content);
        provenance = threadProvenance(snapshot);
        truncated = snapshot.truncated;
      } else {
        const attachment = await generatedFor(receivingId, reference.attachmentId);
        text = attachment.text;
        provenance = `${attachment.title}; generated by ${attachment.source.producer}; copy ${attachment.source.copyId ?? "none"}; revision ${attachment.source.revision ?? "none"}; attachment ${attachment.id}`;
        fingerprints[index] = hash(attachment);
      }
      blocks.push({ id: hash([receivingId, sendId, index, reference]), reference: clone(reference), provenance, text, truncated });
      } catch (error) {
        if (!(error instanceof UnavailableAttachmentReferenceError)) throw error;
        const reason = legacySkipReason(error.cause);
        if (!cancellation?.skipUnavailable && !(reason && cancellation?.skipLegacyPriorRoots)) throw error.cause ?? error;
        skipped.push(index);
        if (reason) skipReasons.push({ index, reason });
        fingerprints[index] = `${reason ? legacyOmission : "unavailable:"}${hash(reference)}`;
      }
    }
    cancellation?.signal?.throwIfAborted();
    return { blocks, fingerprints, skipped, skipReasons, threads, receiver };
  }
  async function materialize(record: SendRecord, omitted: Set<number>, resolved: Awaited<ReturnType<typeof resolveReferences>>,
      cancellation?: AttachmentPreparationOptions, persistOmissions?: () => Promise<void>): Promise<PreparedAttachments> {
    const { receiver } = resolved;
    const indices = blockIndices(record);
    const loaded: { index: number; block: ResolvedAttachment }[] = [];
    const snapshots = new Map<string, string>();
    let previous = -1;
    let precedingBytes = 0;
    let missingPredecessor = false;
    for (const row of record.blocks) {
      const index = indices.get(row.id);
      if (index === undefined || index <= previous || hash(row.reference) !== hash(record.references[index])) throw new Error("Corrupt prepared attachment reference binding");
      const before = precedingBytes + (previous < 0 ? 0 : 2); // Separator before this block.
      previous = index;
      precedingBytes = before + Buffer.byteLength(renderAttachmentContext([{ ...row, text: "" }])) + row.content.sizeBytes;
      if (!Number.isSafeInteger(precedingBytes) || precedingBytes > record.budget.maxBytes) throw new Error("Prepared attachment aggregate exceeds its recorded budget");
      if (omitted.has(index)) { missingPredecessor = true; continue; }
      const { content, threadBinding: binding, ...metadata } = row;
      const thread = row.reference.kind === "thread" ? await resolved.threads.get(row.reference.snapshotId) : undefined;
      if (row.reference.kind === "thread" && (!thread || (binding !== undefined && binding !== threadBinding(record, thread.snapshot, { ...metadata, content })))) {
        throw new Error("Prepared thread block integrity failure");
      }
      const text = await get(content);
      const block = { ...metadata, text };
      if (thread) {
        const { snapshot } = thread;
        let original = thread.text ?? snapshots.get(snapshot.id);
        if (original === undefined) {
          if (snapshot.content.sha256 === content.sha256) {
            verifyBlob(snapshot.content, text);
            original = text;
          } else original = await get(snapshot.content);
          snapshots.set(snapshot.id, original);
        }
        const full = { ...block, text: original, truncated: snapshot.truncated, provenance: threadProvenance(snapshot) };
        // Verify the persisted derivative, never render it from the prior JSONL.
        if (!original.startsWith(text) || block.provenance !== full.provenance || block.truncated !== (snapshot.truncated || text !== original)) {
          throw new Error("Prepared thread block integrity failure");
        }
        const prunedPredecessor = record.fingerprints.slice(0, index).some(value => value.startsWith("unavailable:pruned:"));
        if (!prunedPredecessor && !missingPredecessor) {
          if (hash(fitBlock(full, loaded.map(item => item.block), record.budget)) !== hash(block)) throw new Error("Prepared thread block truncation integrity failure");
        } else if (binding === undefined && !prunedPredecessor && (tokens === defaultTokens || record.budget.maxTokens === undefined)) {
          // The default token counter counts bytes. Use the saved envelope and blob sizes
          // to reconstruct the exact budget, without opening any omitted predecessor.
          const bytesLeft = Math.min(record.budget.maxBytes, record.budget.maxTokens ?? Infinity) - before;
          if (hash(fitBlock(full, [], { maxBytes: bytesLeft })) !== hash(block)) throw new Error("Prepared thread block truncation integrity failure");
        } else if (binding === undefined && text !== original) {
          if (!cancellation?.skipUnavailable) throw new UnreadableThreadError();
          omitted.add(index);
          missingPredecessor = true;
          continue;
        }
      }
      loaded.push({ index, block });
    }

    // Check all thread sources after the last blob handoff, then fence the aggregate
    // to catch changes while another source was being checked.
    const checks = new Map<string, Promise<readonly PolicyRevisionFence[]>>();
    const revisions = new Map<number, readonly PolicyRevisionFence[]>();
    for (const { index, block } of loaded) {
      const reference = block.reference;
      if (reference.kind !== "thread") continue;
      try {
        let check = checks.get(reference.snapshotId);
        if (!check) {
          check = (async () => {
            const { snapshot } = (await resolved.threads.get(reference.snapshotId))!;
            const expected = await threadRevisions(record.receivingId, snapshot.sourceId);
            await authorizeSnapshot(record.receivingId, reference.snapshotId);
            return expected;
          })();
          checks.set(reference.snapshotId, check);
        }
        revisions.set(index, await check);
      } catch (error) {
        const reason = legacySkipReason(error);
        if (!isUnreadableThreadError(error) || (!cancellation?.skipUnavailable && !(reason && cancellation?.skipLegacyPriorRoots))) throw error;
        if (reason) resolved.skipReasons.push({ index, reason });
        omitted.add(index);
      }
    }
    const admitted = () => loaded.filter(({ index }) => !omitted.has(index));
    const expected = () => admitted().length ? [...receiver, ...admitted().flatMap(({ index }) => revisions.get(index) ?? [])] : [];
    const stale = await changedPolicies(expected());
    for (const { index } of admitted()) {
      if (![...receiver, ...(revisions.get(index) ?? [])].some(item => stale.has(item.agentId))) continue;
      if (!cancellation?.skipUnavailable) throw new UnreadableThreadError();
      omitted.add(index);
    }
    cancellation?.signal?.throwIfAborted();
    await persistOmissions?.();
    const release = () => {
      const blocks = admitted().map(({ block }) => block);
      return clone({ sendId: record.sendId, receivingId: record.receivingId, blocks, visibleReferences: record.visibleReferences });
    };
    if (!fits(renderAttachmentContext(admitted().map(({ block }) => block)), record.budget)) throw new Error("Prepared attachment aggregate exceeds its recorded budget");
    try { return await releaseWithPolicies(expected(), release); }
    catch (error) {
      if (!cancellation?.skipUnavailable || !isUnreadableThreadError(error)) throw error;
      // The shared fence does not report which revision changed. Do not release
      // any remaining rows against that failed admission.
      for (const { index } of admitted()) omitted.add(index);
      await persistOmissions?.();
      return release();
    } finally { cancellation?.signal?.throwIfAborted(); }
  }
  return {
    captureThread(receivingId, sourceId, budget, through) {
      return serialized(async () => {
        const limit = budgetFor(budget);
        await options.requireDestination(receivingId);
        const revisions = await threadRevisions(receivingId, sourceId);
        const capture = options.transcripts.captureSnapshot
          ? await options.transcripts.captureSnapshot(receivingId, sourceId, through, limit.maxBytes)
          : await (async () => {
            await options.transcripts.requireReadable(receivingId, sourceId);
            const endpoint = through ?? await options.transcripts.lastCompletedEntry(receivingId, sourceId);
            if (!endpoint) throw new Error("Thread has no completed entry");
            return { through: endpoint, ...await options.transcripts.readVisibleMessagesThrough(receivingId, sourceId, endpoint, limit.maxBytes), bindAuthority: undefined };
          })();
        const parts = capture.messages.filter((message) => message.role === "user" || message.role === "assistant")
          .map(({ role, entryId, text }) => ({ entryId, text: `${role} (${entryId}):\n${text}` }));
        const text = parts.map(part => part.text).join("\n\n");
        const truncated = capture.truncated || !fits(text, limit);
        const marker = "\n[truncated]";
        const prefix = truncated ? bound(text, (candidate) => fits(candidate + marker, limit)) : text;
        const content = prefix + (truncated && fits(marker, limit) ? marker : "");
        const contributors: EntryId[] = [];
        let offset = 0;
        for (const part of parts) {
          if (offset >= prefix.length) break;
          contributors.push(part.entryId);
          offset += part.text.length + 2; // Two joining newlines before the next message.
        }
        const authority = capture.bindAuthority?.(capture.through, contributors, blobReference(content).sha256);
        if (!authority) {
          await options.requireDestination(receivingId);
          await options.transcripts.requireReadable(receivingId, sourceId);
        }
        const snapshot: ThreadSnapshot = { id: id(), receivingId, sourceId, through: capture.through, createdAt: now(), content: await put(content), truncated,
          ...(authority ? { authority } : {}) };
        if (authority) { await options.requireDestination(receivingId); await requireSnapshotSource(snapshot); }
        if (state.snapshots.some((item) => item.id === snapshot.id)) throw new Error("Duplicate snapshot ID");
        await commit({ ...state, snapshots: [...state.snapshots, snapshot] });
        await authorizeSnapshot(receivingId, snapshot.id);
        return releaseWithPolicies(revisions, () => clone(snapshot));
      });
    },
    readAuthorizedSnapshot(receivingId, snapshotId, budget) {
      return serialized(async () => {
        const snapshot = await authorizeSnapshot(receivingId, snapshotId);
        const revisions = await threadRevisions(receivingId, snapshot.sourceId);
        const text = await get(snapshot.content);
        await authorizeSnapshot(receivingId, snapshot.id);
        if (!fits(text, budgetFor(budget))) throw new Error("Immutable snapshot exceeds requested budget; use prepareForSend to truncate");
        return releaseWithPolicies(revisions, () => clone(snapshot));
      });
    },
    async storeGenerated(provided) {
      const input = clone(provided);
      const attachment = await serialized(async () => {
        await options.requireDestination(input.ownerId);
        if (!input.source.producer || !input.title || (input.source.copyId !== undefined && input.source.revision === undefined) ||
            (input.source.policyRevision !== undefined && (typeof input.source.policyRevision !== "string" || !input.source.policyRevision))) throw new Error("Generated attachments need producer, title and valid source revisions");
        if (!fits(input.text, maximum)) throw new Error("Generated attachment exceeds storage budget");
        const attachment: GeneratedAttachment = clone({ ...input, id: id() });
        if (state.generated.some((item) => item.attachment.id === attachment.id)) throw new Error("Duplicate generated attachment ID");
        if (input.source.copyId !== undefined) {
          const copy = await options.workspace.currentWorkingCopy(input.ownerId);
          if (copy.id !== input.source.copyId || copy.revision !== input.source.revision) throw new Error("Generated attachment is already obsolete");
        }
        const revision = (await options.policy.effective(input.ownerId)).revision;
        if (input.source.policyRevision !== undefined && input.source.policyRevision !== revision) throw new Error("Generated attachment source policy revision is obsolete");
        await options.requireGeneratedReadable(input.ownerId, attachment);
        if ((await options.policy.effective(input.ownerId)).revision !== revision) throw new Error("Policy changed during attachment generation");
        const { text, ...metadata } = attachment;
        await commit({ ...state, generated: [...state.generated, { attachment: metadata, content: await put(text), policyRevision: revision }] });
        return clone(attachment);
      });
      options.onGeneratedStored?.(clone(attachment));
      return attachment;
    },
    queueDraftReference(receivingId, reference) {
      const ref = clone(reference);
      return serialized(async () => {
        validateReference(ref);
        await resolveReferences(receivingId, "draft-authorization", [ref], { maxBytes: 0 });
        const existing = state.drafts.find((draft) => draft.receivingId === receivingId && hash(draft.reference) === hash(ref));
        if (existing) return clone(existing);
        if (state.drafts.filter((draft) => draft.receivingId === receivingId).length >= 128) throw new Error("Attachment draft queue is full");
        const draft: QueuedDraftReference = { id: id(), receivingId, reference: ref };
        if (state.drafts.some((item) => item.id === draft.id)) throw new Error("Duplicate draft ID");
        await commit({ ...state, drafts: [...state.drafts, draft] });
        return clone(draft);
      });
    },
    draftReferences(receivingId) {
      return serialized(async () => {
        await options.requireDestination(receivingId);
        return clone(state.drafts.filter((draft) => draft.receivingId === receivingId));
      });
    },
    removeDraftReference(receivingId, draftId) {
      return serialized(async () => {
        await options.requireDestination(receivingId);
        await commit({ ...state, drafts: state.drafts.filter((draft) => draft.receivingId !== receivingId || draft.id !== draftId) });
      });
    },
    consumeDraftReferences(receivingId, sendId, draftIds) {
      const ids = [...draftIds];
      return serialized(async () => {
        const send = state.sends.find((item) => item.receivingId === receivingId && item.sendId === sendId);
        if (!send?.piEntryId) throw new Error("Draft consumption requires an acknowledged Pi entry");
        for (const draft of state.drafts.filter((item) => item.receivingId === receivingId && ids.includes(item.id))) {
          if (!send.references.some((reference) => hash(reference) === hash(draft.reference))) throw new Error("Draft is not bound to this send");
        }
        const drafts = state.drafts.filter((draft) => draft.receivingId !== receivingId || !ids.includes(draft.id));
        if (drafts.length !== state.drafts.length) await commit({ ...state, drafts });
      });
    },
    prepareForSend(receivingId, sendId, references, budget, cancellation) {
      // Bind caller-owned inputs before the first await, including when another send holds the lock.
      const refs = clone(references);
      const limit = budgetFor(budget);
      return serialized(async () => {
        if (!sendId || refs.length > 128) throw new Error("Invalid attachment send ID/reference count");
        const request = hash({ references: refs, budget: limit });
        const existing = state.sends.find((item) => item.receivingId === receivingId && item.sendId === sendId);
        if (existing && existing.request !== request) throw new Error("Attachment send ID reused for different input");
        const originallyOmitted = new Set(existing?.fingerprints.flatMap((fingerprint, index) => fingerprint?.startsWith("unavailable:") ? [index] : []) ?? []);
        const resolved = await resolveReferences(receivingId, sendId, refs, limit, cancellation, existing);
        if (existing) {
          const omitted = new Set(resolved.skipped);
          for (let index = 0; index < refs.length; index++) {
            if (omitted.has(index) || existing.fingerprints[index] === resolved.fingerprints[index]) continue;
            if (!cancellation?.skipUnavailable) throw new Error("Prepared attachment source changed; start a new send");
            omitted.add(index);
          }
          const replay = await materialize(existing, omitted, resolved, cancellation);
          const visibleReferences = [...replay.visibleReferences];
          for (const index of omitted) {
            if (!originallyOmitted.has(index)) visibleReferences[index] += " (unavailable or changed on replay; omitted)";
          }
          const skipped = [...omitted].sort((a, b) => a - b);
          return clone({ ...replay, visibleReferences, ...(skipped.length ? { skipped } : {}),
            ...(resolved.skipReasons.length ? { skipReasons: resolved.skipReasons } : {}) });
        }
        const blocks: ResolvedAttachment[] = [];
        const visibleReferences = refs.map(visibleReference);
        const identity = { receivingId, sendId, request, references: refs };
        const indices = blockIndices(identity);
        for (const index of resolved.skipped) visibleReferences[index] += " (unavailable; omitted)";
        for (const block of resolved.blocks) {
          const index = indices.get(block.id)!;
          const fitted = fitBlock(block, blocks, limit);
          if (!fitted) { visibleReferences[index] += " (omitted: attachment budget)"; continue; }
          if (fitted !== block) visibleReferences[index] += " (truncated: attachment budget)";
          else if (block.truncated) visibleReferences[index] += " (truncated: source limit)";
          blocks.push(fitted);
        }
        cancellation?.signal?.throwIfAborted();
        const storedBlocks = await Promise.all(blocks.map(async ({ text, ...block }) => {
          const row = { ...block, content: await put(text) };
          if (block.reference.kind !== "thread") return row;
          const { snapshot } = (await resolved.threads.get(block.reference.snapshotId))!;
          return { ...row, threadBinding: threadBinding(identity, snapshot, row) };
        }));
        const record: SendRecord = { ...identity, budget: limit, blocks: storedBlocks, visibleReferences, fingerprints: resolved.fingerprints };
        await commit({ ...state, sends: [...state.sends, record] });
        const omitted = new Set(resolved.skipped);
        let persisted = record;
        const prepared = await materialize(record, omitted, resolved, cancellation, async () => {
          const removed = persisted.blocks.filter(block => omitted.has(indices.get(block.id)!));
          if (!removed.length) return;
          const labels = [...persisted.visibleReferences], fingerprints = [...persisted.fingerprints];
          for (const block of removed) {
            const index = indices.get(block.id)!;
            labels[index] = `${visibleReference(refs[index]!)} (unavailable; omitted)`;
            fingerprints[index] = resolved.skipReasons.some(item => item.index === index && item.reason === "legacy-prior-root")
              ? prunedLegacyOmission + hash(refs[index]) : `unavailable:pruned:${hash(refs[index])}`;
          }
          const next = { ...persisted, blocks: persisted.blocks.filter(block => !omitted.has(indices.get(block.id)!)), visibleReferences: labels, fingerprints };
          await commit({ ...state, sends: state.sends.map(item => item === persisted ? next : item) });
          persisted = next;
        });
        const skipped = [...omitted].sort((a, b) => a - b);
        return clone({ ...prepared, visibleReferences: persisted.visibleReferences, ...(skipped.length ? { skipped } : {}),
          ...(resolved.skipReasons.length ? { skipReasons: resolved.skipReasons } : {}) });
      });
    },
    acknowledgeSend(receivingId, sendId, piEntryId) {
      return serialized(async () => {
        if (!piEntryId) throw new Error("Pi entry ID is required");
        const record = state.sends.find((item) => item.receivingId === receivingId && item.sendId === sendId);
        if (!record) throw new Error("Cannot acknowledge an unprepared attachment send");
        if (record.piEntryId === piEntryId) return;
        if (record.piEntryId) throw new Error("Attachment send already acknowledged by another Pi entry");
        if (state.sends.some((item) => item.receivingId === receivingId && item.piEntryId === piEntryId)) throw new Error("Pi entry already acknowledges another attachment send");
        await commit({ ...state, sends: state.sends.map((item) => item === record ? { ...item, piEntryId } : item) });
      });
    },
    close() {
      closing ??= queue.then(async () => {
        closed = true;
        await backend.persistence.close?.();
      });
      return closing;
    },
  };
}
