import { createHash } from "node:crypto";
import { ContractError } from "../errors.ts";
import type { ApprovalBinding, ApprovalGrant, OperationRequest, PolicySnapshot, ResolvedTarget } from "./index.ts";

/** Deterministic JSON hashing for language-neutral broker messages. Rejects lossy JS values. */
export function fingerprintJson(value: unknown): string {
  const ancestors = new Set<object>();
  const encode = (item: unknown): string => {
    if (item === null) return "null";
    if (typeof item === "string" || typeof item === "boolean") return JSON.stringify(item);
    if (typeof item === "number" && Number.isFinite(item)) return JSON.stringify(item);
    if (typeof item !== "object" || item === null) throw new ContractError("Fingerprint input must be finite JSON data.");
    if (ancestors.has(item)) throw new ContractError("Fingerprint input contains a cycle.");
    const prototype = Object.getPrototypeOf(item);
    if (!Array.isArray(item) && prototype !== Object.prototype && prototype !== null) {
      throw new ContractError("Fingerprint input must contain only JSON objects.");
    }
    if (Object.getOwnPropertySymbols(item).length) throw new ContractError("Fingerprint input contains symbol keys.");
    ancestors.add(item);
    try {
      if (Array.isArray(item)) return `[${Array.from(item, encode).join(",")}]`;
      const object = item as Record<string, unknown>;
      return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${encode(object[key])}`).join(",")}}`;
    } finally {
      ancestors.delete(item);
    }
  };
  return createHash("sha256").update(encode(value), "utf8").digest("hex");
}

export function makeApprovalBinding(request: OperationRequest, target: ResolvedTarget, snapshot: PolicySnapshot): ApprovalBinding {
  if (request.agentId !== snapshot.agentId || fingerprintJson(request.target) !== fingerprintJson(target.reference)) {
    throw new ContractError("Cannot bind approval to a different agent or unresolved target.");
  }
  return {
    requestId: request.id,
    agentId: request.agentId,
    operation: request.operation,
    operationFingerprint: fingerprintJson({ toolId: request.toolId, operation: request.operation, target: request.target, parameters: request.parameters }),
    targetFingerprint: target.fingerprint,
    policyRevision: snapshot.revision,
  };
}

/** Matching is not consumption/authorization: the policy service must also consume the durable grant. */
export function assertApprovalMatches(grant: ApprovalGrant, request: OperationRequest, target: ResolvedTarget, snapshot: PolicySnapshot): void {
  const current = makeApprovalBinding(request, target, snapshot);
  if (fingerprintJson(grant.binding) !== fingerprintJson(current)) {
    throw new ContractError("Approval is stale or belongs to another operation, target, agent or policy revision.");
  }
}
