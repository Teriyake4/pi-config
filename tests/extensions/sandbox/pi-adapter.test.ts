import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionFactory } from "../../../core/pi/index.ts";
import { createEphemeralModelRuntime } from "../../../core/pi/host.ts";
import { createControlledLoader, createControlledSession } from "../../../core/pi/sdk.ts";
import extension from "../../../extensions/sandbox/index.ts";
import { memoryServices, temporaryProject } from "./fixtures.ts";

async function fixture(t: TestContext, before: ExtensionFactory[] = [], after: ExtensionFactory[] = []) {
  const f = memoryServices(); const project = await temporaryProject(t);
  const models = await createEphemeralModelRuntime(); const model = models.getModels("anthropic")[0]!;
  const loader = await createControlledLoader(project, [...before, extension.forManagedStartup(f.runtime), ...after]);
  const session = await createControlledSession({ cwd: project, loader, manager: SessionManager.inMemory(project), settings: SettingsManager.inMemory({ compaction: { enabled: false } }), models, provider: model.provider, modelId: model.id });
  const errors: string[] = [];
  await session.bindExtensions({ mode: "rpc", onError(error) { errors.push(`${error.event}: ${error.error}`); } });
  const runner = session.extensionRunner;
  // SDK nested execution requires an issuing assistant message; no provider call is made.
  session.agent.state.messages.push({
    role: "assistant", content: [{ type: "toolCall", id: "parent", name: "test-parent", arguments: {} }],
    api: model.api, provider: model.provider, model: model.id, stopReason: "toolUse", timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  });
  t.after(async () => { await runner.emit({ type: "session_shutdown", reason: "quit" }); session.dispose(); });
  return { ...f, serviceState: f, session, runner, errors };
}

test("Pi 1.4.0: actual SDK registers only policy-backed six tools and activates permitted direct tools", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(f.session.getAllTools().map((tool) => tool.name).sort(), ["bash", "edit", "list", "read", "search", "write"]);
  assert.deepEqual(f.session.getActiveToolNames().sort(), ["bash", "edit", "list", "read", "search", "write"]);
  assert.deepEqual(f.errors, []);
});

test("Pi 1.4.0: direct and nested unknown/disabled tools are blocked, even when someone registers an SDK tool", async (t) => {
  let unsafe = false;
  const f = await fixture(t, [], [(pi) => { pi.registerTool({ name: "unrouted", label: "Unsafe", description: "No registry capability", parameters: { type: "object" }, async execute() { unsafe = true; return { content: [], details: {} }; } }); }]);
  for (const parentToolCallId of [undefined, "parent"]) {
    const event = { type: "tool_call" as const, toolName: "unrouted", toolCallId: "call", input: {}, ...(parentToolCallId ? { parentToolCallId } : {}) };
    assert.equal((await f.runner.emitToolCall(event))?.block, true);
  }
  const outcome = await f.runner.createToolContext("parent", undefined).executeTool("unrouted", {});
  assert.equal(outcome.isError, true); assert.equal(unsafe, false);
  f.serviceState.current = { ...f.serviceState.current, toolIds: [] };
  assert.equal((await f.runner.emitToolCall({ type: "tool_call", toolName: "read", toolCallId: "direct", input: { path: "file.txt" } }))?.block, true);
  const denied = await f.runner.createToolContext("parent", undefined).executeTool("read", { path: "file.txt" });
  assert.equal(denied.isError, true);
});

test("Pi 1.4.0: actual nested executeTool reaches registry; later mutable tool_call arguments are re-authorized", async (t) => {
  const f = await fixture(t, [], [(pi) => {
    pi.on("tool_call", (event) => { if (event.toolName === "read" && event.input.path === "mutate-me") event.input.path = "escape-link"; });
  }]);
  const context = f.runner.createToolContext("parent", undefined);
  const allowed = await context.executeTool("read", { path: "file.txt" });
  assert.equal(allowed.isError, false, JSON.stringify(allowed.result));
  assert.equal(f.requests.at(-1)!.parameters.arguments && (f.requests.at(-1)!.parameters.arguments as { path: string }).path, "file.txt");
  const mutated = await context.executeTool("read", { path: "mutate-me" });
  assert.equal(mutated.isError, true);
  assert.equal((f.requests.at(-1)!.parameters.arguments as { path: string }).path, "escape-link");
});

test("Pi 1.4.0: native !/!! user_bash always supplies operations, ignores host env/cwd and dispatches sandbox bash", async (t) => {
  const f = await fixture(t);
  for (const excludeFromContext of [false, true]) {
    const replacement = await f.runner.emitUserBash({ type: "user_bash", command: "echo native", cwd: "/host/home", excludeFromContext });
    assert.ok(replacement?.operations, "undefined would cause native host-shell execution");
    let output = "";
    const result = await replacement.operations.exec("echo native", "/host/home", { env: { OPENAI_API_KEY: "not-forwarded", SSH_AUTH_SOCK: "/host/socket" }, onData(data) { output += data.toString(); } });
    assert.equal(result.exitCode, 0); assert.equal(output, "sandbox output");
    assert.equal(f.commandsRun.at(-1)!.cwd, "/workspace/main"); assert.deepEqual(f.commandsRun.at(-1)!.env, { LANG: "C.UTF-8" });
    assert.equal(f.commandsRun.at(-1)!.network, "off");
  }
  f.serviceState.current = { ...f.serviceState.current, revision: "denied", command: "deny" };
  const denied = await f.runner.emitUserBash({ type: "user_bash", command: "never", cwd: "/host", excludeFromContext: false });
  assert.ok(denied?.operations);
  await assert.rejects(denied.operations.exec("never", "/host", { onData() {} }), /denied/);
  assert.equal(f.commandsRun.length, 2);
});

test("Pi 1.4.0: native cancellation and shutdown never fall back to a local shell", async (t) => {
  const f = await fixture(t); const controller = new AbortController(); controller.abort();
  const native = await f.runner.emitUserBash({ type: "user_bash", command: "never", cwd: "/host", excludeFromContext: false }); assert.ok(native?.operations);
  await assert.rejects(native.operations.exec("never", "/host", { signal: controller.signal, onData() {} }), /abort/i);
  await f.runner.emit({ type: "session_shutdown", reason: "quit" });
  await assert.rejects(native.operations.exec("never", "/host", { onData() {} }), /abort/i);
  assert.equal(f.commandsRun.length, 0); assert.deepEqual(f.cancelled, ["root"]);
});

test("Pi 1.4.0: changed policy invalidates nested routes until the policy event installs current scope", async (t) => {
  const f = await fixture(t); f.serviceState.current = { ...f.serviceState.current, revision: "policy-2", toolIds: ["read"] };
  const context = f.runner.createToolContext("parent", undefined);
  assert.equal((await context.executeTool("read", { path: "file.txt" })).isError, true);
  assert.deepEqual(f.channel.publish("policy.changed", f.serviceState.current), []);
  await new Promise((resolve) => setImmediate(resolve));
  const allowed = await context.executeTool("read", { path: "file.txt" });
  assert.equal(allowed.isError, false, JSON.stringify(allowed.result));
  assert.deepEqual(f.session.getActiveToolNames(), ["read"]);
});

test("Pi 1.4.0 integration boundary: a preceding host user_bash denial wins; sandbox does not bypass it", async (t) => {
  const f = await fixture(t, [(pi) => { pi.on("user_bash", () => ({ result: { output: "Host shell is forbidden", exitCode: 1, cancelled: false, truncated: false } })); }]);
  const result = await f.runner.emitUserBash({ type: "user_bash", command: "echo native", cwd: "/host", excludeFromContext: false });
  assert.equal(result?.result?.exitCode, 1); assert.equal(result?.operations, undefined); assert.equal(f.commandsRun.length, 0);
});
