import { ContractError } from "../errors.ts";
import type { JsonObject } from "../types.ts";
import { normalizeRetryProposal, type RetryScope } from "./escalation-scope.ts";

export const SANDBOX_APPROVAL_SCHEMA: JsonObject = { type: "object", description: "After a verified sandbox restriction only: ask the root user to run the exact blocked bash command once. No approval is implied.", properties: {
  blockedInvocationId: { type: "string", minLength: 1, maxLength: 128 }, reason: { type: "string", minLength: 1, maxLength: 4096 },
  paths: { type: "array", maxItems: 32, description: "PROPOSED exact canonical absolute paths; not grants. Root USER must confirm this scope.", items: { type: "object", properties: { path: { type: "string", maxLength: 4096 }, access: { type: "string", enum: ["read", "write"] } }, required: ["path", "access"], additionalProperties: false } },
  hosts: { type: "array", maxItems: 32, description: "PROPOSED exact lowercase DNS names, without wildcards/URLs/ports; not network permission.", items: { type: "string", maxLength: 253 } },
}, required: ["blockedInvocationId", "reason"], additionalProperties: false };
export function parseSandboxApproval(value: unknown): { invocationId: string; reason: string; proposal?: RetryScope } {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ContractError("Expected a sandboxApproval object.");
  const args = value as JsonObject;
  if (typeof args.blockedInvocationId !== "string" || !args.blockedInvocationId || args.blockedInvocationId.length > 128 || typeof args.reason !== "string" || !args.reason.trim() || args.reason.length > 4096 || Object.keys(args).some(key => !["blockedInvocationId", "reason", "paths", "hosts"].includes(key))) throw new ContractError("Exact blockedInvocationId and reason required; only optional proposed paths/hosts are accepted.");
  return { invocationId: args.blockedInvocationId, reason: args.reason,
    ...(args.paths !== undefined || args.hosts !== undefined ? { proposal: normalizeRetryProposal({ paths: args.paths, hosts: args.hosts }) } : {}) };
}
