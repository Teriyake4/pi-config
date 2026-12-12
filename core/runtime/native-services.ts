import type { ChildDispatchFence } from "../sessions/child-controls.ts";
import type { ExtensionId } from "../pi/index.ts";
import type { ExtensionAPI, ExtensionContext, SessionStartEvent } from "@earendil-works/pi-coding-agent";
import type { HarnessEvents, HarnessRuntime, HarnessServices } from "./index.ts";
import type { EventSource } from "../events.ts";
import { createTranscriptIndex } from "../sessions/transcripts.ts";
import type { AgentRecord, AgentRunner, InputMessage, InputReceipt, ManagedScope, RunnerRegistry } from "../sessions/index.ts";
import type { PublishTransaction } from "../workspace/index.ts";
import type { HarnessToolResult } from "../tools/index.ts";
import type { Cancellation } from "../types.ts";
import type { TranscriptSource } from "../sessions/transcripts.ts";

/** Pi owns the root, credentials, settings and transcript. No AgentSession construction here. */
export interface NativeSessionBinding {
  readonly id: string;
  readonly file: string | undefined;
  readonly rootAgentId: string;
  readonly cwd: string;
}
export interface NativeHistoryPort {
  /** Native Pi's read-only manager, including getBranch/buildSessionProjection; never replace it. */
  readonly sessionManager: ExtensionContext["sessionManager"];
  appendMetadata(type: string, data: unknown): void;
}
export interface NativeHostPorts {
  readonly pi: ExtensionAPI;
  readonly context: ExtensionContext;
  readonly binding: NativeSessionBinding;
  readonly history: NativeHistoryPort;
  /** Coordinator-issued snapshot; absent means no feature adapters are opted in. */
  readonly featureIds?: readonly ExtensionId[];
  readonly attachmentInputRegistered?: boolean;
  readonly reason: SessionStartEvent["reason"];
  readonly signal: AbortSignal;
  /** Synchronously revokes this generation's routes; disposal remains owned by lifecycle teardown. */
  invalidate(error: Error): void;
}
/** Existing runner/transcript contracts, not a second supervisor or tool registry. */
export interface NativeServiceAdapters {
  readonly root: AgentRunner;
  readonly children: RunnerRegistry;
  readonly transcripts: TranscriptSource;
}
export interface NativeServiceLifetime {
  readonly runtime: HarnessRuntime;
  /** Cancels commands, workers and approvals and releases stores; never closes native Pi. */
  dispose(): Promise<void>;
}
export type NativeServiceFactory = (host: NativeHostPorts) => Promise<NativeServiceLifetime>;

export interface NativeRetryUIRequest extends Omit<NativeRestrictionRetry, "restriction"> {
  readonly restriction?: NativeRestrictionRetry["restriction"];
  readonly cause?: { readonly kind: "command-failed-unverified" | "backend-unavailable" | "backend-setup-failed" | "verified-restriction"; readonly detail: string };
  readonly command: string;
  readonly cwd: string;
  readonly reason: string;
  readonly proposalFingerprint?: string;
}
/** Suggested scope only; the parent authority validates it and the root user decides. */
export interface NativeRetryProposal {
  readonly paths?: readonly { readonly path: string; readonly access: "read" | "write" }[];
  readonly hosts?: readonly string[];
}
/** Actual parent-owned authority methods, not an identifier accepted from model JSON. */
export interface NativeSandboxPorts {
  /** Only advertise true when retry forwards the proposal to its bound authority. */
  readonly supportsScopeProposals?: true;
  bindRoot(ui: { requestRetry(request: NativeRetryUIRequest, signal: AbortSignal): Promise<NativeRetryDecision> }, signal: AbortSignal): () => void;
  retry(agentId: string, invocationId: string, reason: string, signal?: AbortSignal, proposal?: NativeRetryProposal): Promise<HarnessToolResult>;
  assertRouteAllowed(agentId: string, toolId: string, nested: boolean): Promise<void>;
}
export interface NativeRuntimePorts {
  readonly apiVersion: 1;
  readonly rootAgentId: string;
  readonly signal: AbortSignal;
  refreshProfile(agentId: string): Promise<AgentRecord>;
  /** Root-only dispatch fence for the current installed profile. */
  profileSignal?(): AbortSignal;
  /** Pi loadout, distinct from the broker's policy tool IDs. */
  visibleToolIds?(policy: import("../policy/index.ts").PolicySnapshot): readonly string[];
  /** Only supplied to persistent native TUI roots with tool-profiles. */
  readonly externalTools?: {
    inventory(): readonly import("../pi/native-tools.ts").NativeExternalTool[];
    visibleNames(policy: import("../policy/index.ts").PolicySnapshot): readonly string[];
    /** True for an admitted external call, false for other routes, throws for a denied external call. */
    admit(name: string, nested: boolean, context: ExtensionContext): Promise<boolean>;
  };
  readonly profiles?: {
    last(): Promise<string | undefined>;
    pending(): Promise<import("../profiles/preference.ts").NativeProfilePending>;
    save(pending: import("../profiles/preference.ts").NativeProfilePending, explicitId?: string): Promise<void>;
    readonly startupNotice?: string;
  };
  recover(agentId: string, journalId: string): Promise<PublishTransaction>;
  readonly sandbox: NativeSandboxPorts;
  readLiveChildText?(agentId: string, runId: string): Promise<string | undefined>;
  /** The signal cancels dispatch before admission; it does not stop admitted runs. */
  sendChildInput?(id: string, input: InputMessage, fence: ChildDispatchFence, cancellation?: Cancellation): Promise<InputReceipt>;
  /** Launch switch for user-initiated context Fetch only (on by default; PI_CONTEXT_FETCH=0 opts out); never shell egress.
   * Sole network gate for Fetch and stored `context-fetch` reuse; command networking never bypasses it.
   * True only for the live, trusted, session-bound native TUI root with context attachments registered. */
  contextFetchAllowed?(): boolean;
}

export interface NativeServiceInputs {
  readonly native?: NativeRuntimePorts;
  readonly services: Omit<HarnessServices, "runners" | "transcripts">;
  readonly scope: ManagedScope;
  readonly events: EventSource<HarnessEvents>;
  readonly adapters: NativeServiceAdapters;
  readonly canReadTranscript: (receivingId: string, sourceId: string) => Promise<boolean>;
}

/** Assemble the EXISTING runtime API without creating a host, UI, auth store or root session. */
export function assembleNativeRuntime(host: NativeHostPorts, inputs: NativeServiceInputs): HarnessRuntime {
  const { scope, adapters } = inputs;
  if (scope.agentId !== host.binding.rootAgentId || scope.rootAgentId !== host.binding.rootAgentId || adapters.root.agentId !== scope.agentId) {
    throw new Error("Native root runner/scope binding mismatch.");
  }
  const children = adapters.children;
  const runners: RunnerRegistry = {
    for: (id) => id === scope.agentId ? adapters.root : children.for(id),
    startChild: (launch, cancellation) => {
      if (launch.agent.id === scope.agentId || launch.scope.rootAgentId !== scope.rootAgentId) throw new Error("Invalid native child ownership.");
      return children.startChild(launch, cancellation);
    },
    openExistingSession: (id, cancellation) => {
      if (id === scope.agentId) throw new Error("Native root is already owned by Pi.");
      return children.openExistingSession(id, cancellation);
    },
    ...(children.openControlledDescendant ? { async openControlledDescendant(id: string, cancellation?: import("../types.ts").Cancellation) {
      host.signal.throwIfAborted();
      if (id === scope.agentId) throw new Error("Native root is already owned by Pi.");
      return children.openControlledDescendant!(id, cancellation);
    } } : {}),
    closeAll: () => children.closeAll(),
  };
  return { ...inputs.services, apiVersion: 1, scope, events: inputs.events, runners, ...(inputs.native ? { native: inputs.native } : {}),
    transcripts: createTranscriptIndex({ source: adapters.transcripts, canRead: inputs.canReadTranscript }) };
}

/** Backend-independent escalation contract. Sandbox implementer supplies execution and root UI mediation. */
export interface NativeRestrictionRetry {
  readonly requestId: string;
  readonly agentId: string;
  readonly policyRevision: string;
  readonly operationFingerprint: string;
  readonly restriction: { readonly backend: "seatbelt" | "bubblewrap"; readonly evidence: string };
  readonly requested: { readonly paths: readonly { readonly path: string; readonly access: "read" | "write" }[]; readonly hosts: readonly string[] };
}
export type NativeRetryDecision =
  | { readonly kind: "deny" }
  | { readonly kind: "allow-once"; readonly reason: string; readonly paths: NativeRestrictionRetry["requested"]["paths"]; readonly hosts: readonly string[] }
  | { readonly kind: "full-unsandboxed-once"; readonly reason: string };
export interface NativeRootApprovalPort {
  /** Root USER gesture only; unavailable UI denies. Bind decision to request/fingerprint/revision,
   * consume once, revalidate before retry; never expose a resolver to a model/child tool. */
  requestRetry(request: NativeRestrictionRetry, signal: AbortSignal): Promise<NativeRetryDecision>;
}

/** Host-independent ownership wrapper. The preparer composes existing services, not composeManaged. */
export function createNativeServiceFactory(prepare: NativeServiceFactory): NativeServiceFactory {
  return async (host) => {
    const lifetime = await prepare(host);
    let closing: Promise<void> | undefined;
    const dispose = () => closing ??= Promise.resolve().then(() => lifetime.dispose());
    const scope = lifetime.runtime.scope;
    if (host.signal.aborted || scope.agentId !== host.binding.rootAgentId || scope.rootAgentId !== host.binding.rootAgentId) {
      await dispose();
      throw new Error("Native service preparation cancelled or root binding mismatch.");
    }
    return { runtime: lifetime.runtime, dispose };
  };
}
