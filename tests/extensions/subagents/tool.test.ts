import assert from "node:assert/strict";
import test from "node:test";
import { SubagentController } from "../../../extensions/subagents/controller.ts";
import {
  autoChildName, capTranscript, createSubagentsTool, listSubagentModels, parseModelString, parseSubagentCall, subagentEnvelope, subagentToolParameters,
  VERBOSE_MESSAGE_MAX, VERBOSE_TRANSCRIPT_MAX,
} from "../../../extensions/subagents/tool.ts";
import type { AuthorizedOperation } from "../../../core/policy/index.ts";
import type { JsonObject } from "../../../core/types.ts";
import { PolicyToolRegistry } from "../../../extensions/sandbox/registry.ts";
import { deferred, fixture, full, until } from "./fixtures.ts";

const spawnArgs = (input: JsonObject): JsonObject => subagentEnvelope("agent", input);
const childOf = async <A extends { id: string; parentId?: string; name?: string }>(f: { sessions: { listAgents(id: string): Promise<readonly A[]> } }, name?: string): Promise<A> => {
  const children = (await f.sessions.listAgents("root")).filter((agent) => agent.parentId === "root" && (name === undefined || agent.name === name));
  return children.at(-1)!;
};

test("parsers: agent spawn/resume, steer_subagent, get_subagent_result, list_models accept only the new flat schema", () => {
  assert.deepEqual(Object.keys(subagentToolParameters), ["agent", "steer_subagent", "get_subagent_result", "list_models"]);
  const spawn = parseSubagentCall("agent", { prompt: "p", description: "Find the bug" });
  assert.deepEqual(spawn, { tool: "agent", kind: "spawn", mode: "blocking", task: { task: "p", description: "Find the bug", autoName: "find-bug" } });
  const bg = parseSubagentCall("agent", { prompt: "p", description: "d", name: "scout", run_in_background: true, model: "p/m", profile: "minimal",
    inherit_context: false, skills: ["a-b"], isolation: "worktree", max_turns: 3, max_context_tokens: 9 });
  assert.deepEqual(bg, { tool: "agent", kind: "spawn", mode: "async", task: { task: "p", description: "d", name: "scout", model: { provider: "p", id: "m" }, profileId: "minimal",
    inheritContext: false, skills: ["a-b"], isolation: "worktree", maxTurns: 3, maxContextTokens: 9 } });
  assert.deepEqual(parseSubagentCall("agent", { prompt: "more", resume: "scout" }), { tool: "agent", kind: "resume", mode: "blocking", agent: "scout", prompt: "more" });
  assert.throws(() => parseSubagentCall("agent", { prompt: "p" }), /description is required/);
  for (const extra of ["description", "name", "model", "profile", "skills", "isolation", "inherit_context", "max_turns", "max_context_tokens"]) {
    assert.throws(() => parseSubagentCall("agent", { prompt: "p", resume: "scout", [extra]: extra === "skills" ? ["x"] : extra.startsWith("max") ? 1 : extra === "inherit_context" ? true : "x" }),
      /only applies when launching/, extra);
  }
  for (const bad of [{ name: "main" }, { name: "Scout" }, { max_turns: -1 }, { skills: "x" }, { isolation: "none" }, { model: "pm" }, { model: { provider: "p", id: "m" } },
    { run_in_background: "yes" }, { description: "x".repeat(201) }]) {
    assert.throws(() => parseSubagentCall("agent", { prompt: "p", description: "d", ...bad } as never), /Invalid|reserved|Unsupported|Unexpected|Duplicate/, JSON.stringify(bad));
  }
  for (const legacy of ["action", "task", "mode", "childId", "text", "profileId", "tasks"]) {
    assert.throws(() => parseSubagentCall("agent", { prompt: "p", description: "d", [legacy]: "x" }), /Unexpected agent argument/, legacy);
  }
  assert.deepEqual(parseSubagentCall("steer_subagent", { agent: "scout", message: "hi" }), { tool: "steer_subagent", agent: "scout", message: "hi" });
  assert.throws(() => parseSubagentCall("steer_subagent", { agent: "scout" }), /Invalid message/);
  assert.throws(() => parseSubagentCall("steer_subagent", { agent: "scout", message: "x", wait: true }), /Unexpected/);
  assert.deepEqual(parseSubagentCall("get_subagent_result", { agent: "scout" }), { tool: "get_subagent_result", agent: "scout", wait: false, verbose: false });
  assert.deepEqual(parseSubagentCall("get_subagent_result", { agent: "scout", wait: true, verbose: true }), { tool: "get_subagent_result", agent: "scout", wait: true, verbose: true });
  assert.throws(() => parseSubagentCall("get_subagent_result", { agent: "scout", wait: 1 }), /boolean/);
  assert.deepEqual(parseSubagentCall("list_models", {}), { tool: "list_models" });
  assert.deepEqual(parseSubagentCall("list_models", { query: "Opus" }), { tool: "list_models", query: "Opus" });
  assert.throws(() => parseSubagentCall("list_models", { query: "" }), /Invalid query/);
  assert.throws(() => parseSubagentCall("list_models", { query: "x".repeat(201) }), /Invalid query/);
  assert.throws(() => parseSubagentCall("subagents", {}), /Unknown subagent tool/);
});

test("model strings split on the first slash; auto names are deterministic slugs", () => {
  assert.deepEqual(parseModelString("openrouter/anthropic/claude"), { provider: "openrouter", id: "anthropic/claude" });
  for (const bad of ["", "nomodel", "/id", "provider/", " /x"]) assert.throws(() => parseModelString(bad), /provider\/id/, bad);
  assert.equal(autoChildName("Find the flaky test"), "find-flaky-test");
  assert.equal(autoChildName("123 Review auth module code now"), "review-auth-module");
  assert.equal(autoChildName("!!!"), "agent");
  assert.equal(autoChildName("Main"), "agent");
});

test("verbose transcript is capped per message and in total, keeping the most recent", () => {
  const one = capTranscript([{ role: "assistant", text: "x".repeat(5000) }]);
  assert.ok(one.length < VERBOSE_MESSAGE_MAX + 100); assert.match(one, /truncated/);
  const many = capTranscript(Array.from({ length: 100 }, (_, i) => ({ role: "user", text: `${i}:${"y".repeat(900)}` })));
  assert.ok(many.length <= VERBOSE_TRANSCRIPT_MAX + 50);
  assert.match(many, /earlier messages omitted/); assert.match(many, /99:/); assert.doesNotMatch(many, /\n0:/);
});

test("delegation uses canonical root cwd and the policy registry denies a child without the inherited tool permission", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const services = await f.servicesFor();
  const controller = new SubagentController({ services, reportError: (error) => f.errors.push(error) });
  const tool = createSubagentsTool(controller, services);
  const args = spawnArgs({ prompt: "restricted", description: "restricted", profile: "minimal" });
  const operation = await tool.describeOperation("root", args);
  assert.equal(operation.operation, "delegate");
  assert.equal(operation.target.kind === "command" && operation.target.cwd.path, "");
  const registry = new PolicyToolRegistry({ policy: f.policy, workspace: f.backend.workspace }); registry.register(tool);
  await registry.dispatch("root", "subagents", args);
  const id = (await childOf(f)).id;
  const childServices = await f.servicesFor(id);
  const child = new SubagentController({ services: childServices, reportError: (error) => f.errors.push(error) });
  const childRegistry = f.toolsFor(); childRegistry.register(createSubagentsTool(child, childServices));
  await assert.rejects(childRegistry.dispatch(id, "subagents", spawnArgs({ prompt: "not authorized", description: "nope" })), /tool|profile|permi|denied|enabled/i);
  await assert.rejects(tool.describeOperation(id, args), /another agent/);
  const authorization = await f.policy.authorize(operation);
  await assert.rejects(tool.execute(authorization, spawnArgs({ prompt: "restricted", description: "restricted", profile: "minimal", run_in_background: true })), /does not match/);
});

test("registry argument envelopes preserve the issued proof, canonical key order, and single-use execution", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const services = await f.servicesFor();
  const controller = new SubagentController({ services, reportError: (error) => f.errors.push(error) });
  t.after(() => controller.dispose());
  const tool = createSubagentsTool(controller, services);
  const input = { prompt: "first", description: "first", name: "alpha" };
  const args: JsonObject = spawnArgs(input);
  const described = await tool.describeOperation("root", args);
  // This is the real registry's pre-authorization shape, not a rewritten issued proof.
  const authorization = await f.policy.authorize({ ...described, parameters: { ...described.parameters, arguments: args } });
  const issued = JSON.stringify(authorization);
  const seen: AuthorizedOperation[] = [];
  const consume = f.policy.consumeDelegationProof.bind(f.policy);
  f.policy.consumeDelegationProof = async (proof, cancellation) => { seen.push(proof); await consume(proof, cancellation); };
  await assert.rejects(tool.execute(authorization, spawnArgs({ ...input, prompt: "second" })), /does not match/);
  await assert.rejects(tool.execute(authorization, spawnArgs({ ...input, name: "beta" })), /does not match/);
  await assert.rejects(tool.execute(authorization, spawnArgs({ ...input, run_in_background: true })), /does not match/);
  await assert.rejects(tool.execute(authorization, spawnArgs({ prompt: "first", description: "first" })), /does not match/);
  // Key order differs from the described object; the canonical fingerprint still matches.
  const result = await tool.execute(authorization, { input: { name: "alpha", description: "first", prompt: "first" }, tool: "agent" });
  assert.match(result.text, /^Agent alpha \(first\) completed\./);
  assert.equal((await f.sessions.listAgents("root")).length, 2, "one agent call launches exactly one child");
  assert.equal(seen[0], authorization, "consumeDelegationProof must receive the original issued object");
  assert.equal(JSON.stringify(authorization), issued, "validation must not strip the envelope or mutate the proof");
  await assert.rejects(tool.execute(authorization, args), /already used/);
  assert.equal((await f.sessions.listAgents("root")).length, 2);
  const nextArgs: JsonObject = spawnArgs({ ...input, name: "gamma" });
  const nextDescribed = await tool.describeOperation("root", nextArgs);
  const next = await f.policy.authorize({ ...nextDescribed, parameters: { ...nextDescribed.parameters, arguments: nextArgs } });
  const reused = await Promise.allSettled([tool.execute(next, nextArgs), tool.execute(next, nextArgs)]);
  assert.equal(reused.filter((row) => row.status === "fulfilled").length, 1);
  assert.equal(reused.filter((row) => row.status === "rejected" && /already used/.test(String(row.reason))).length, 1);
  assert.ok(seen.every((proof) => proof === authorization || proof === next));
  assert.equal((await f.sessions.listAgents("root")).length, 3);
});

test("envelope mismatches, cloned proofs, foreign identity/targets and stale policy never delegate", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const services = await f.servicesFor();
  const controller = new SubagentController({ services, reportError: (error) => f.errors.push(error) });
  t.after(() => controller.dispose());
  const tool = createSubagentsTool(controller, services);
  const args: JsonObject = spawnArgs({ prompt: "bound task", description: "bound task" });
  const described = await tool.describeOperation("root", args);
  const authorize = (parameters: JsonObject) => f.policy.authorize({ ...described, parameters: { requester: described.parameters.requester!, ...parameters } });
  const authorization = await authorize({ ...args, arguments: args });
  await assert.rejects(tool.execute(await authorize({ ...spawnArgs({ prompt: "bound task", description: "bound task", run_in_background: true }), arguments: args }), args), /does not match/);
  await assert.rejects(tool.execute(await authorize({ ...args, arguments: spawnArgs({ prompt: "different task", description: "bound task" }) }), args), /does not match/);
  await assert.rejects(tool.execute(await authorize({ arguments: args }), args), /does not match/);
  await assert.rejects(tool.execute(await authorize({ ...args, arguments: args, extra: "unbound parameter" }), args), /does not match/);
  await assert.rejects(tool.execute(structuredClone(authorization), args), /not issued by this broker/);
  await assert.rejects(tool.execute({ ...authorization, request: { ...authorization.request, agentId: "foreign" } }, args), /does not match/);
  await assert.rejects(tool.execute({ ...authorization, request: { ...authorization.request, toolId: "read" } }, args), /does not match/);
  await assert.rejects(tool.execute({ ...authorization, request: { ...authorization.request, operation: "read" } }, args), /does not match/);
  assert.equal(authorization.request.target.kind, "command");
  if (authorization.request.target.kind !== "command") assert.fail("Expected a command root target.");
  await assert.rejects(tool.execute({ ...authorization, request: { ...authorization.request, target: { ...authorization.request.target, copyId: "foreign-copy" } } }, args), /does not match/);
  await assert.rejects(tool.execute({ ...authorization, request: { ...authorization.request, target: { ...authorization.request.target, cwd: { ...authorization.request.target.cwd, path: "different" } } } }, args), /does not match/);
  await assert.rejects(tool.execute({ ...authorization, target: { ...authorization.target, reference: { ...authorization.request.target, copyId: "another-copy" } } }, args), /does not match/);
  await f.write("root", "changed after authorization\n");
  await assert.rejects(tool.execute(authorization, args), /stale/);
  const fresh = await authorize(args);
  const current = await f.policy.resolve({ agentId: "root", selected: full, workspace: await f.backend.workspace.policyFor("root") });
  await f.policy.install("root", current);
  await assert.rejects(tool.execute(fresh, args), /stale/);
  for (const effect of ["prompt", "deny"] as const) {
    const restricted = await f.policy.resolve({ agentId: "root", selected: { ...full, read: [{ rootId: "main", relativePrefix: "", effect }] },
      workspace: await f.backend.workspace.policyFor("root") });
    await f.policy.install("root", restricted);
    await assert.rejects(authorize(args), /allowed workspace root/);
  }
  assert.deepEqual(await f.approvals.pendingFor("root"), []);
  assert.equal((await f.sessions.listAgents("root")).length, 1);
  assert.equal(f.launches.length, 0);
});

for (const action of ["spawn", "resume"] as const) {
  test(`profile revocation under the actor input lock prevents waiting ${action} from dispatching`, { timeout: 30000 }, async (t) => {
    const f = await fixture(t);
    const base = await f.servicesFor();
    const waiting = deferred();
    let observe = false;
    const services = { ...base, sessions: { ...base.sessions,
      withInputLock<T>(id: string, run: () => Promise<T>): Promise<T> {
        if (observe && id === "root") waiting.resolve();
        return base.sessions.withInputLock(id, run);
      },
    } };
    const controller = new SubagentController({ services, reportError: (error) => f.errors.push(error) });
    t.after(() => controller.dispose());
    const tool = createSubagentsTool(controller, services);
    let childId: string | undefined;
    let previousRun: string | undefined;
    const initialArgs: JsonObject = spawnArgs({ prompt: "initial", description: "initial", name: "worker" });
    if (action === "resume") {
      await tool.execute(await f.policy.authorize(await tool.describeOperation("root", initialArgs)), initialArgs);
      childId = (await childOf(f, "worker")).id;
      previousRun = (await f.sessions.latestOutcome?.(childId))?.runId;
      assert.ok(previousRun);
    }
    const args: JsonObject = childId ? spawnArgs({ prompt: "must not dispatch", resume: "worker" }) : initialArgs;
    const proof = await f.policy.authorize(await tool.describeOperation("root", args));
    const revoked = await f.policy.resolve({ agentId: "root", selected: { ...full, tools: full.tools.filter((id) => id !== "subagents") },
      workspace: await f.backend.workspace.policyFor("root") });
    const locked = deferred();
    const release = deferred();
    const holding = base.sessions.withInputLock("root", async () => {
      locked.resolve();
      await release.promise;
      await f.policy.install("root", revoked);
      await f.sessions.setProfile("root", revoked.profileId, revoked.revision);
    });
    await locked.promise;
    observe = true;
    // Normalize controller rejection and error results so either representation is testable.
    const attempted = tool.execute(proof, args).then((result) => result.isError ? result.text : "accepted", (error: unknown) => String(error));
    try {
      assert.equal(await Promise.race([waiting.promise.then(() => "waiting"), attempted]), "waiting");
    } finally {
      release.resolve();
      await holding;
    }
    assert.match(await attempted, /stale|ceiling|policy/i);
    assert.equal((await f.sessions.listAgents("root")).length, childId ? 2 : 1);
    assert.equal(f.launches.length, childId ? 1 : 0);
    if (childId) {
      assert.equal((await f.sessions.latestOutcome?.(childId))?.runId, previousRun);
      assert.equal((await f.sessions.requireAgent(childId)).activeRunId, undefined);
    }
    await assert.rejects(f.policy.consumeDelegationProof(proof), /stale/);
  });
}

test("command:prompt delegation goes through the approval path; each delegation spends one approval", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const workspace = f.backend.workspace;
  // The shared fixture has no Bash route; include its ID in the test workspace ceiling.
  const policyFor = workspace.policyFor.bind(workspace);
  workspace.policyFor = async (id) => ({ ...await policyFor(id), toolIds: [...full.tools, "bash"] });
  const snapshot = await f.policy.resolve({ agentId: "root", selected: { ...full, tools: [...full.tools, "bash"], command: "prompt" },
    workspace: await workspace.policyFor("root") });
  await f.policy.install("root", snapshot);
  await f.sessions.setProfile("root", snapshot.profileId, snapshot.revision);
  const services = await f.servicesFor();
  const controller = new SubagentController({ services, reportError: (error) => f.errors.push(error) });
  t.after(() => controller.dispose());
  const tool = createSubagentsTool(controller, services);
  const registry = new PolicyToolRegistry({ policy: f.policy, workspace });
  registry.register(tool);
  await registry.setIndirectPolicy("root", snapshot);
  const args = spawnArgs({ prompt: "delegate with approval", description: "delegate with approval", name: "helper" });
  await assert.rejects(registry.dispatchIndirect("root", "subagents", args), /route denied/i);
  const approveDelegation = async (job: Promise<unknown>) => {
    await until(async () => (await f.approvals.pendingFor("root")).some((item) => item.binding.operation === "delegate"));
    assert.equal(f.launches.length, launched, "nothing launches before approval");
    const pending = (await f.approvals.pendingFor("root")).find((item) => item.binding.operation === "delegate")!;
    await f.approvals.resolve("root", pending.id, pending.binding, "approve");
    return job;
  };
  let launched = 0;
  // A rejected approval never launches.
  const rejected = registry.dispatch("root", "subagents", args);
  await until(async () => (await f.approvals.pendingFor("root")).length === 1);
  await f.approvals.cancelPendingFor("root");
  await assert.rejects(rejected, /cancel|denied|reject/i);
  assert.equal(f.launches.length, 0);
  await approveDelegation(registry.dispatch("root", "subagents", args, { signal: AbortSignal.timeout(8000) }));
  assert.equal(f.launches.length, launched = 1);
  const recalled = await approveDelegation(registry.dispatch("root", "subagents", spawnArgs({ prompt: "continue", resume: "helper" }))) as { isError?: boolean };
  assert.equal(recalled.isError, undefined);
  // The child is resolved before authorization: an unknown name never reaches the approval queue.
  await assert.rejects(registry.dispatch("root", "subagents", spawnArgs({ prompt: "wrong target", resume: "nobody" })), /No agent named "nobody"/);
  assert.deepEqual(await f.approvals.pendingFor("root"), []);
  assert.equal(f.launches.length, 1);
});

function catalogFor(available: { provider: string; id: string }[]) { return () => ({ available, current: { provider: "test", id: "parent-model" } }); }

test("spawn admits only an available exact model before allocation; list_models is a read-only, capability-gated call", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const services = await f.servicesFor();
  const controller = new SubagentController({ services, reportError: (error) => f.errors.push(error) });
  t.after(() => controller.dispose());
  const tool = createSubagentsTool(controller, services, catalogFor([{ provider: "test", id: "parent-model" }, { provider: "other", id: "child-model" }]));
  const registry = new PolicyToolRegistry({ policy: f.policy, workspace: f.backend.workspace }); registry.register(tool);
  for (const model of ["other/CHILD-MODEL", "missing/child-model"]) {
    const denied = await registry.dispatch("root", "subagents", spawnArgs({ prompt: "bad model", description: "bad model", model })).then((r) => r.text, String);
    assert.match(denied, /not an available model[\s\S]*list_models/);
  }
  assert.equal((await f.sessions.listAgents("root")).length, 1, "no child group or reservation for a rejected model");
  assert.equal(f.launches.length, 0);
  const listed = JSON.parse((await registry.dispatch("root", "subagents", subagentEnvelope("list_models", { query: "OTHER" }))).text);
  assert.deepEqual(listed.models, ["other/child-model"]);
  assert.equal((await f.sessions.listAgents("root")).length, 1, "list_models allocates nothing");
  const proofArgs: JsonObject = subagentEnvelope("list_models", {});
  // Read-only: allowed by capability membership alone, no approval and no delegation proof consumed.
  const proof = await f.policy.authorize(await tool.describeOperation("root", proofArgs));
  await tool.execute(proof, proofArgs);
  assert.deepEqual(await f.approvals.pendingFor("root"), []);
  await registry.dispatch("root", "subagents", spawnArgs({ prompt: "override", description: "override", model: "other/child-model" }));
  await registry.dispatch("root", "subagents", spawnArgs({ prompt: "inherit", description: "inherit" }));
  assert.deepEqual((await childOf(f, "override")).model, { provider: "other", id: "child-model" });
  assert.deepEqual((await childOf(f, "inherit")).model, { provider: "test", id: "parent-model" });
  // Policy denial applies to list_models through the same route.
  const restricted = await f.policy.resolve({ agentId: "root", selected: { ...full, tools: full.tools.filter((id) => id !== "subagents") }, workspace: await f.backend.workspace.policyFor("root") });
  await f.policy.install("root", restricted); await f.sessions.setProfile("root", restricted.profileId, restricted.revision);
  await assert.rejects(registry.dispatch("root", "subagents", subagentEnvelope("list_models", {})), /tool|profile|permi|denied|enabled|stale/i);
});

test("auto names get -2/-3 suffixes; texts use names, never raw IDs; resume/steer state errors are actionable", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const services = await f.servicesFor();
  const controller = new SubagentController({ services, reportError: (error) => f.errors.push(error) });
  t.after(() => controller.dispose());
  const registry = new PolicyToolRegistry({ policy: f.policy, workspace: f.backend.workspace }); registry.register(createSubagentsTool(controller, services));
  const texts: string[] = [];
  for (let i = 0; i < 3; i++) texts.push((await registry.dispatch("root", "subagents", spawnArgs({ prompt: "go", description: "Scan the repo" }))).text);
  const children = (await f.sessions.listAgents("root")).filter((agent) => agent.parentId === "root");
  assert.deepEqual(children.map((agent) => agent.name).sort(), ["scan-repo", "scan-repo-2", "scan-repo-3"]);
  const result = await registry.dispatch("root", "subagents", subagentEnvelope("get_subagent_result", { agent: "scan-repo-2", verbose: true }));
  texts.push(result.text);
  assert.match(result.text, /Agent scan-repo-2 \(Scan the repo\): completed/);
  texts.push((await registry.dispatch("root", "subagents", subagentEnvelope("steer_subagent", { agent: "scan-repo", message: "hi" })).then((r) => r.text, String)));
  assert.match(texts.at(-1)!, /not running[\s\S]*resume/);
  for (const text of texts) for (const agent of children) assert.ok(!text.includes(agent.id), `raw id in: ${text}`);
  // Resuming a running child points at steer_subagent.
  const gate = deferred();
  f.behavior.prompt = async () => { await gate.promise; };
  await registry.dispatch("root", "subagents", spawnArgs({ prompt: "slow", description: "slow one", name: "slow", run_in_background: true }));
  await until(async () => !!(await childOf(f, "slow")).activeRunId);
  const resumed = await registry.dispatch("root", "subagents", spawnArgs({ prompt: "again", resume: "slow" })).then((r) => r.text, String);
  assert.match(resumed, /steer_subagent/);
  gate.resolve();
});
