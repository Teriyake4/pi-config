import test from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdir, realpath, writeFile, rename, symlink } from "node:fs/promises";
import { join } from "node:path";
import type { AuthorizedOperation } from "../../../core/policy/index.ts";
import type { JsonObject } from "../../../core/types.ts";
import type { NativeRetryDecision } from "../../../core/runtime/native-services.ts";
import type { OsCommandBackend } from "../../../extensions/sandbox/os-backend.ts";
import { EscalationAuthority, type RetryApprovalRequest } from "../../../extensions/sandbox/escalation.ts";
import { normalizeRetryProposal } from "../../../extensions/sandbox/escalation-scope.ts";
import { createNativeRetryBackend, NativeSandboxRestriction, nativeScopedRetry } from "../../../extensions/sandbox/native-command-backend.ts";
import { UnsandboxedOnceExecutor } from "../../../extensions/sandbox/escalation-executor.ts";
import { createNativeSandboxToolRegistry, createSandboxToolRegistry } from "../../../extensions/sandbox/index.ts";
import { revalidateAuthorization } from "../../../extensions/sandbox/registry.ts";
import { blob, memoryServices, temporaryProject } from "./fixtures.ts";

async function fixture(t: TestContext, agentId = "root") {
  const directory = await realpath(await temporaryProject(t));
  const read = join(directory, "read.txt"), write = join(directory, "output");
  await writeFile(read, "readable fixture"); await mkdir(write);
  const services = memoryServices(), lifetime = new AbortController();
  const authority = new EscalationAuthority(async id => ["root", "child-a", "child-b"].includes(id));
  const issued = new WeakSet<AuthorizedOperation>();
  services.setAfterAuthorize(proof => { issued.add(proof); });
  const approvals: RetryApprovalRequest[] = [];
  const grants: { readPaths: readonly string[]; writePaths: readonly string[]; hosts: readonly string[] }[] = [];
  let scopedRuns = 0, confirmations = 0, selections = 0, fullRuns = 0;
  let choice = "Allow requested paths/hosts ONCE";
  let duringConfirm: (() => void | Promise<void>) | undefined;
  let duringPreflight: (() => void | Promise<void>) | undefined;
  let transform: ((decision: NativeRetryDecision) => NativeRetryDecision) | undefined;
  authority.bindRoot({ async requestRetry(request, signal) {
    signal.throwIfAborted(); approvals.push(request); selections++;
    if (choice === "Deny") return { kind: "deny" };
    confirmations++;
    assert.ok(request.proposalFingerprint);
    assert.equal(request.agentId, agentId);
    assert.equal(request.command, "echo same command");
    assert.equal(request.cwd, services.scope.cwd);
    await duringConfirm?.();
    const decision: NativeRetryDecision = { kind: "allow-once", reason: request.reason, paths: request.requested.paths, hosts: request.requested.hosts };
    return transform ? transform(decision) : decision;
  } }, lifetime.signal);
  const scoped: Pick<OsCommandBackend, "runScopedOnce"> = { async runScopedOnce(request, execution, grant) {
    assert.ok(execution.authorization && issued.has(execution.authorization));
    assert.equal(request.command, "echo same command"); assert.equal(request.cwd, services.scope.cwd);
    assert.equal(request.network, "off", "a proposed host must not mutate the original command payload");
    assert.deepEqual(request.env, services.scope.env);
    await duringPreflight?.();
    await grant.validateOnce();
    await assert.rejects(grant.validateOnce(), /consumed/);
    grants.push({ readPaths: grant.readPaths ?? [], writePaths: grant.writePaths ?? [], hosts: grant.hosts ?? [] });
    scopedRuns++;
    return { exitCode: 0, stdout: "scoped once", stderr: "", termination: "exited", truncated: false };
  } };
  const commands = createNativeRetryBackend({ authority, signal: lifetime.signal,
    backend: { async probe() { return { available: true }; }, async cancelFor() {}, async run() { throw new NativeSandboxRestriction({ backend: "seatbelt", evidence: "fixture restriction" }, { paths: [], hosts: [] }); } },
    full: new UnsandboxedOnceExecutor({ async probe() { fullRuns++; throw new Error("full must be a separate choice"); }, launch() { throw new Error("no host shell"); }, async dispose() {} }),
    async revalidateAuthorization(proof) { assert.ok(issued.has(proof)); await revalidateAuthorization(services.policy, services.workspace, proof); },
    narrow: nativeScopedRetry(scoped),
  });
  const factory = agentId === "root" ? createNativeSandboxToolRegistry : createSandboxToolRegistry;
  const tools = factory({ ...services, commands, async putBlob(bytes) { return blob(bytes); } });
  services.current = { ...services.current, agentId, toolIds: tools.capabilities().map(c => c.id) };
  const fail = async () => {
    const result = await tools.dispatch(agentId, "bash", { command: "echo same command" });
    const id = /invocation ([a-f0-9-]+)/.exec(result.text)?.[1]; assert.ok(id);
    assert.deepEqual(result.details?.sandboxBlocked, { kind: "verified-restriction", blockedInvocationId: id });
    assert.equal(authority.describe(agentId, id).request.cause?.kind, "verified-restriction");
    assert.deepEqual(authority.describe(agentId, id).request.requested, { paths: [], hosts: [] });
    return id;
  };
  const args = (invocationId: string, hosts = ["api.example.test"]): JsonObject => ({ command: "echo same command", sandboxApproval: { blockedInvocationId: invocationId, reason: "need this exact proposed scope",
    paths: [{ path: read, access: "read" }, { path: write, access: "write" }], hosts } });
  return { tools, authority, services, agentId, directory, read, write, approvals, grants, fail, args,
    get scopedRuns() { return scopedRuns; }, get fullRuns() { return fullRuns; }, get selections() { return selections; }, get confirmations() { return confirmations; },
    choose(value: string) { choice = value; }, onConfirm(callback: () => void | Promise<void>) { duringConfirm = callback; },
    onPreflight(callback: () => void | Promise<void>) { duringPreflight = callback; }, transformDecision(callback: (decision: NativeRetryDecision) => NativeRetryDecision) { transform = callback; },
  };
}

for (const agentId of ["root", "child-a"]) for (const deny of [false, true]) {
  test(`verified blocked ${agentId} invocation -> proposed path/domain -> root user ${deny ? "deny" : "exact scoped once"}`, async t => {
    const f = await fixture(t, agentId), id = await f.fail();
    assert.equal(f.selections, 0); assert.equal(f.scopedRuns, 0);
    if (deny) f.choose("Deny");
    const retry = () => f.tools.dispatch(agentId, "bash", f.args(id));
    if (deny) { await assert.rejects(retry(), /User denied/); assert.equal(f.confirmations, 0); }
    else {
      const result = await retry();
      assert.equal(result.text, "scoped once"); assert.equal(f.confirmations, 1);
      assert.deepEqual(result.details?.sandboxApproval, { blockedInvocationId: id, agentId, policyRevision: f.services.current.revision,
        kind: "allow-once", proposalFingerprint: f.approvals[0]!.proposalFingerprint, command: "echo same command", cwd: f.services.scope.cwd,
        reason: "need this exact proposed scope", paths: [{ path: f.read, access: "read" }, { path: f.write, access: "write" }], hosts: ["api.example.test"] });
      assert.deepEqual(f.grants, [{ readPaths: [f.read], writePaths: [f.write], hosts: ["api.example.test"] }]);
    }
    await assert.rejects(retry(), /spent/);
    assert.equal(f.scopedRuns, deny ? 0 : 1); assert.equal(f.fullRuns, 0);
  });
}

test("different proposals for the same command require new root confirmation and distinct bindings", async t => {
  const f = await fixture(t), first = await f.fail();
  await f.tools.dispatch("root", "bash", f.args(first));
  await assert.rejects(f.tools.dispatch("root", "bash", f.args(first, ["other.example.test"])), /spent/);
  const second = await f.fail();
  await f.tools.dispatch("root", "bash", f.args(second, ["other.example.test"]));
  assert.equal(f.confirmations, 2); assert.equal(f.scopedRuns, 2);
  assert.notEqual(f.approvals[0]!.proposalFingerprint, f.approvals[1]!.proposalFingerprint);
  assert.deepEqual(f.grants[1]!.hosts, ["other.example.test"]);
});

test("mutable caller args cannot change the scope awaiting confirmation", async t => {
  const f = await fixture(t), id = await f.fail(), input = f.args(id);
  f.onConfirm(async () => {
    input.sandboxApproval = { blockedInvocationId: id, reason: "changed", hosts: ["attacker.example.test"] };
    await assert.rejects(f.tools.dispatch("root", "bash", f.args(id, ["attacker.example.test"])), /spent/);
  });
  await f.tools.dispatch("root", "bash", input);
  assert.deepEqual(f.grants, [{ readPaths: [f.read], writePaths: [f.write], hosts: ["api.example.test"] }]);
});

test("scope identity drift, original command drift and cancellation invalidate the once grant", async t => {
  for (const mode of ["path", "revision", "cancel", "prelaunch-path"] as const) {
    const f = await fixture(t), id = await f.fail(), cancel = new AbortController();
    const replace = async () => { await rename(f.read, f.read + ".old"); await writeFile(f.read, "replaced inode"); };
    if (mode === "prelaunch-path") f.onPreflight(replace);
    else f.onConfirm(async () => { if (mode === "path") await replace(); else if (mode === "revision") f.services.current = { ...f.services.current, revision: "changed" }; else cancel.abort(); });
    await assert.rejects(f.tools.dispatch("root", "bash", f.args(id), { signal: cancel.signal }));
    assert.equal(f.scopedRuns, 0); assert.equal(f.fullRuns, 0);
    await assert.rejects(f.tools.dispatch("root", "bash", f.args(id)), /spent/);
  }
});

test("scope supplied by a forged decision cannot replace the proposal the user confirmed", async t => {
  const f = await fixture(t), id = await f.fail();
  f.transformDecision(decision => decision.kind === "allow-once" ? { ...decision, hosts: ["different.example.test"] } : decision);
  await assert.rejects(f.tools.dispatch("root", "bash", f.args(id)), /differs/);
  assert.equal(f.scopedRuns, 0); assert.equal(f.fullRuns, 0);
});

test("proposal validation rejects aliases, protected/broad/special paths and non-exact DNS scopes", async t => {
  const f = await fixture(t);
  for (const proposal of [
    { paths: [{ path: "/", access: "read" }] }, { paths: [{ path: f.read + "/../read.txt", access: "read" }] },
    { paths: [{ path: f.read + "/", access: "read" }] }, { paths: [{ path: f.directory + "/*", access: "read" }] },
    { paths: [{ path: f.directory + "/docker.sock", access: "read" }] }, { paths: [{ path: "/home/user/.ssh", access: "read" }] },
    { paths: [{ path: f.read, access: "read" }, { path: f.read, access: "write" }] },
    { paths: [{ path: f.directory, access: "read" }, { path: f.read, access: "write" }] },
    { paths: [{ path: f.read, access: "read", grant: true }] }, { paths: null },
    ...["*.example.test", "https://example.test", "example.test:443", "127.0.0.1", "localhost", "api..test", "API.example.test", "example.test.", "-bad.example.test"].map(host => ({ hosts: [host] })),
  ]) assert.throws(() => normalizeRetryProposal(proposal));
  const alias = join(f.directory, "alias"); await symlink(f.read, alias);
  for (const target of [alias, "/dev/null"]) {
    const id = await f.fail();
    await assert.rejects(f.tools.dispatch("root", "bash", { command: "echo same command", sandboxApproval: { blockedInvocationId: id, reason: "test exact target", paths: [{ path: target, access: "read" }] } }));
  }
  assert.equal(f.selections, 0); assert.equal(f.scopedRuns, 0); assert.equal(f.fullRuns, 0);
});

test("malformed, foreign or mismatching bash context cannot reach the root UI", async t => {
  const f = await fixture(t), foreign = await f.fail();
  const policy = f.services.current;
  f.services.current = { ...policy, agentId: "child-b" };
  await assert.rejects(f.tools.dispatch("child-b", "bash", f.args(foreign)), /foreign/);
  f.services.current = policy;
  await assert.rejects(f.tools.dispatch("root", "bash", { command: "echo same command", sandboxApproval: null }), /sandboxApproval/);
  await assert.rejects(f.tools.dispatch("root", "bash", { command: "echo same command", sandboxApproval: { blockedInvocationId: foreign, reason: " " } }), /reason/);
  const changeCommand = await f.fail();
  await assert.rejects(f.tools.dispatch("root", "bash", { ...f.args(changeCommand), command: "echo replaced" }), /differs/);
  await assert.rejects(f.tools.dispatch("root", "bash", f.args(changeCommand)), /spent/);
  await assert.rejects(f.tools.dispatch("root", "bash", { ...f.args(await f.fail()), timeout: 12 }), /differs/);
  const changeCwd = await f.fail();
  f.services.workspace.commandScope = async () => ({ ...f.services.scope, cwd: "/staging/another-copy" });
  await assert.rejects(f.tools.dispatch("root", "bash", f.args(changeCwd)), /differs/);
  assert.equal(f.selections, 0); assert.equal(f.scopedRuns, 0);
});
