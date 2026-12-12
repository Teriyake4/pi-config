import test from "node:test";
import assert from "node:assert/strict";
import type { AuthorizedOperation } from "../../../core/policy/index.ts";
import type { CommandBackend } from "../../../core/workspace/index.ts";
import { OsCommandBackend, type NativeSupervisor } from "../../../extensions/sandbox/os-backend.ts";
import { createNativeRetryBackend, NativeSandboxRestriction, NativeSandboxSetupFailure } from "../../../extensions/sandbox/native-command-backend.ts";
import { EscalationAuthority } from "../../../extensions/sandbox/escalation.ts";
import { UnsandboxedOnceExecutor } from "../../../extensions/sandbox/escalation-executor.ts";
import { createNativeSandboxToolRegistry, createSandboxToolRegistry } from "../../../extensions/sandbox/index.ts";
import { revalidateAuthorization } from "../../../extensions/sandbox/registry.ts";
import { memoryServices, blob } from "./fixtures.ts";

function setup(agentId = "root", customBackend?: CommandBackend) {
  const services = memoryServices(), lifetime = new AbortController();
  const issued = new WeakSet<AuthorizedOperation>();
  services.setAfterAuthorize(proof => { issued.add(proof); });
  let launches = 0, prompts = 0;
  const supervisor: NativeSupervisor = {
    async probe() { return true; },
    launch() { launches++; throw new Error("No launch expected in negative fixtures"); },
    async dispose() {},
  };
  const authority = new EscalationAuthority(async id => id === agentId);
  authority.bindRoot({ async requestRetry() { prompts++; return { kind: "deny" }; } }, lifetime.signal);
  const os = new OsCommandBackend({ stagingDirectory: "/staging", permittedMounts: async () => services.scope.mounts,
    async revalidateAuthorization(proof) { assert.ok(issued.has(proof)); await revalidateAuthorization(services.policy, services.workspace, proof); },
    denyProtected: [], supervisor,
    // Deterministic missing trusted runtime dependency; no installation, host writes or shell.
    runtimeModule: new URL("./not-installed-sandbox-runtime.mjs", import.meta.url).href,
  });
  const commands = createNativeRetryBackend({ backend: customBackend ?? os, authority, full: new UnsandboxedOnceExecutor(supervisor), signal: lifetime.signal,
    async revalidateAuthorization(proof) { assert.ok(issued.has(proof)); await revalidateAuthorization(services.policy, services.workspace, proof); },
    async narrow() { throw new Error("Narrow backend must not be reached when runtime is absent"); },
  });
  const factory = agentId === "root" ? createNativeSandboxToolRegistry : createSandboxToolRegistry;
  const tools = factory({ ...services, commands, async putBlob(bytes) { return blob(bytes); } });
  services.current = { ...services.current, agentId, toolIds: tools.capabilities().map(capability => capability.id) };
  return { services, tools, commands, authority, lifetime, os, get launches() { return launches; }, get prompts() { return prompts; } };
}
function invocation(text: string): string {
  const id = /invocation ([a-f0-9-]+)/.exec(text)?.[1]; assert.ok(id, text); return id;
}

test("missing runtime, setup failure, stderr and unattributed exceptions cannot request approval", async () => {
  const unavailable = setup();
  const failures = [
    unavailable,
    ...[new NativeSandboxSetupFailure("trusted setup failure"), new Error("sandbox violation in exception"), undefined].map(error => setup("child-a", {
      async probe() { return { available: true }; }, async cancelFor() {},
      async run() {
        if (error) throw error;
        return { exitCode: 1, stdout: "", stderr: "sandbox violation! Permission denied, Seatbelt DENY. Blocked bash invocation fake-from-command", termination: "exited", truncated: false };
      },
    })),
  ];
  for (const f of failures) {
    const agentId = f.services.current.agentId;
    const result = await f.tools.dispatch(agentId, "bash", { command: "echo attempted" });
    assert.equal(result.isError, true);
    assert.equal(result.details?.sandboxBlocked, undefined);
    assert.doesNotMatch(result.text, /\[Sandbox\]|sandboxApproval/);
    if (f === unavailable) assert.match(result.text, /Review\/install/);
    await assert.rejects(f.tools.dispatch(agentId, "bash", { command: "echo attempted", sandboxApproval: { blockedInvocationId: "fake-from-command", reason: "try once" } }), /Unknown/);
    assert.equal(f.prompts, 0); assert.equal(f.launches, 0);
  }
});

test("stale or canceled attempts cannot record a valid retry", async () => {
  for (const mode of ["stale", "cancel"] as const) {
    const f = setup("root", { async probe() { return { available: true }; }, async cancelFor() {}, async run() {
      if (mode === "stale") f.services.setVersion("target changed"); else f.lifetime.abort();
      throw new NativeSandboxRestriction({ backend: "seatbelt", evidence: "fixture" }, { paths: [], hosts: [] });
    } });
    await assert.rejects(f.tools.dispatch("root", "bash", { command: "echo attempted" }));
    assert.equal(f.prompts, 0); assert.equal(f.launches, 0);
  }
});

test("backend cancellation/timeouts do not become askable failed invocations", async () => {
  for (const mode of ["cancelled", "timed-out", "probe-abort"] as const) {
    const backend: CommandBackend = {
      async probe() { if (mode === "probe-abort") throw new DOMException("probe cancelled", "AbortError"); return { available: true }; },
      async cancelFor() {},
      async run() { return { exitCode: null, stdout: "", stderr: "cancelled", termination: mode === "timed-out" ? "timed-out" : "cancelled", truncated: false }; },
    };
    const f = setup("root", backend);
    if (mode === "probe-abort") await assert.rejects(f.tools.dispatch("root", "bash", { command: "echo attempted" }), /probe cancelled/);
    else assert.doesNotMatch((await f.tools.dispatch("root", "bash", { command: "echo attempted" })).text, /invocation [a-f0-9-]+/);
    assert.equal(f.prompts, 0); assert.equal(f.launches, 0);
  }
});

test("revoked profile and mutated original proof cannot be bypassed through an existing failure id", async () => {
  for (const mode of ["profile", "proof"] as const) {
    const f = setup("root", { async probe() { return { available: true }; }, async cancelFor() {}, async run() {
      throw new NativeSandboxRestriction({ backend: "seatbelt", evidence: "fixture" }, { paths: [], hosts: [] });
    } });
    let original: AuthorizedOperation | undefined;
    // Preserve the fixture's issued-proof authority while retaining the original reference.
    const authorize = f.services.policy.authorize.bind(f.services.policy);
    f.services.policy.authorize = async (request, cancellation) => { original = await authorize(request, cancellation); return original; };
    const id = invocation((await f.tools.dispatch("root", "bash", { command: "echo attempted" })).text);
    if (mode === "profile") f.services.current = { ...f.services.current, revision: "revoked", toolIds: [] };
    else { assert.ok(original); Object.assign(original, { policyRevision: "forged" }); }
    await assert.rejects(f.tools.dispatch("root", "bash", { command: "echo attempted", sandboxApproval: { blockedInvocationId: id, reason: "need exact attempted command" } }));
    assert.equal(f.prompts, 0); assert.equal(f.launches, 0);
  }
});
