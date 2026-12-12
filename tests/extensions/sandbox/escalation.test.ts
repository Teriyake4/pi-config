import test from "node:test";
import assert from "node:assert/strict";
import { EscalationAuthority } from "../../../extensions/sandbox/escalation.ts";
import type { BlockedInvocationHolder, RootRetryUI } from "../../../extensions/sandbox/escalation.ts";
import { fingerprintJson } from "../../../core/policy/bindings.ts";
import type { NativeRetryDecision } from "../../../core/runtime/native-services.ts";
import type { OperationRequest } from "../../../core/policy/index.ts";

function fixture() {
  let drift = false, runs = 0, prompts = 0;
  const lifetime = new AbortController();
  const authority = new EscalationAuthority(async id => ["child-a", "child-b"].includes(id));
  const holder = (agentId = "child-a"): BlockedInvocationHolder => {
    const operation: OperationRequest = { id: "operation", agentId, toolId: "bash", operation: "command", target: { kind: "command", copyId: "copy", cwd: { workspaceId: "workspace", rootId: "main", path: "" } }, parameters: { command: "echo blocked", scope: { cwd: "/staging/child" } } };
    return { operation, request: { requestId: "backend-id", agentId, policyRevision: "r1", operationFingerprint: fingerprintJson(operation), restriction: { backend: "seatbelt", evidence: "verified backend restriction" }, requested: { paths: [], hosts: ["example.test"] } }, command: "echo blocked", cwd: "/staging/child", signal: lifetime.signal,
      async revalidate() { if (drift) throw new Error("policy/target drift"); },
      async execute(_decision, validateOnce, signal) { signal.throwIfAborted(); await validateOnce(); runs++; await assert.rejects(validateOnce(), /consumed/); return { text: "retried" }; },
    };
  };
  const bind = (decision: NativeRetryDecision = { kind: "allow-once", reason: "user confirmed", paths: [], hosts: ["example.test"] }, during?: () => void) => {
    const ui: RootRetryUI = { async requestRetry(request) { prompts++; assert.equal(request.command, "echo blocked"); assert.equal(request.cwd, "/staging/child"); assert.ok(request.reason); during?.(); return decision; } };
    return authority.bindRoot(ui, lifetime.signal);
  };
  const retry = (agentId: string, id: string, reason: string) => authority.retry(agentId, id, reason, undefined, undefined, async () => {});
  return { authority, retry, holder, bind, lifetime, drift: () => { drift = true; }, get runs() { return runs; }, get prompts() { return prompts; } };
}
test("explicit root user retry is requester-bound and single-use", async () => {
  const f = fixture(); f.bind();
  const id = await f.authority.report(f.holder());
  await assert.rejects(f.retry("child-b", id, "need access"), /foreign/);
  await assert.rejects(f.retry("child-a", id, " "), /reason/);
  assert.equal(f.prompts, 0);
  assert.equal((await f.retry("child-a", id, "need access")).text, "retried");
  await assert.rejects(f.retry("child-a", id, "again"), /spent/);
  assert.equal(f.runs, 1);
});
test("headless, user deny, policy drift and cancellation never execute", async () => {
  for (const mode of ["headless", "deny", "drift", "cancel"] as const) {
    const f = fixture();
    if (mode !== "headless") f.bind(mode === "deny" ? { kind: "deny" } : { kind: "allow-once", reason: "yes", paths: [], hosts: ["example.test"] }, mode === "drift" ? f.drift : mode === "cancel" ? () => f.lifetime.abort() : undefined);
    const id = await f.authority.report(f.holder());
    await assert.rejects(f.retry("child-a", id, "reason"));
    assert.equal(f.runs, 0);
    await assert.rejects(f.retry("child-a", id, "reason"), /spent/);
  }
});
test("sibling requests are independent and narrow grants cannot widen", async () => {
  const f = fixture(); f.bind({ kind: "allow-once", reason: "yes", paths: [{ path: "/not-requested", access: "write" }], hosts: [] });
  const a = await f.authority.report(f.holder()), b = await f.authority.report(f.holder("child-b"));
  await assert.rejects(f.retry("child-a", a, "reason"), /exceeds/);
  assert.ok(f.authority.describe("child-b", b));
  assert.equal(f.runs, 0);
});
test("immutable backend holder rejects substitution and report spoofing", async () => {
  const f = fixture(); f.bind();
  const holder = f.holder();
  await assert.rejects(f.authority.report({ ...holder, command: "different" }), /fingerprint/);
  await assert.rejects(f.authority.report({ ...holder, request: { ...holder.request, agentId: "foreign" } }), /Foreign/);
  const id = await f.authority.report(holder);
  Object.assign(holder, { execute() { throw new Error("substituted"); } });
  await f.retry("child-a", id, "reason");
  assert.equal(f.runs, 1);
});

test("queued requests and disconnect while a UI ignores cancellation fail closed", async () => {
  const f = fixture();
  let pending!: () => void;
  const requested = new Promise<void>(resolve => { pending = resolve; });
  let respond!: (decision: NativeRetryDecision) => void;
  const unbind = f.authority.bindRoot({ async requestRetry() {
    pending(); return new Promise(resolve => { respond = resolve; });
  } }, f.lifetime.signal);
  const a = await f.authority.report(f.holder()), b = await f.authority.report(f.holder("child-b"));
  const approval = f.retry("child-a", a, "reason");
  await requested;
  await assert.rejects(f.retry("child-b", b, "queued"), /queued requests are denied/);
  await assert.rejects(f.retry("child-b", b, "again"), /spent/);
  unbind();
  await assert.rejects(approval, /abort/i);
  respond({ kind: "full-unsandboxed-once", reason: "late approval" });
  assert.equal(f.runs, 0);
});

test("authority rejects a full bypass even from its bound UI", async () => {
  const f = fixture(); f.bind({ kind: "full-unsandboxed-once", reason: "not offered" });
  await assert.rejects(f.retry("child-a", await f.authority.report(f.holder()), "reason"), /Only narrow/);
  assert.equal(f.runs, 0);
});
