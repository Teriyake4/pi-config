import test from "node:test";
import assert from "node:assert/strict";
import { createNativeRetryBackend, NativeSandboxRestriction } from "../../../extensions/sandbox/native-command-backend.ts";
import { EscalationAuthority, requireEscalationAuthority } from "../../../extensions/sandbox/escalation.ts";
import { UnsandboxedOnceExecutor } from "../../../extensions/sandbox/escalation-executor.ts";
import { createNativeSandboxToolRegistry, createSandboxToolRegistry } from "../../../extensions/sandbox/index.ts";
import type { AuthorizedOperation } from "../../../core/policy/index.ts";
import { memoryServices, blob } from "./fixtures.ts";

test("verified restriction bridge retains original proofs and retries through a new once validator", async () => {
  const services = memoryServices();
  const authority = new EscalationAuthority(async id => id === "root");
  const lifetime = new AbortController();
  let issued: AuthorizedOperation | undefined, verifies = 0, normalRuns = 0, retries = 0;
  services.setAfterAuthorize(proof => { issued = proof; });
  authority.bindRoot({ async requestRetry(request) {
    assert.equal(request.agentId, "root"); assert.equal(request.command, "echo blocked");
    return { kind: "allow-once", reason: "confirmed", paths: request.requested.paths, hosts: request.requested.hosts };
  } }, lifetime.signal);
  const full = new UnsandboxedOnceExecutor({ async probe() { return false; }, launch() { throw new Error("must not launch full"); }, async dispose() {} });
  const commands = createNativeRetryBackend({ authority, signal: lifetime.signal, full,
    backend: { probe: services.commands.probe, cancelFor: services.commands.cancelFor,
      async run() { normalRuns++; throw new NativeSandboxRestriction({ backend: "seatbelt", evidence: "trusted restriction evidence" }, { paths: [], hosts: ["example.test"] }); } },
    async revalidateAuthorization(proof) { assert.equal(proof, issued); verifies++; },
    async narrow(request, execution, decision, validateOnce, signal) {
      assert.equal(execution.authorization, issued);
      assert.equal(request.command, "echo blocked"); assert.equal(decision.kind, "allow-once"); signal.throwIfAborted();
      await validateOnce(); await assert.rejects(validateOnce(), /consumed/); retries++;
      return { exitCode: 0, stdout: "retry output", stderr: "", termination: "exited", truncated: false };
    },
  });
  const tools = createNativeSandboxToolRegistry({ ...services, commands, escalation: authority, async putBlob(bytes) { return blob(bytes); } });
  services.current = { ...services.current, toolIds: tools.capabilities().map(tool => tool.id) };
  const blocked = await tools.dispatch("root", "bash", { command: "echo blocked" });
  assert.equal(blocked.isError, true); assert.equal(retries, 0);
  const id = /invocation ([a-f0-9-]+)/.exec(blocked.text)?.[1]; assert.ok(id);
  // The model route checks the current profile, but does NOT mint another ordinary
  // command approval: it revalidates the original proof before private root-user UI.
  const original = issued;
  services.setAfterAuthorize(() => {});
  // Controlled managed children get an independent registry over the SAME parent-owned
  // command backend/authority, without waiting for a blocking spawn call to return.
  const childTools = createSandboxToolRegistry({ ...services, commands, async putBlob(bytes) { return blob(bytes); } });
  assert.equal(requireEscalationAuthority(childTools), authority);
  assert.throws(() => childTools.requirePolicyBackedTool("sandbox_retry"), /no policy-backed/);
  const result = await childTools.dispatch("root", "bash", { command: "echo blocked", sandboxApproval: { blockedInvocationId: id, reason: "need this exact read" } });
  assert.equal(result.text, "retry output"); assert.equal(issued, original);
  assert.equal(services.requests.filter(request => request.toolId === "bash").length, 1);
  assert.equal(normalRuns, 1); assert.equal(retries, 1); assert.ok(verifies >= 4);
  await assert.rejects(tools.dispatch("root", "bash", { command: "echo blocked", sandboxApproval: { blockedInvocationId: id, reason: "again" } }), /spent/);
});

test("proof denial prevents attempts, recording and automatic host retry", async () => {
  const services = memoryServices(), authority = new EscalationAuthority(async () => true);
  let prompts = 0;
  const lifetime = new AbortController();
  authority.bindRoot({ async requestRetry() { prompts++; return { kind: "deny" }; } }, lifetime.signal);
  const commands = createNativeRetryBackend({ authority, signal: lifetime.signal,
    backend: { ...services.commands, async run() { throw new Error("Install reviewed @anthropic-ai/sandbox-runtime and helpers"); } },
    full: new UnsandboxedOnceExecutor({ async probe() { throw new Error("no bypass"); }, launch() { throw new Error("no launch"); }, async dispose() {} }),
    async revalidateAuthorization() { throw new Error("no restriction report"); },
  });
  const tools = createNativeSandboxToolRegistry({ ...services, commands, async putBlob(bytes) { return blob(bytes); } });
  await assert.rejects(tools.dispatch("root", "bash", { command: "echo test" }), /no restriction report/);
  assert.equal(prompts, 0);
});
