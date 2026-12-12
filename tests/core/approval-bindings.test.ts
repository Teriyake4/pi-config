import assert from "node:assert/strict";
import test from "node:test";
import { assertApprovalMatches, fingerprintJson, makeApprovalBinding } from "../../core/policy/bindings.ts";
import type { ApprovalGrant, OperationRequest, ResolvedTarget } from "../../core/policy/index.ts";
import { testPolicy } from "../helpers/runtime.ts";

function operation(): OperationRequest {
  return {
    id: "request-1", agentId: "root", operation: "write", toolId: "write",
    target: { kind: "file", file: { workspaceId: "workspace", rootId: "approved", path: "source.ts" }, copyId: "root-copy", area: "staged" },
    parameters: { content: "new content" },
  };
}

function target(request: OperationRequest): ResolvedTarget {
  return { reference: request.target, fingerprint: "resolved-identity-and-version", canonicalPaths: ["/staged/source.ts"] };
}

test("approval binding: deterministic JSON rejects lossy and cyclic values", () => {
  assert.equal(fingerprintJson({ b: 2, a: [1, true] }), fingerprintJson({ a: [1, true], b: 2 }));
  assert.notEqual(fingerprintJson({ a: 1 }), fingerprintJson({ a: "1" }));
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  for (const invalid of [undefined, NaN, Infinity, new Date(), { a: undefined }, [undefined], cycle]) {
    assert.throws(() => fingerprintJson(invalid));
  }
});

test("approval binding: request, agent, parameters, target identity and policy revision must match", () => {
  const request = operation();
  const resolved = target(request);
  const policy = testPolicy();
  const grant: ApprovalGrant = {
    id: "approval-1", binding: makeApprovalBinding(request, resolved, policy), approvedAt: "2026-01-01T00:00:00Z",
  };
  assert.doesNotThrow(() => assertApprovalMatches(grant, request, resolved, policy));
  for (const changed of [
    { ...request, id: "request-2" },
    { ...request, agentId: "other" },
    { ...request, toolId: "different-tool" },
    { ...request, parameters: { content: "changed after approval" } },
  ]) assert.throws(() => assertApprovalMatches(grant, changed, resolved, policy));
  assert.throws(() => assertApprovalMatches(grant, request, { ...resolved, fingerprint: "symlink-or-file-changed" }, policy));
  assert.throws(() => assertApprovalMatches(grant, request, resolved, { ...policy, revision: "new-policy" }));
  const other = { ...request, target: { ...request.target, kind: "thread" as const, sourceAgentId: "another-thread" } };
  assert.throws(() => makeApprovalBinding(other, resolved, policy));
});
