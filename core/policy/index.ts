import type {
  AgentId, ApprovalId, Cancellation, FileIdentity, JsonObject, PolicyRevision,
  ProfileId, RequestId, RootId, Timestamp, WorkingCopyId,
} from "../types.ts";

export const OPERATION_KINDS = ["read", "list", "search", "write", "command", "command-network", "publish", "thread-read", "delegate"] as const;
export type OperationKind = typeof OPERATION_KINDS[number];
export type NetworkPolicy = "off" | "approved";

export type TargetReference =
  | { readonly kind: "file"; readonly file: FileIdentity; readonly copyId: WorkingCopyId; readonly area: "staged" | "publish" }
  // Directory geometry shared by shell and delegation; only the operation grants authority.
  | { readonly kind: "command"; readonly copyId: WorkingCopyId; readonly cwd: FileIdentity }
  | { readonly kind: "thread"; readonly sourceAgentId: AgentId; readonly through?: string };

/** Includes a fingerprint of canonical identity, symlink resolution and destination version. */
export interface ResolvedTarget {
  readonly reference: TargetReference;
  readonly fingerprint: string;
  readonly canonicalPaths: readonly string[];
}

export interface OperationRequest {
  readonly id: RequestId;
  readonly agentId: AgentId;
  readonly operation: OperationKind;
  readonly toolId: string;
  readonly target: TargetReference;
  /** All execution-relevant parameters; changing them invalidates approval. */
  readonly parameters: JsonObject;
}

export interface RootRule {
  readonly rootId: RootId;
  readonly relativePrefix: string;
  readonly effect: "allow" | "prompt" | "deny";
}

export interface ToolProfile {
  readonly schemaVersion: 1;
  readonly id: ProfileId;
  readonly name: string;
  readonly tools: readonly string[];
  readonly read: readonly RootRule[];
  readonly write: readonly RootRule[];
  readonly command: "allow" | "prompt" | "deny";
  readonly commandNetwork: NetworkPolicy;
}

export interface PolicySnapshot {
  readonly schemaVersion: 1;
  readonly agentId: AgentId;
  readonly revision: PolicyRevision;
  readonly profileId: ProfileId;
  readonly toolIds: readonly string[];
  readonly read: readonly RootRule[];
  readonly write: readonly RootRule[];
  readonly command: "allow" | "prompt" | "deny";
  readonly commandNetwork: NetworkPolicy;
  readonly parentCeilingRevision?: PolicyRevision;
}

export type PolicyDecision =
  | { readonly outcome: "allow" }
  | { readonly outcome: "prompt"; readonly reason: string }
  | { readonly outcome: "deny"; readonly reason: string };

export interface ApprovalBinding {
  readonly requestId: RequestId;
  readonly agentId: AgentId;
  readonly operation: OperationKind;
  readonly operationFingerprint: string;
  readonly targetFingerprint: string;
  readonly policyRevision: PolicyRevision;
}

export interface ApprovalGrant {
  readonly id: ApprovalId;
  readonly binding: ApprovalBinding;
  readonly approvedAt: Timestamp;
}

/** Broker-issued result, not a user-supplied proof. Revalidate immediately before side effects. */
export interface AuthorizedOperation {
  readonly request: OperationRequest;
  readonly target: ResolvedTarget;
  readonly policyRevision: PolicyRevision;
  readonly approvalId?: ApprovalId;
}

export interface PolicyRevisionFence {
  readonly agentId: AgentId;
  readonly revision: PolicyRevision;
}

export interface PolicyService {
  effective(agentId: AgentId): Promise<PolicySnapshot>;
  /** Broker-local admission under the install lock. Commit synchronously without hooks, observers or further locks. */
  withCurrentRevisions?(expected: readonly PolicyRevisionFence[], commit: () => undefined): Promise<void>;
  resolve(input: { agentId: AgentId; selected: ToolProfile; workspace: PolicySnapshot; parentCeiling?: PolicySnapshot }): Promise<PolicySnapshot>;
  install(agentId: AgentId, snapshot: PolicySnapshot): Promise<void>;
  evaluate(request: OperationRequest, target: ResolvedTarget, snapshot: PolicySnapshot): Promise<PolicyDecision>;
  bindApproval(request: OperationRequest, target: ResolvedTarget, snapshot: PolicySnapshot): ApprovalBinding;
  /** Atomically consumes a durable, single-use grant; rejects changed parameters/target/revision. */
  consumeApprovalOrReject(grant: ApprovalGrant, request: OperationRequest, target: ResolvedTarget, snapshot: PolicySnapshot): Promise<AuthorizedOperation>;
  authorize(request: OperationRequest, cancellation?: Cancellation): Promise<AuthorizedOperation>;
  /** Validate and spend an in-memory delegation proof immediately before dispatch. Absent support denies delegation. */
  consumeDelegationProof?(authorization: AuthorizedOperation, cancellation?: Cancellation, ancestorFence?: { agentId: AgentId; revision: PolicyRevision }): Promise<void>;
}
