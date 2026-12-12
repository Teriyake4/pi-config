import { randomUUID } from "node:crypto";
import { ContractError } from "../errors.ts";
import { fingerprintJson } from "../policy/bindings.ts";
import type { ApprovalBinding, ApprovalGrant } from "../policy/index.ts";
import type { TransactionalStore } from "../store/index.ts";
import type { AgentId, JsonObject, PolicyRevision, RunId } from "../types.ts";
import type { ApprovalResolution, ApprovalService, PendingApproval } from "./index.ts";
import { emit, namespace, nonempty, object } from "./metadata.ts";
import type { BackendEvents } from "./metadata.ts";

interface ApprovalRow {
  pending: PendingApproval;
  status: "pending" | "approved" | "denied" | "cancelled" | "stale" | "consumed";
  resolution?: ApprovalResolution;
  grant?: ApprovalGrant;
}
interface ApprovalState { schemaVersion: 1; rows: ApprovalRow[] }

export interface ApprovalAuthority extends ApprovalService {
  /** Trusted broker-only port. Never expose it as a model tool or worker RPC. */
  consumeGrant(grant: ApprovalGrant, expected: ApprovalBinding, check?: (document: JsonObject) => void): Promise<void>;
  cancelApproval(approvalId: string): Promise<void>;
  recoverAfterRestart(): Promise<void>;
  close(): Promise<void>;
}

export interface ApprovalOptions extends BackendEvents {
  readonly store: TransactionalStore<JsonObject>;
  readonly authorizeActor: (actorId: AgentId, approval: PendingApproval) => Promise<boolean>;
  readonly currentPolicyRevision: (agentId: AgentId) => Promise<PolicyRevision>;
  /** When policy shares this store, read its authoritative revision from the locked draft. */
  readonly policyRevisionIn?: (document: JsonObject, agentId: AgentId) => PolicyRevision | undefined;
  /** Trusted same-store authority. Non-root requests must belong to a live child of this root. */
  readonly childRuns?: {
    readonly rootId: AgentId;
    readonly activeRunIn: (document: JsonObject, childId: AgentId) => RunId | undefined;
  };
  readonly now?: () => string;
}

export function validateBinding(value: unknown): asserts value is ApprovalBinding {
  if (!object(value) || ["requestId", "agentId", "operationFingerprint", "targetFingerprint", "policyRevision"].some((key) => !nonempty(value[key])) ||
    !["read", "list", "search", "write", "command", "command-network", "publish", "thread-read", "delegate"].includes(String(value.operation))) {
    throw new ContractError("Invalid approval binding.");
  }
}

function state(document: JsonObject): ApprovalState {
  return namespace(document, "approvals", () => ({ schemaVersion: 1 as const, rows: [] }), (value) => {
    if (!object(value) || value.schemaVersion !== 1 || !Array.isArray(value.rows)) throw new ContractError("Invalid approval metadata schema.");
    const ids = new Set<string>();
    for (const row of value.rows as unknown[]) {
      if (!object(row) || !object(row.pending) || !nonempty(row.pending.id) || ids.has(row.pending.id) || row.pending.status !== "pending" ||
        !nonempty(row.pending.createdAt) || typeof row.pending.description !== "string" ||
        (row.pending.childRunId !== undefined && !nonempty(row.pending.childRunId)) ||
        !["pending", "approved", "denied", "cancelled", "stale", "consumed"].includes(String(row.status))) throw new ContractError("Corrupt approval record.");
      validateBinding(row.pending.binding);
      if (row.status !== "pending" && (!object(row.resolution) || row.resolution.id !== row.pending.id || !nonempty(row.resolution.resolvedAt) ||
        row.resolution.outcome !== (row.status === "consumed" ? "approved" : row.status))) throw new ContractError("Corrupt approval resolution.");
      if ((row.status === "approved" || row.status === "consumed") && (!object(row.grant) || row.grant.id !== row.pending.id ||
        fingerprintJson(row.grant.binding) !== fingerprintJson(row.pending.binding) || !nonempty(row.grant.approvedAt))) throw new ContractError("Corrupt approval grant.");
      ids.add(row.pending.id);
    }
  });
}

export function initializeApprovalMetadata(document: JsonObject): void { state(document); }

export function createApprovalService(options: ApprovalOptions): ApprovalAuthority {
  const now = options.now ?? (() => new Date().toISOString());
  const waiters = new Map<string, { resolve: (grant: ApprovalGrant) => void; reject: (error: Error) => void }>();
  let closed = false;
  let closePromise: Promise<void> | undefined;
  const childRuns = options.childRuns;
  const requiresChildRun = (agentId: AgentId): boolean => childRuns !== undefined && agentId !== childRuns.rootId;
  const unavailableRun = () => new ContractError("The selected child run is no longer available for approval.");
  const requireCurrentRun = (document: JsonObject, agentId: AgentId, runId: RunId | undefined): void => {
    if (runId === undefined || childRuns?.activeRunIn(document, agentId) !== runId) throw unavailableRun();
  };
  const finish = (row: ApprovalRow): void => {
    const waiter = waiters.get(row.pending.id);
    if (row.status !== "pending" && waiter) {
      waiters.delete(row.pending.id);
      if (row.status === "approved" && row.grant) waiter.resolve(structuredClone(row.grant));
      else waiter.reject(new ContractError(`Approval ${row.pending.id} ${row.status}.`));
    }
    if (row.resolution) emit(options, "approval.resolved", row.resolution);
  };
  const invalidate = async (matches: (row: ApprovalRow) => boolean, outcome: "cancelled" | "stale"): Promise<void> => {
    const { result } = await options.store.transaction((draft) => {
      const changed: ApprovalRow[] = [];
      for (const row of state(draft).rows) if ((row.status === "pending" || row.status === "approved") && matches(row)) {
        row.status = outcome;
        row.resolution = { id: row.pending.id, outcome, resolvedAt: now() };
        changed.push(structuredClone(row));
      }
      return changed;
    });
    result.forEach(finish);
  };
  return {
    async request(input, description, cancellation) {
      const binding = structuredClone(input);
      if (closed) throw new ContractError("Approval service is closed.");
      validateBinding(binding);
      cancellation?.signal?.throwIfAborted();
      let childRunId: RunId | undefined;
      if (requiresChildRun(binding.agentId)) {
        childRunId = childRuns!.activeRunIn((await options.store.read()).value, binding.agentId);
        if (childRunId === undefined) throw unavailableRun();
      }
      if (await options.currentPolicyRevision(binding.agentId) !== binding.policyRevision) throw new ContractError("Approval policy revision is stale.");
      const pending: PendingApproval = { id: randomUUID(), binding: structuredClone(binding), description, createdAt: now(), status: "pending",
        ...(childRunId === undefined ? {} : { childRunId }) };
      const completion = new Promise<ApprovalGrant>((resolve, reject) => { waiters.set(pending.id, { resolve, reject }); });
      // Durable writes and synchronous observers may settle before request() returns its promise.
      void completion.catch(() => {});
      const cancel = (): void => { void invalidate((row) => row.pending.id === pending.id, "cancelled").catch((error: unknown) => {
        waiters.get(pending.id)?.reject(error instanceof Error ? error : new Error(String(error)));
        waiters.delete(pending.id);
      }); };
      try {
        await options.store.transaction((draft) => {
          if (childRunId !== undefined) requireCurrentRun(draft, binding.agentId, childRunId);
          const rows = state(draft).rows;
          if (rows.some((row) => row.pending.binding.agentId === binding.agentId && row.pending.binding.requestId === binding.requestId)) {
            throw new ContractError("Approval request ID has already been used.");
          }
          rows.push({ pending, status: "pending" });
        });
        cancellation?.signal?.addEventListener("abort", cancel, { once: true });
        if (closed || cancellation?.signal?.aborted) await invalidate((row) => row.pending.id === pending.id, "cancelled");
        else if (await options.currentPolicyRevision(binding.agentId) !== binding.policyRevision) await invalidate((row) => row.pending.id === pending.id, "stale");
        else if (waiters.has(pending.id)) {
          if (childRunId !== undefined) requireCurrentRun((await options.store.read()).value, binding.agentId, childRunId);
          if (closed || cancellation?.signal?.aborted) await invalidate((row) => row.pending.id === pending.id, "cancelled");
          else if (waiters.has(pending.id)) emit(options, "approval.requested", pending);
        }
        return await completion;
      } catch (error) {
        await invalidate((row) => row.pending.id === pending.id, "cancelled").catch(() => {});
        throw error;
      } finally {
        cancellation?.signal?.removeEventListener("abort", cancel);
        waiters.delete(pending.id);
      }
    },
    async pendingFor(agentId) {
      return state((await options.store.read()).value).rows.filter((row) => row.status === "pending" && (agentId === undefined || row.pending.binding.agentId === agentId))
        .map((row) => structuredClone(row.pending));
    },
    async resolve(actorId, approvalId, input, decision, resolutionOptions) {
      const { signal, expectedRunId } = resolutionOptions ?? {};
      const requireOpen = () => {
        signal?.throwIfAborted();
        if (closed) throw new ContractError("Approval service is closed.");
      };
      requireOpen();
      const expected = structuredClone(input);
      if (decision !== "approve" && decision !== "deny") throw new ContractError("Invalid approval decision.");
      validateBinding(expected);
      const expectedBinding = fingerprintJson(expected);
      const existing = state((await options.store.read()).value).rows.find((row) => row.pending.id === approvalId);
      requireOpen();
      if (!existing) throw new ContractError("Unknown approval.");
      const authorized = await options.authorizeActor(actorId, structuredClone(existing.pending));
      requireOpen();
      if (!authorized) throw new ContractError("Actor cannot resolve this approval.");
      if (fingerprintJson(existing.pending.binding) !== expectedBinding) throw new ContractError("Expected approval binding does not match.");
      const revision = await options.currentPolicyRevision(existing.pending.binding.agentId);
      requireOpen();
      const { result } = await options.store.transaction((draft) => {
        requireOpen();
        const row = state(draft).rows.find((item) => item.pending.id === approvalId);
        if (!row || row.status !== "pending") throw new ContractError("Approval is no longer pending.");
        if (fingerprintJson(row.pending.binding) !== expectedBinding) throw new ContractError("Expected approval binding does not match.");
        const { binding: { agentId }, childRunId } = row.pending;
        if (expectedRunId !== undefined && expectedRunId !== childRunId) throw unavailableRun();
        if (childRunId !== undefined || requiresChildRun(agentId)) {
          if (actorId !== childRuns?.rootId) throw unavailableRun();
          requireCurrentRun(draft, agentId, childRunId);
        }
        const current = options.policyRevisionIn ? options.policyRevisionIn(draft, row.pending.binding.agentId) : revision;
        const stale = revision !== row.pending.binding.policyRevision || current !== row.pending.binding.policyRevision;
        const outcome = stale ? "stale" : decision === "approve" ? "approved" : "denied";
        const resolvedAt = now();
        requireOpen();
        row.status = outcome;
        row.resolution = { id: approvalId, outcome, resolvedAt };
        if (outcome === "approved") row.grant = { id: approvalId, binding: structuredClone(row.pending.binding), approvedAt: resolvedAt };
        return structuredClone(row);
      });
      finish(result);
      return result.resolution!;
    },
    async consumeGrant(input, binding, check) {
      const grant = structuredClone(input);
      const expected = structuredClone(binding);
      if (closed) throw new ContractError("Approval service is closed.");
      await options.store.transaction((draft) => {
        check?.(draft);
        const row = state(draft).rows.find((item) => item.pending.id === grant.id);
        if (!row || row.status !== "approved" || !row.grant || fingerprintJson(row.grant) !== fingerprintJson(grant) ||
          fingerprintJson(expected) !== fingerprintJson(row.pending.binding)) throw new ContractError("Grant is invalid, stale, cancelled or already consumed.");
        const { binding: { agentId }, childRunId } = row.pending;
        if (childRunId !== undefined || requiresChildRun(agentId)) requireCurrentRun(draft, agentId, childRunId);
        row.status = "consumed";
      });
    },
    async cancelApproval(approvalId) { await invalidate((row) => row.pending.id === approvalId, "cancelled"); },
    async cancelPendingFor(agentId) { await invalidate((row) => row.pending.binding.agentId === agentId, "cancelled"); },
    async recheckPendingFor(agentId, revision) { await invalidate((row) => row.pending.binding.agentId === agentId && row.pending.binding.policyRevision !== revision, "stale"); },
    async recoverAfterRestart() { await invalidate(() => true, "cancelled"); },
    close() {
      closed = true;
      closePromise ??= invalidate(() => true, "cancelled");
      return closePromise;
    },
  };
}
