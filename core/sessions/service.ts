import type { TransactionalStore } from "../store/index.ts";
import type { JsonObject } from "../types.ts";
import { createApprovalService, initializeApprovalMetadata } from "./approvals.ts";
import type { ApprovalAuthority, ApprovalOptions } from "./approvals.ts";
import { openMetadataStore } from "./metadata.ts";
import type { MetadataOptions } from "./metadata.ts";
import { createSessionSupervisor, initializeSessionMetadata } from "./supervisor.ts";
import type { ConcreteSessionSupervisor, SupervisorOptions } from "./supervisor.ts";
import { createTranscriptIndex } from "./transcripts.ts";
import type { TranscriptOptions } from "./transcripts.ts";
import type { AgentRecord, TranscriptIndex } from "./index.ts";

export { createApprovalService } from "./approvals.ts";
export type { ApprovalAuthority, ApprovalOptions } from "./approvals.ts";
export { openMetadataStore } from "./metadata.ts";
export type { MetadataOptions } from "./metadata.ts";
export { createSessionSupervisor } from "./supervisor.ts";
export type { ChildPreparation, ChildResources, ConcreteSessionSupervisor, SupervisorOptions } from "./supervisor.ts";
export { createTranscriptIndex } from "./transcripts.ts";
export type { TranscriptBlock, TranscriptEntry, TranscriptOptions, TranscriptSource } from "./transcripts.ts";

export interface SessionServicesOptions extends MetadataOptions,
  Omit<SupervisorOptions, "store" | "cancelApprovals">,
  Pick<ApprovalOptions, "authorizeActor" | "currentPolicyRevision" | "policyRevisionIn" | "childRuns"> {
  readonly transcript: TranscriptOptions;
  /** Default true. Open only once per broker, never once per child RPC connection. */
  readonly recoverOnOpen?: boolean;
}
export interface SessionServices {
  readonly store: TransactionalStore<JsonObject>;
  readonly sessions: ConcreteSessionSupervisor;
  readonly approvals: ApprovalAuthority;
  readonly transcripts: TranscriptIndex;
  readonly recovered: readonly AgentRecord[];
  /** Cancels pending/unconsumed approvals. Closes only a store created by this factory. */
  close(): Promise<void>;
}

export async function createSessionServices(options: SessionServicesOptions): Promise<SessionServices> {
  const store = await openMetadataStore(options);
  const shared = { ...options, store };
  const approvals = createApprovalService(shared);
  const sessions = createSessionSupervisor({ ...shared, cancelApprovals: (agentId) => approvals.cancelPendingFor(agentId) });
  const transcripts = createTranscriptIndex(options.transcript);
  let recovered: readonly AgentRecord[] = [];
  try {
    await store.transaction((draft) => { initializeApprovalMetadata(draft); initializeSessionMetadata(draft); });
    if (options.recoverOnOpen !== false) {
      await approvals.recoverAfterRestart();
      recovered = await sessions.recoverAfterRestart();
    }
  } catch (error) {
    if (!options.store) await store.close();
    throw error;
  }
  let closePromise: Promise<void> | undefined;
  return {
    store, sessions, approvals, transcripts, recovered,
    close() {
      closePromise ??= (async () => {
        try { await approvals.close(); } finally { if (!options.store) await store.close(); }
      })();
      return closePromise;
    },
  };
}
