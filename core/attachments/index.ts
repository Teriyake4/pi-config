import type {
  AgentId, AttachmentId, BlobReference, Budget, Cancellation, EntryId, FileIdentity,
  LineRange, SnapshotId, Timestamp, WorkingCopyId,
} from "../types.ts";

export type DraftReference =
  | { readonly kind: "file"; readonly file: FileIdentity; readonly copyId: WorkingCopyId; readonly range?: LineRange }
  | { readonly kind: "directory"; readonly file: FileIdentity; readonly copyId: WorkingCopyId }
  | { readonly kind: "skill"; readonly name: string }
  | { readonly kind: "thread"; readonly snapshotId: SnapshotId }
  | { readonly kind: "generated"; readonly attachmentId: AttachmentId };

export interface ThreadSnapshotAuthority {
  readonly kind: "native-prior-root-v3";
  readonly contributors: readonly EntryId[];
  readonly fingerprint: string;
}

export interface ThreadSnapshot {
  readonly id: SnapshotId;
  readonly receivingId: AgentId;
  readonly sourceId: AgentId;
  readonly through: EntryId;
  readonly createdAt: Timestamp;
  readonly content: BlobReference;
  readonly truncated: boolean;
  readonly authority?: ThreadSnapshotAuthority;
}

/** Typed signal for an unavailable referenced source; safe for skipUnavailable handling. */
export class UnavailableAttachmentReferenceError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "UnavailableAttachmentReferenceError";
  }
}

export interface GeneratedAttachment {
  readonly id: AttachmentId;
  readonly ownerId: AgentId;
  readonly title: string;
  readonly text: string;
  readonly source: { readonly producer: string; readonly copyId?: WorkingCopyId; readonly revision?: string; readonly policyRevision?: string };
  readonly tokenCount?: number;
  readonly estimated?: boolean;
}

export interface ResolvedAttachment {
  readonly id: AttachmentId;
  readonly reference: DraftReference;
  readonly provenance: string;
  readonly text: string;
  readonly truncated: boolean;
}

export type AttachmentSkipReason = "legacy-prior-root";

export interface AttachmentPreparationOptions extends Cancellation {
  readonly skipUnavailable?: boolean;
  /** Native history replay may omit outdated prior-root snapshots without skipping other failures. */
  readonly skipLegacyPriorRoots?: boolean;
}

export interface PreparedAttachments {
  readonly sendId: string;
  readonly receivingId: AgentId;
  readonly blocks: readonly ResolvedAttachment[];
  readonly visibleReferences: readonly string[];
  readonly skipped?: readonly number[];
  readonly skipReasons?: readonly { readonly index: number; readonly reason: AttachmentSkipReason }[];
}

export interface QueuedDraftReference {
  readonly id: string;
  readonly receivingId: AgentId;
  readonly reference: DraftReference;
}

/** Shared hooks for composer and generated context. No imports from feature extensions. */
export interface AttachmentService {
  captureThread(receivingId: AgentId, sourceId: AgentId, budget: Budget, through?: EntryId): Promise<ThreadSnapshot>;
  readAuthorizedSnapshot(receivingId: AgentId, snapshotId: SnapshotId, budget: Budget): Promise<ThreadSnapshot>;
  storeGenerated(input: Omit<GeneratedAttachment, "id">): Promise<GeneratedAttachment>;
  /** Optional for older adapters; the concrete context-attachments service implements all four hooks. */
  queueDraftReference?(receivingId: AgentId, reference: DraftReference): Promise<QueuedDraftReference>;
  draftReferences?(receivingId: AgentId): Promise<readonly QueuedDraftReference[]>;
  removeDraftReference?(receivingId: AgentId, draftId: string): Promise<void>;
  /** Consumes only references bound to an acknowledged send; idempotent after reconciliation. */
  consumeDraftReferences?(receivingId: AgentId, sendId: string, draftIds: readonly string[]): Promise<void>;
  /** Reauthorizes all sources/destinations at send time and bounds the aggregate payload. */
  prepareForSend(receivingId: AgentId, sendId: string, references: readonly DraftReference[], budget: Budget, cancellation?: AttachmentPreparationOptions): Promise<PreparedAttachments>;
  /** Idempotent send ledger; the Pi adapter reconciles this key against the receiving entry. */
  acknowledgeSend(receivingId: AgentId, sendId: string, piEntryId: EntryId): Promise<void>;
}

export interface TokenCounter {
  readonly estimated: boolean;
  count(text: string): number;
}

/** A future native helper can implement these JSON-shaped request/response records. */
export interface SymbolIndexer {
  index(input: { path: string; language: string; source: string; fingerprint: string }): Promise<{
    supported: boolean;
    symbols: readonly { name: string; signature: string; startLine: number; endLine: number }[];
  }>;
}
