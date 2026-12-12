import type { AttachmentService } from "../attachments/index.ts";
import type { EventSource } from "../events.ts";
import type { PolicyService, PolicySnapshot } from "../policy/index.ts";
import type {
  AgentGroup, AgentRecord, ApprovalResolution, ApprovalService, InputReceipt, ManagedScope,
  PendingApproval, RunnerRegistry, RunOutcome, SessionSupervisor, TranscriptIndex,
} from "../sessions/index.ts";
import type { ToolRegistry } from "../tools/index.ts";
import type { AgentId, InputId, Revision, WorkingCopyId } from "../types.ts";
import type { CommandBackend, PublishJournal } from "../workspace/index.ts";
import type { WorkspaceService } from "../workspace/index.ts";
import type { NativeRuntimePorts } from "./native-services.ts";

/**
 * Ephemeral, display-only counters for one exact controlled child run. Never persisted;
 * reset for every accepted run. Carries no output, thinking, tool arguments or results.
 */
export interface ChildRunMetrics {
  readonly agentId: string;
  readonly runId: string;
  /** Host clock (ms) when this run was accepted by the controlled child. */
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly toolUses: number;
  /** Sum of provider-reported `usage.totalTokens` over this run's assistant messages. */
  readonly tokens: number;
  readonly activity: "thinking" | "writing" | "tool" | "idle";
  /** Registered tool name only (sanitized), present while `activity` is "tool". */
  readonly toolName?: string;
}

export interface HarnessEvents {
  "child.live.changed": { agentId: string; runId: string };
  "child.metrics.changed": ChildRunMetrics;
  "agent.changed": AgentRecord;
  "group.created": AgentGroup;
  "run.settled": RunOutcome;
  "approval.requested": PendingApproval;
  "approval.resolved": ApprovalResolution;
  "policy.changed": PolicySnapshot;
  "input.accepted": InputReceipt;
  "input.changed": { readonly agentId: AgentId; readonly inputId: InputId; readonly state: "delivered" | "cancelled" };
  "draft.restored": { readonly agentId: AgentId };
  "workspace.changed": { readonly agentId: AgentId; readonly copyId: WorkingCopyId; readonly revision: Revision };
  "transcript.changed": { readonly agentId: AgentId; readonly through: string };
}

export interface HarnessServices {
  readonly workspace: WorkspaceService;
  readonly policy: PolicyService;
  readonly sessions: SessionSupervisor;
  readonly approvals: ApprovalService;
  readonly runners: RunnerRegistry;
  readonly transcripts: TranscriptIndex;
  readonly attachments: AttachmentService;
  readonly tools: ToolRegistry;
  readonly commands: CommandBackend;
  readonly journal: PublishJournal;
}

/** Available only in a managed extension's register(pi, runtime) closure. */
export interface HarnessRuntime extends HarnessServices {
  readonly apiVersion: 1;
  readonly scope: ManagedScope;
  readonly events: EventSource<HarnessEvents>;
  /** Trusted, non-serializable lifetime ports. Shared by object, never a module-global lookup. */
  readonly native?: NativeRuntimePorts;
}

export interface RuntimeLifetime {
  readonly services: HarnessServices;
  readonly events: EventSource<HarnessEvents>;
  /** Releases broker/store resources; must be idempotent. Host closes runners first. */
  dispose(): Promise<void>;
}
export { createChildContext, requireCachedChildCopy, ChildContextError } from "./child-context.ts";
export type { ChildContextPorts, ParentVisibleText, InheritedVisibleEntry } from "./child-context.ts";
