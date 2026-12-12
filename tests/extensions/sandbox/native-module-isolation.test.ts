import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import type { ExtensionAPI, ExtensionToolContext, ExtensionCommandContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { NativeFeatureAccess, NativeLifecycle } from "../../../core/pi/native-coordinator.ts";
import type { NativeHostPorts, NativeSandboxPorts } from "../../../core/runtime/native-services.ts";
import type { HarnessRuntime } from "../../../core/runtime/index.ts";
import { EscalationAuthority } from "../../../extensions/sandbox/escalation.ts";
import { createNativeRetryBackend, NativeSandboxRestriction } from "../../../extensions/sandbox/native-command-backend.ts";
import { createNativeSandboxToolRegistry, createSandboxToolRegistry } from "../../../extensions/sandbox/index.ts";
import { UnsandboxedOnceExecutor } from "../../../extensions/sandbox/escalation-executor.ts";
import { revalidateAuthorization } from "../../../extensions/sandbox/registry.ts";
import { registerNativeToolOverrides } from "../../../core/pi/native-tools.ts";
import type { AuthorizedOperation } from "../../../core/policy/index.ts";
import { memoryServices, blob } from "./fixtures.ts";

test("independent jiti callback graph reaches ESM authority only through actual runtime lifetime ports", async () => {
  const require = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
  const { createJiti } = require("jiti") as { createJiti(url: string, options: { moduleCache: boolean; fsCache: boolean }): { import(path: string): Promise<unknown> } };
  const isolated = createJiti(import.meta.url, { moduleCache: false, fsCache: false });
  const registration = await isolated.import(new URL("../../../extensions/sandbox/native-registration.ts", import.meta.url).pathname) as typeof import("../../../extensions/sandbox/native-registration.ts");
  const foreignRegistry = await isolated.import(new URL("../../../extensions/sandbox/registry.ts", import.meta.url).pathname) as typeof import("../../../extensions/sandbox/registry.ts");
  const services = memoryServices(), lifetime = new AbortController(), authority = new EscalationAuthority(async id => id === "root" || id === "child-a");
  const issued = new WeakSet<AuthorizedOperation>(); services.setAfterAuthorize(proof => { issued.add(proof); });
  let runs = 0, prompts = 0, runtimeLookups = 0;
  const routes: string[] = [];
  const commands = createNativeRetryBackend({ authority, signal: lifetime.signal,
    backend: { async probe() { return { available: true }; }, async cancelFor() {}, async run() { throw new NativeSandboxRestriction({ backend: "seatbelt", evidence: "fixture restriction" }, { paths: [], hosts: [] }); } },
    full: new UnsandboxedOnceExecutor({ async probe() { throw new Error("no full bypass"); }, launch() { throw new Error("no host launch"); }, async dispose() {} }),
    async revalidateAuthorization(proof) { assert.ok(issued.has(proof)); await revalidateAuthorization(services.policy, services.workspace, proof); },
    async narrow(request, execution, decision, validateOnce, signal) {
      signal.throwIfAborted(); assert.equal(request.network, "off"); assert.ok(execution.authorization && issued.has(execution.authorization));
      assert.deepEqual(decision.hosts, ["api.example.test"]); await validateOnce(); runs++;
      return { exitCode: 0, stdout: "scoped module-boundary retry", stderr: "", termination: "exited", truncated: false };
    },
  });
  const tools = createNativeSandboxToolRegistry({ ...services, commands, escalation: authority, async putBlob(bytes) { return blob(bytes); } });
  services.current = { ...services.current, toolIds: tools.capabilities().map(capability => capability.id) };
  assert.equal(tools instanceof foreignRegistry.PolicyToolRegistry, false, "the two real JS class identities are distinct");
  const sandbox = Object.freeze<NativeSandboxPorts>({
    bindRoot: authority.bindRoot.bind(authority),
    async retry() { throw new Error("Deprecated port must not be called"); },
    async assertRouteAllowed(agentId, name, nested) { routes.push(`${agentId}:${name}:${nested}`); await tools.assertRouteAllowed(agentId, name, nested); },
  });
  const runtime: HarnessRuntime = { ...services.runtime, tools, commands, native: { apiVersion: 1, rootAgentId: "root", signal: lifetime.signal, sandbox,
    async refreshProfile() { throw new Error("unused"); }, async recover() { throw new Error("unused"); } } };
  let current = runtime;
  const definitions = new Map<string, ToolDefinition>();
  const handlers = new Map<string, ((...args: any[]) => any)[]>();
  const registeredCommands = new Map<string, { handler(args: string, context: ExtensionCommandContext): Promise<void> }>();
  const bus = new EventEmitter();
  const pi = { events: { emit(name: string, value: unknown) { bus.emit(name, value); }, on(name: string, handler: (...args: any[]) => void) { bus.on(name, handler); return () => { bus.off(name, handler); }; } },
    registerTool(tool: ToolDefinition) { definitions.set(tool.name, tool); }, registerCommand(name: string, command: { handler(args: string, context: ExtensionCommandContext): Promise<void> }) { registeredCommands.set(name, command); },
    on(name: string, handler: (...args: any[]) => any) { handlers.set(name, [...handlers.get(name) ?? [], handler]); }, setActiveTools() {},
  } as unknown as ExtensionAPI;
  let lifecycle: NativeLifecycle | undefined;
  const native: NativeFeatureAccess = { mode: "native", requireRuntime() { runtimeLookups++; return current; }, isMemoryOnly() { return false; }, onLifecycle(hooks) { lifecycle = hooks; } };
  registration.registerNativeSandbox(pi, native);
  registerNativeToolOverrides(pi, { requireRuntime: native.requireRuntime });
  const context = { cwd: process.cwd(), hasUI: true, mode: "tui", ui: {
    custom() { prompts++; throw new Error("Approval must not mount a modal"); },
    setWidget() {}, onTerminalInput() { return () => {}; },
  } } as unknown as ExtensionToolContext & ExtensionCommandContext;
  const host: NativeHostPorts = { pi, context, binding: { id: "module-isolation", file: undefined, rootAgentId: "root", cwd: context.cwd },
    history: { sessionManager: context.sessionManager, appendMetadata() {} }, reason: "startup", signal: lifetime.signal, invalidate: error => lifetime.abort(error) };
  assert.ok(lifecycle?.ready);
  const cleanup = await lifecycle.ready(runtime, host);
  try {
    const centralGuard = handlers.get("tool_call")!.at(-1)!;
    assert.equal(await centralGuard({ toolName: "read" }, context), undefined);

    const fail = async () => {
      const failed = await tools.dispatch("root", "bash", { command: "echo recorded" });
      const id = /invocation ([a-f0-9-]+)/.exec(failed.text)?.[1]; assert.ok(id); return id;
    };
    const id = await fail();
    const definition = definitions.get("bash")!;
    const args = { command: "echo recorded", sandboxApproval: { blockedInvocationId: id, reason: "exact module-boundary scope", hosts: ["api.example.test"] } };
    await assert.rejects(definition.execute("retry", args, undefined, undefined, context), /cannot verify unobscured review/);
    assert.equal(runs, 0); assert.equal(prompts, 0);
    await assert.rejects(definition.execute("replay", args, undefined, undefined, context), /spent/);
    const commandId = await fail();
    assert.deepEqual([...registeredCommands.keys()], [], "no /mcp replacement");
    assert.ok(!definitions.has("sandbox_retry"));
    await assert.rejects(definition.execute("deny", { ...args, sandboxApproval: { ...args.sandboxApproval, blockedInvocationId: commandId } }, undefined, undefined, context), /cannot verify unobscured review/);
    assert.equal(prompts, 0); assert.equal(runs, 0);

    // A separately loaded managed child callback also forwards to the SAME actual
    // root lifetime port/UI, never its own module's registry map or a child approval UI.
    const isolatedAdapter = await isolated.import(new URL("../../../extensions/sandbox/pi-adapter.ts", import.meta.url).pathname) as typeof import("../../../extensions/sandbox/pi-adapter.ts");
    const rootPolicy = services.current;
    const childTools = createSandboxToolRegistry({ ...services, commands, async putBlob(bytes) { return blob(bytes); } });
    services.current = { ...rootPolicy, agentId: "child-a", toolIds: childTools.capabilities().map(c => c.id) };
    const childRuntime: HarnessRuntime = { ...runtime, scope: { ...runtime.scope, agentId: "child-a" }, tools: childTools };
    const childDefinitions = new Map<string, ToolDefinition>(), childHandlers = new Map<string, (...args: any[]) => any>();
    const childPi = { registerTool(tool: ToolDefinition) { childDefinitions.set(tool.name, tool); },
      on(name: string, handler: (...args: any[]) => any) { childHandlers.set(name, handler); }, setActiveTools() {},
    } as unknown as ExtensionAPI;
    await isolatedAdapter.registerSandboxExtension(childPi, childRuntime);
    try {
      const failedChild = await childTools.dispatch("child-a", "bash", { command: "echo child recorded" });
      const childId = /invocation ([a-f0-9-]+)/.exec(failedChild.text)?.[1]; assert.ok(childId);
      assert.equal(await childHandlers.get("tool_call")!({ toolName: "bash" }), undefined);
      await assert.rejects(childDefinitions.get("bash")!.execute("child-retry", { command: "echo child recorded", sandboxApproval: { blockedInvocationId: childId, reason: "root user decides for child", hosts: ["api.example.test"] } }, undefined, undefined, context), /cannot verify unobscured review/);
      assert.equal(runs, 0); assert.equal(prompts, 0);
      assert.ok(routes.includes("child-a:bash:false"));
    } finally { await childHandlers.get("session_shutdown")!(); services.current = rootPolicy; }

    // Removing native ports must not let an isolated registry masquerade as the root binding.
    const { native: _ports, ...withoutPorts } = runtime; current = withoutPorts;
    assert.equal(await centralGuard({ toolName: "read" }, context), undefined, "the central guard consults current runtime policy, not the isolated registry");
    await assert.rejects(async () => lifecycle!.ready!(withoutPorts, host), /lifetime ports unavailable/);
    assert.ok(runtimeLookups >= 4, "runtime-backed callbacks resolve the current runtime");
  } finally {
    if (typeof cleanup === "function") await cleanup(); lifetime.abort();
  }
});
