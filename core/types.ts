export type AgentId = string;
export type RunId = string;
export type GroupId = string;
export type WorkspaceId = string;
export type RootId = string;
export type WorkingCopyId = string;
export type PublishTargetId = string;
export type PolicyRevision = string;
export type ProfileId = string;
export type ApprovalId = string;
export type RequestId = string;
export type JournalId = string;
export type SnapshotId = string;
export type AttachmentId = string;
export type InputId = string;
export type EntryId = string;
export type Revision = string;
export type Timestamp = string;
export type Unsubscribe = () => void;

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

/** Relative, POSIX path. Only the workspace broker resolves it to a host path. */
export interface FileIdentity {
  readonly workspaceId: WorkspaceId;
  readonly rootId: RootId;
  readonly path: string;
}

export interface ModelSelection {
  readonly provider: string;
  readonly id: string;
}

export type SessionReference = { readonly id: string; readonly file: string }
  | { readonly id: string; readonly file?: never; readonly kind: "memory" };

export function requireSessionFile(session: SessionReference): string {
  if (session.file === undefined) throw new Error("This session has no transcript.");
  return session.file;
}

export interface BlobReference {
  readonly id: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}

/** One-based inclusive lines. A missing endLine means through end of file. */
export interface LineRange {
  readonly startLine: number;
  readonly endLine?: number;
}

export interface Budget {
  readonly maxBytes: number;
  readonly maxTokens?: number;
}

export interface Cancellation {
  readonly signal?: AbortSignal;
}
