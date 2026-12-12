import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { ContractError, FeaturePendingError } from "../../core/errors.ts";
import { defineManagedExtension, definePendingExtension, EXTENSION_IDS, getNativeCoordinator, PI_VERSION } from "../../core/pi/index.ts";
import type { ExtensionAPI, InlineExtension, ManagedPiStart, PiHostAdapter } from "../../core/pi/index.ts";
import type { HarnessRuntime } from "../../core/runtime/index.ts";
import { launchManaged } from "../../core/runtime/launcher.ts";
import type { RunnerRegistry } from "../../core/sessions/index.ts";
import { testLifetime, testScope, testServices, unavailableService } from "../helpers/runtime.ts";

function runners(closeAll: () => Promise<void>): RunnerRegistry {
  return {
    for() { throw new Error("No runner in startup-only tests"); },
    async startChild() { throw new Error("No child in startup-only tests"); },
    async openExistingSession() { throw new Error("No session in startup-only tests"); },
    closeAll,
  };
}

async function register(extensions: readonly InlineExtension[]): Promise<void> {
  for (const extension of extensions) {
    await (typeof extension === "function" ? extension : extension.factory)(unavailableService<ExtensionAPI>("pi"));
  }
}

test("launcher: ordinary native discovery synchronously registers shared guards without starting another root; missing bootstrap denies execution", async () => {
  const bus = new EventEmitter();
  const handlers = new Map<string, ((event: any, context: ExtensionContext) => any)[]>();
  const tools = new Map<string, ToolDefinition>();
  const api = {
    events: {
      emit(name: string, data: unknown) { bus.emit(name, data); },
      on(name: string, handler: (data: unknown) => void) {
        bus.on(name, handler); return () => { bus.off(name, handler); };
      },
    },
    on(name: string, handler: (event: any, context: ExtensionContext) => any) {
      handlers.set(name, [...handlers.get(name) ?? [], handler]); return () => {};
    },
    registerTool(tool: ToolDefinition) { tools.set(tool.name, tool); },
    registerCommand() {},
    getAllTools() { return [...tools.values()].map((tool) => ({ name: tool.name, parameters: tool.parameters })); },
  };
  // Discovery has only registration APIs. Any attempt to start/control a root or access
  // another unconfigured Pi service fails this test instead of silently succeeding.
  const pi = new Proxy(api, { get(target, property, receiver) {
    if (!Reflect.has(target, property)) throw new Error(`Unexpected discovery API: ${String(property)}`);
    return Reflect.get(target, property, receiver);
  } }) as unknown as ExtensionAPI;
  let nativeRegistrations = 0;
  for (const id of EXTENSION_IDS) {
    const extension = defineManagedExtension(id, () => { assert.fail("ordinary discovery must not invoke managed startup"); }, () => { nativeRegistrations++; });
    assert.equal(extension(pi), undefined, "native registration must finish synchronously");
  }
  assert.equal(nativeRegistrations, EXTENSION_IDS.length);
  assert.deepEqual([...tools.keys()].sort(), ["bash", "edit", "find", "grep", "ls", "powershell", "read", "write"]);
  for (const name of ["session_start", "session_shutdown", "tool_call", "user_bash"]) assert.equal(handlers.get(name)?.length, 1);
  const coordinator = getNativeCoordinator(pi);
  assert.equal(coordinator.state, "collecting", "discovery must not bootstrap a second root");
  const context = { cwd: process.cwd(), hasUI: false,
    sessionManager: { getSessionId: () => "native-root", getSessionFile: () => "/sessions/native-root.jsonl" },
  } as ExtensionContext;
  await handlers.get("session_start")![0]!({ type: "session_start", reason: "startup" }, context);
  assert.equal(coordinator.state, "unavailable");
  assert.ok(coordinator.error instanceof Error, "missing bootstrap must retain its startup failure");

  await assert.rejects(() => tools.get("read")!.execute("read-1", { path: "secret" }, undefined, undefined,
    context as Parameters<ToolDefinition["execute"]>[4]), /unavailable/);
  const shell = handlers.get("user_bash")![0]!({ command: "echo unsafe" }, context);
  assert.ok(shell.operations, "missing bootstrap must not fall back to native host shell");
  await assert.rejects(() => shell.operations.exec("echo unsafe", context.cwd, {
    onData() { assert.fail("unavailable shell must not execute or emit command output"); },
  }), /unavailable/);
  await handlers.get("session_shutdown")![0]!({ type: "session_shutdown", reason: "quit" }, context);
});

test("launcher: services precede host loading; one immutable runtime is injected", async () => {
  const order: string[] = [];
  const seen: HarnessRuntime[] = [];
  let startup: ManagedPiStart | undefined;
  const scope = { ...testScope(), configuration: { ...testScope().configuration, extensionIds: ["sandbox", "tool-profiles"] } };
  const extensions = ["sandbox", "tool-profiles"] as const;
  const launch = await launchManaged({
    mode: "interactive", scope,
    extensions: extensions.map((id) => defineManagedExtension(id, (_pi, runtime) => { seen.push(runtime); })),
    async createServices(received) {
      assert.equal(received.agentId, "root");
      order.push("services");
      return testLifetime(testServices({ runners: runners(async () => { order.push("runners-closed"); }) }), async () => { order.push("disposed"); });
    },
    host: {
      version: PI_VERSION,
      async start(request) {
        order.push("host");
        startup = request;
        await register(request.extensions);
        return { async wait() {}, async close() { order.push("host-closed"); } };
      },
    },
  });
  assert.deepEqual(order, ["services", "host"]);
  assert.equal(seen.length, 2);
  assert.ok(seen.every((runtime) => runtime === launch.runtime));
  assert.equal(Object.isFrozen(launch.runtime), true);
  assert.equal(Object.isFrozen(launch.runtime.scope.configuration.extensionIds), true);
  assert.deepEqual(startup?.nativeOptions, { noTools: "all", tools: [] });
  assert.equal(startup?.startupPolicy.hostShell, "forbidden");
  assert.equal(startup?.startupPolicy.resourceDiscovery, "disabled");
  await launch.wait();
  const closeA = launch.close();
  const closeB = launch.close();
  assert.equal(closeA, closeB);
  await closeA;
  assert.deepEqual(order, ["services", "host", "host-closed", "runners-closed", "disposed"]);
  await assert.rejects(register(startup!.extensions), /runtime is closed/);
});

test("launcher: rejects incompatible Pi, pending entries, duplicate IDs and config mismatch before creating services", async () => {
  let prepared = 0;
  const ready = defineManagedExtension("sandbox", () => {});
  const host: PiHostAdapter = { version: PI_VERSION, async start() { throw new Error("must not start"); } };
  const createServices = async () => { prepared++; return testLifetime(testServices()); };
  const base = { mode: "rpc" as const, scope: testScope(), extensions: [ready], host, createServices };
  await assert.rejects(launchManaged({ ...base, host: { ...host, version: "1.4.1" } }), ContractError);
  await assert.rejects(launchManaged({ ...base, extensions: [definePendingExtension("sandbox")] }), FeaturePendingError);
  await assert.rejects(launchManaged({ ...base, extensions: [ready, ready] }), /Duplicate/);
  await assert.rejects(launchManaged({ ...base, extensions: [] }), /pinned configuration/);
  assert.equal(prepared, 0);
});

test("launcher: startup failures release runners and private resources", async () => {
  const cleaned: string[] = [];
  const failure = new Error("strict resource loader failed");
  await assert.rejects(launchManaged({
    mode: "rpc", scope: testScope(), extensions: [defineManagedExtension("sandbox", () => {})],
    async createServices() {
      return testLifetime(testServices({ runners: runners(async () => { cleaned.push("runners"); }) }), async () => { cleaned.push("store"); });
    },
    host: { version: PI_VERSION, async start() { throw failure; } },
  }), (error: unknown) => error === failure);
  assert.deepEqual(cleaned, ["runners", "store"]);
});

test("launcher: cleanup attempts every owner even when host close fails", async () => {
  const cleaned: string[] = [];
  const launch = await launchManaged({
    mode: "rpc", scope: testScope(), extensions: [defineManagedExtension("sandbox", () => {})],
    async createServices() {
      return testLifetime(testServices({ runners: runners(async () => { cleaned.push("runners"); }) }), async () => { cleaned.push("store"); });
    },
    host: {
      version: PI_VERSION,
      async start() { return { async wait() {}, async close() { throw new Error("host close failed"); } }; },
    },
  });
  await assert.rejects(launch.close(), AggregateError);
  assert.deepEqual(cleaned, ["runners", "store"]);
});
