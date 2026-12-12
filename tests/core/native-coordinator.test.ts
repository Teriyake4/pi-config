import { onNativeEvent } from "../../core/pi/native-root.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createExtensionRuntime } from "@earendil-works/pi-coding-agent";
import type { Extension, ExtensionAPI, ExtensionContext, ExtensionFactory, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { defineManagedExtension, EXTENSION_IDS } from "../../core/pi/index.ts";
import { getNativeCoordinator, nativeSessionBinding, NativeCoordinator } from "../../core/pi/native-coordinator.ts";
import { assembleNativeRuntime, createNativeServiceFactory } from "../../core/runtime/native-services.ts";
import type { HarnessEvents, HarnessRuntime } from "../../core/runtime/index.ts";
import type { NativeHostPorts, NativeServiceInputs } from "../../core/runtime/native-services.ts";
import type { AgentRunner, RunnerRegistry } from "../../core/sessions/index.ts";
import { createEventChannel } from "../../core/events.ts";

function fixture() {
  const bus = new EventEmitter();
  const handlers = new Map<string, ((event: any, context: ExtensionContext) => any)[]>();
  const tools = new Map<string, ToolDefinition>();
  const renderers: ((name: string, next: () => unknown) => unknown)[] = [];
  let active: string[] = [];
  const api = () => ({
    events: { emit: (name: string, data: unknown) => { bus.emit(name, data); }, on: (name: string, fn: (data: unknown) => void) => {
      bus.on(name, fn); return () => { bus.off(name, fn); };
    } },
    on: (name: string, handler: (event: any, context: ExtensionContext) => any) => {
      handlers.set(name, [...handlers.get(name) ?? [], handler]); return () => {};
    },
    registerCommand() {},
    registerTool: (tool: ToolDefinition) => { tools.set(tool.name, tool); },
    setActiveTools(names: string[]) { active = [...names]; },
    getActiveTools() { return active; },
    getAllTools() { return [...tools.values()].map(tool => ({ name: tool.name, exposure: tool.exposure ?? "direct", parameters: tool.parameters })); },
    registerToolRenderer(renderer: (typeof renderers)[number]) { renderers.push(renderer); },
    getSettings: () => ({}),
  }) as unknown as ExtensionAPI;
  const context = (id = "a", file: string | undefined | null = `/sessions/${id}.jsonl`) => ({
    cwd: "/project", hasUI: false, mode: "tui",
    sessionManager: { getSessionId: () => id, getSessionFile: () => file === null ? undefined : file, getCwd: () => "/project" },
  }) as ExtensionContext;
  const emit = async (name: string, event: unknown, ctx = context()) => {
    const results = [];
    for (const handler of handlers.get(name) ?? []) results.push(await handler(event, ctx));
    return results;
  };
  return { api, context, emit, handlers, tools, renderers };
}
function runtime(ctx: ExtensionContext): HarnessRuntime {
  const rootAgentId = nativeSessionBinding(ctx).rootAgentId;
  const binding = nativeSessionBinding(ctx);
  const workingCopyId = "test-copy";
  return { scope: { agentId: rootAgentId, rootAgentId, workingCopyId },
    sessions: { async requireAgent(id: string) { return { id, workingCopyId, session: { id: binding.id, file: binding.file } }; } },
    tools: { dispatch: async (_agent: string, name: string) => ({ text: `policy:${name}` }) } } as unknown as HarnessRuntime;
}
function collect(coordinator: NativeCoordinator, pi: ExtensionAPI, ready?: () => void | (() => void)) {
  for (const id of EXTENSION_IDS) coordinator.register(id, pi, (_pi, access) => access.onLifecycle({ ready: () => ready?.() }));
}

test("ordinary discovery collects six default modules through shared public bus, without managed registration", async () => {
  const f = fixture();
  let legacy = 0;
  for (const id of EXTENSION_IDS) await defineManagedExtension(id, () => { legacy++; }, () => {})(f.api());
  assert.equal(legacy, 0);
  assert.equal(f.handlers.get("session_start")?.length, 1);
  assert.deepEqual([...f.tools.keys()].sort(), ["bash", "edit", "find", "grep", "ls", "powershell", "read", "write"]);
  assert.equal(getNativeCoordinator(f.api()), getNativeCoordinator(f.api()));
  await f.emit("session_start", { reason: "startup" });
  const blocked = await f.emit("tool_call", { toolName: "read" });
  assert.equal(blocked[0].block, true);
  assert.match(blocked[0].reason, /realpath/);
  await assert.rejects(() => f.tools.get("read")!.execute("t", { path: "secret" }, undefined, undefined, f.context() as any), /unavailable/);
  const shell = await f.emit("user_bash", { command: "echo unsafe" });
  assert.equal(shell[0].result, undefined);
  assert.ok(shell[0].operations, "unavailable bootstrap must still replace host shell operations");
  await assert.rejects(() => shell[0].operations.exec("echo unsafe", "/project", {
    onData() { assert.fail("unavailable gateway must not emit command output"); },
  }), /unavailable/);
});

test("memory-only session skips native bootstrap and strips tool declarations without changing chat hooks", async () => {
  const f = fixture(); const pi = f.api(); const c = getNativeCoordinator(pi); let creates = 0, ready = 0;
  c.register("sandbox", pi, (_pi, access) => access.onLifecycle({ ready: () => { ready++; } }));
  c.configure(async () => { creates++; throw new Error("must not bootstrap"); });
  const ctx = f.context("ephemeral", null);
  await c.start(pi, ctx, "startup");
  assert.equal(c.state, "memory-only"); assert.equal(creates, 0); assert.equal(ready, 0);
  assert.equal(c.isMemoryOnly(ctx), true);
  assert.throws(() => c.requireRuntime(ctx), /memory-only session; load tool-profiles/);
  const messages = [{ role: "system", content: "", timestamp: 1, toolsAdded: [{ name: "read" }, { name: "foreign" }] }];
  const result = await f.emit("context_with_system", { messages }, ctx);
  assert.equal(result.filter(item => item?.messages).at(-1)?.messages[0]?.toolsAdded, undefined);
  assert.equal((await f.emit("tool_call", { toolName: "read" }, ctx))[0].block, true);
  const shell = (await f.emit("user_bash", { command: "echo denied", cwd: ctx.cwd }, ctx))[0];
  assert.ok(shell.operations, "the native extension must replace Pi's host shell route");
  await assert.rejects(() => shell.operations.exec("echo denied", ctx.cwd, { onData() { assert.fail("headless shell emitted output"); } }), /active native Pi TUI/);
  await c.start(pi, f.context("persistent", "/sessions/persistent.jsonl"), "new");
  assert.equal(c.isMemoryOnly(ctx), false);
  await c.dispose();
});

test("native event bridge rejects same-ID stale memory managers, wrong cwd/file/ID and aborted lifetime", async () => {
  const f = fixture();
  const pi = f.api();
  const controller = new AbortController();
  const context = f.context("same-id", null);
  const mutable = { id: "same-id", file: undefined as string | undefined, cwd: context.cwd };
  Object.assign(context.sessionManager, { getSessionId: () => mutable.id, getSessionFile: () => mutable.file, getCwd: () => mutable.cwd });
  const host: NativeHostPorts = { pi, context, binding: nativeSessionBinding(context), reason: "startup", signal: controller.signal, invalidate: error => controller.abort(error),
    history: { sessionManager: context.sessionManager, appendMetadata() { assert.fail("no history"); } } };
  let delivered = 0, firstEvents = 0, ordinaryBefore = 0;
  const off = onNativeEvent(host, "agent_settled", () => { delivered++; });
  const offFirst = onNativeEvent(host, "before_agent_start", () => { firstEvents++; }, { allowBindingMismatch: () => firstEvents === 0 });
  const offOrdinaryBefore = onNativeEvent(host, "before_agent_start", () => { ordinaryBefore++; });
  await f.emit("agent_settled", {}, f.context("same-id", null));
  await f.emit("agent_settled", {}, { ...context, cwd: "/other" });
  mutable.cwd = "/other"; await f.emit("agent_settled", {}, context); mutable.cwd = context.cwd;
  mutable.file = "/sessions/replacement.jsonl"; await f.emit("agent_settled", {}, context); mutable.file = undefined;
  mutable.id = "replacement"; await f.emit("agent_settled", {}, context);
  await f.emit("before_agent_start", {}, context); // Memory listeners never receive the persistent-only mismatch exemption.
  assert.equal(firstEvents, 0);
  assert.equal(ordinaryBefore, 0);
  mutable.id = "same-id";
  await f.emit("before_agent_start", {}, context);
  assert.equal(ordinaryBefore, 1);

  const persistent = f.context("bound", "/sessions/bound.jsonl");
  const persistentMutable = { id: "bound", file: "/sessions/bound.jsonl", cwd: persistent.cwd };
  Object.assign(persistent.sessionManager, { getSessionId: () => persistentMutable.id, getSessionFile: () => persistentMutable.file, getCwd: () => persistentMutable.cwd });
  const persistentController = new AbortController();
  const persistentHost: NativeHostPorts = { pi, context: persistent, binding: nativeSessionBinding(persistent), reason: "startup", signal: persistentController.signal,
    invalidate: error => persistentController.abort(error), history: { sessionManager: persistent.sessionManager, appendMetadata() {} } };
  let persistentFirst = 0;
  const offPersistent = onNativeEvent(persistentHost, "before_agent_start", () => { persistentFirst++; }, { allowBindingMismatch: () => persistentFirst === 0 });
  persistentMutable.id = "replaced";
  await f.emit("before_agent_start", {}, persistent);
  assert.equal(persistentFirst, 1);
  assert.equal(delivered, 0);
  await f.emit("agent_settled", {}, context);
  assert.equal(delivered, 1);
  controller.abort();
  await f.emit("agent_settled", {}, context);
  assert.equal(delivered, 1);
  off(); offFirst(); offOrdinaryBefore(); offPersistent();
});

test("memory workspace failure keeps tool-free chat, generic renderers and exact manual shell admission", async () => {
  const f = fixture(); const pi = f.api(); const coordinator = getNativeCoordinator(pi);
  coordinator.register("tool-profiles", pi, () => {});
  coordinator.configure(async () => { throw new Error("workspace lock held"); });
  const ctx = { ...f.context("memory", null), hasUI: true, ui: { notify() {} } } as unknown as ExtensionContext;
  await coordinator.start(pi, ctx, "startup");
  assert.equal(coordinator.state, "memory-only");
  assert.throws(() => coordinator.requireRuntime(ctx), /workspace lock held.*\/reload/);
  assert.equal(f.renderers[0]!("edit", () => assert.fail("stock renderer should stay off")), undefined);
  pi.setActiveTools(["write"]);
  const projected = await f.emit("context_with_system", { messages: [{ role: "system", content: "", timestamp: 1, toolsAdded: [{ name: "write" }] }] }, ctx);
  assert.equal(projected.at(-1)?.messages[0].toolsAdded, undefined);
  assert.deepEqual(pi.getActiveTools(), []);
  assert.equal((await f.emit("tool_call", { toolName: "write" }, ctx))[0].block, true);
  const [{ operations }] = await f.emit("user_bash", { command: "echo admitted", cwd: ctx.cwd }, ctx);
  assert.ok(operations);
  await assert.rejects(operations.exec("echo changed", ctx.cwd, { onData() {} }), /does not match/);
  await coordinator.dispose();
});

test("memory-only shell requires the live TUI binding, exact command and both cwds", async () => {
  const f = fixture(); const pi = f.api(); const c = getNativeCoordinator(pi);
  const ctx = { ...f.context("ephemeral", null), hasUI: true };
  await c.start(pi, ctx, "startup");
  const event = { command: "echo exact", cwd: ctx.cwd, excludeFromContext: true };
  const onData = () => assert.fail("rejected route emitted output");
  const operations = async (context: ExtensionContext, request = event) => (await f.emit("user_bash", request, context))[0].operations;
  for (const [context, request] of [
    [{ ...ctx, mode: "rpc" as const }, event],
    [{ ...ctx, cwd: "/other" }, event],
    [{ ...ctx, sessionManager: f.context("ephemeral", null).sessionManager }, event],
    [{ ...f.context("stale", null), hasUI: true }, event],
    [ctx, { ...event, cwd: "/other" }],
  ] as const) {
    const denied = await operations(context, request);
    await assert.rejects(denied.exec(event.command, ctx.cwd, { onData }), /active native Pi TUI/);
  }
  const admitted = await operations(ctx);
  await assert.rejects(admitted.exec("different command", ctx.cwd, { onData }), /does not match the admitted TUI invocation/);
  await assert.rejects(admitted.exec(event.command, "/other", { onData }), /does not match the admitted TUI invocation/);
  await c.start(pi, ctx, "new"); // Even an identical replacement invalidates previously returned operations.
  await assert.rejects(admitted.exec(event.command, ctx.cwd, { onData }), /closed or replaced/);
  await c.dispose();
});

test("bootstrap once, lifecycle cleanup in reverse, new/fork/resume rebind, stable resumed IDs", async () => {
  const f = fixture();
  const pi = f.api();
  const c = getNativeCoordinator(pi);
  let creates = 0, closes = 0, ready = 0, cleaned = 0;
  collect(c, pi, () => { ready++; return () => { cleaned++; }; });
  c.configure(createNativeServiceFactory(async (host) => {
    creates++; return { runtime: runtime(host.context), async dispose() { closes++; } };
  }));
  await Promise.all([c.start(pi, f.context(), "startup"), c.start(pi, f.context(), "startup")]);
  await c.start(pi, f.context(), "startup");
  assert.equal(creates, 1); assert.equal(ready, 6);
  assert.equal(c.requireRuntime(f.context()).scope.agentId, nativeSessionBinding(f.context()).rootAgentId);
  const output = await f.tools.get("read")!.execute("t", { path: "x" }, undefined, undefined, f.context() as any);
  assert.deepEqual(output.content, [{ type: "text", text: "policy:read" }]);
  const shell = (await f.emit("user_bash", { command: "echo persistent" }))[0];
  let shellOutput = "";
  await shell.operations.exec("echo persistent", "/project", { onData: (data: Buffer) => { shellOutput += data.toString(); } });
  assert.equal(shellOutput, "policy:bash");
  for (const [reason, id] of [["new", "b"], ["fork", "c"], ["resume", "a"]] as const) {
    await c.start(pi, f.context(id), reason);
    assert.equal(c.requireRuntime(f.context(id)).scope.agentId, nativeSessionBinding(f.context(id)).rootAgentId);
  }
  assert.equal(creates, 4); assert.equal(closes, 3); assert.equal(cleaned, 18);
  assert.throws(() => c.requireRuntime(f.context("other")), /unavailable/);
  await c.dispose(); await c.dispose();
  assert.equal(closes, 4); assert.equal(cleaned, 24);
});

test("stale root metadata lookup cannot publish readiness or mutate replacement state", async () => {
  const f = fixture(), pi = f.api(), coordinator = new NativeCoordinator();
  let entered!: () => void, failLookup!: (error: Error) => void;
  const atLookup = new Promise<void>(resolve => { entered = resolve; });
  const lookup = new Promise<never>((_resolve, reject) => { failLookup = reject; });
  const notices: string[] = [];
  for (const id of EXTENSION_IDS) coordinator.register(id, pi, () => {});
  let factories = 0;
  coordinator.configure(async host => {
    const rt = runtime(host.context);
    if (++factories === 1) rt.sessions.requireAgent = async () => { entered(); return lookup; };
    return { runtime: rt, async dispose() {} };
  });
  const oldContext = { ...f.context("a"), hasUI: true, ui: { notify(text: string) { notices.push(text); } } } as unknown as ExtensionContext;
  const replacement = f.context("replacement");
  const oldStart = coordinator.start(pi, oldContext, "startup");
  await atLookup;
  const replacementStart = coordinator.start(pi, replacement, "new");
  failLookup(new Error("obsolete root lookup failed"));
  await Promise.all([oldStart, replacementStart]);
  assert.equal(coordinator.state, "ready");
  assert.equal(coordinator.requireRuntime(replacement).scope.agentId, nativeSessionBinding(replacement).rootAgentId);
  assert.deepEqual(notices, []);
  await coordinator.dispose();
});

test("cwd changed during final root lookup is re-read before ready", async () => {
  const f = fixture(), pi = f.api(), coordinator = new NativeCoordinator();
  const context = f.context();
  for (const id of EXTENSION_IDS) coordinator.register(id, pi, () => {});
  coordinator.configure(async host => {
    const rt = runtime(host.context);
    rt.sessions.requireAgent = async id => {
      (host.context as unknown as { cwd: string }).cwd = "/replacement-cwd";
      return { id, workingCopyId: rt.scope.workingCopyId, session: { id: host.binding.id, file: host.binding.file } } as never;
    };
    return { runtime: rt, async dispose() {} };
  });
  await coordinator.start(pi, context, "startup");
  assert.equal(coordinator.state, "unavailable");
  assert.match(String(coordinator.error), /root session changed during startup/);
  await coordinator.dispose();
});

test("a root replaced by the final ready hook is rejected before ready", async () => {
  const f = fixture(), pi = f.api(), coordinator = new NativeCoordinator();
  let id = "a";
  const original = f.context();
  const context = { ...original, sessionManager: { getSessionId: () => id, getSessionFile: () => `/sessions/${id}.jsonl`, getCwd: () => "/project" } } as ExtensionContext;
  coordinator.register("edit-review", pi, (_pi, access) => access.onLifecycle({ ready() { id = "replacement"; } }));
  coordinator.configure(async host => ({ runtime: runtime(host.context), async dispose() {} }));
  await coordinator.start(pi, context, "startup");
  assert.equal(coordinator.state, "unavailable");
  assert.match(String(coordinator.error), /root session changed during startup/);
  await coordinator.dispose();
});

test("a single feature starts; duplicate/native-unmigrated registrations and failed ready hooks fail closed", async () => {
  const f = fixture(); const pi = f.api();
  const single = new NativeCoordinator();
  single.register("edit-review", pi, () => {});
  single.configure(async host => {
    assert.deepEqual(host.featureIds, ["edit-review"]);
    return { runtime: runtime(host.context), async dispose() {} };
  });
  await single.start(pi, f.context(), "startup");
  assert.equal(single.state, "ready");
  await single.dispose();
  const c = new NativeCoordinator();
  c.register("sandbox", pi);
  assert.throws(() => c.register("sandbox", pi), /Duplicate/);
  await c.start(pi, f.context(), "startup");
  assert.match(String(c.error), /Native adapter not registered/);
  const failed = new NativeCoordinator(); let closes = 0;
  for (const id of EXTENSION_IDS) failed.register(id, pi, (_pi, access) => access.onLifecycle({ ready() { throw new Error("hook failure"); } }));
  failed.configure(async () => ({ runtime: runtime(f.context()), async dispose() { closes++; } }));
  await failed.start(pi, f.context(), "startup");
  assert.equal(failed.state, "unavailable"); assert.equal(closes, 1);
  assert.throws(() => failed.requireRuntime(f.context()), /hook failure/);
});

test("shutdown during preparation aborts, disposes late lifetime, and reload gets a new coordinator", async () => {
  const f = fixture(); const pi = f.api(); const c = getNativeCoordinator(pi);
  collect(c, pi);
  let release!: () => void, closes = 0;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const preparing = new Promise<void>((resolve) => { started = resolve; });
  c.configure(async (host) => { started(); await gate; assert.equal(host.signal.aborted, true);
    return { runtime: runtime(host.context), async dispose() { closes++; } }; });
  const pending = c.start(pi, f.context(), "startup");
  await preparing;
  const shutdown = f.emit("session_shutdown", { reason: "reload" });
  release(); await pending; await shutdown;
  assert.equal(closes, 1); assert.equal(c.state, "disposed");
  await assert.rejects(() => c.start(pi, f.context(), "reload"), /disposed/);
  assert.notEqual(getNativeCoordinator(f.api()), c);
});

test("replacement shutdown during preparation suspends and rearms retained callbacks without publishing late services", async () => {
  const f = fixture(); const pi = f.api(); const c = getNativeCoordinator(pi);
  let ready = 0, closes = 0, creates = 0;
  collect(c, pi, () => { ready++; });
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const preparing = new Promise<void>(resolve => { started = resolve; });
  c.configure(async host => {
    creates++;
    if (creates === 1) { started(); await gate; assert.equal(host.signal.aborted, true); }
    return { runtime: runtime(host.context), async dispose() { closes++; } };
  });
  const pending = c.start(pi, f.context(), "startup"); await preparing;
  const shutdown = f.emit("session_shutdown", { reason: "new" });
  assert.equal(c.state, "suspended");
  assert.throws(() => c.requireRuntime(f.context()), /unavailable/);
  release(); await pending; await shutdown;
  assert.equal(ready, 0); assert.equal(closes, 1); assert.equal(c.state, "suspended");
  // A fresh factory generation on that same bus must not rediscover the retained registration set.
  assert.notEqual(getNativeCoordinator(f.api()), c);
  await c.start(pi, f.context("replacement"), "new");
  assert.equal(c.state, "ready"); assert.equal(creates, 2); assert.equal(ready, 6);
  await c.dispose(); assert.equal(closes, 2);
});

test("actual pinned SDK loader shares coordinator across independent APIs and permits post-load registerTool", async () => {
  // Test-only pinned loader inspection; production code uses only public SDK imports/APIs.
  const loader = await import(new URL("./core/extensions/loader.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href) as {
    loadExtensionFromFactory(factory: ExtensionFactory, cwd: string, bus: ExtensionAPI["events"], runtime: ReturnType<typeof createExtensionRuntime>, path: string): Promise<Extension>;
  };
  const f = fixture(); const bus = f.api().events; const sdkRuntime = createExtensionRuntime();
  const extensions: Extension[] = []; const apis: ExtensionAPI[] = [];
  for (const id of EXTENSION_IDS) {
    const factory = defineManagedExtension(id, () => { throw new Error("managed path must not run"); }, (pi) => { apis.push(pi); });
    extensions.push(await loader.loadExtensionFromFactory(factory, process.cwd(), bus, sdkRuntime, `native-test:${id}`));
  }
  assert.equal(extensions.length, 6);
  assert.equal(extensions.reduce((count, extension) => count + extension.tools.size, 0), 8); // eight native overrides; codemode/MCP stay Pi built-ins
  assert.notEqual(apis[0], apis[1]); assert.notEqual(apis[0]!.events, apis[1]!.events);
  assert.equal(getNativeCoordinator(apis[0]!), getNativeCoordinator(apis.at(-1)!));
  let refreshes = 0; sdkRuntime.refreshTools = () => { refreshes++; };
  apis.at(-1)!.registerTool({ name: "post_load", label: "post", description: "post-load registration", parameters: { type: "object", properties: {} } as ToolDefinition["parameters"],
    async execute() { return { content: [{ type: "text", text: "never executed" }], details: undefined }; } });
  assert.equal(refreshes, 1); assert.equal(extensions.at(-1)!.tools.has("post_load"), true);
});

test("managed child registration remains explicit and bypasses native collection", async () => {
  const f = fixture(); const rt = runtime(f.context()); let received: HarnessRuntime | undefined;
  const extension = defineManagedExtension("sandbox", (_pi, value) => { received = value; });
  await extension.forManagedStartup(rt)(f.api());
  assert.equal(received, rt); assert.equal(f.tools.size, 0);
});

test("native service assembly reuses root, closes only children, authorizes transcript access", async () => {
  const f = fixture(); const pi = f.api(); const context = f.context();
  const binding = nativeSessionBinding(context);
  const host: NativeHostPorts = { pi, context, binding, reason: "startup", signal: new AbortController().signal, invalidate() {},
    history: { sessionManager: context.sessionManager, appendMetadata() {} } };
  const rt = runtime(context); let childCloses = 0, rootCloses = 0;
  const root = { agentId: binding.rootAgentId, close: async () => { rootCloses++; } } as AgentRunner;
  const child = { agentId: "child" } as AgentRunner;
  const children: RunnerRegistry = { for: () => child, startChild: async () => child,
    openExistingSession: async () => child, closeAll: async () => { childCloses++; } };
  const inputs: NativeServiceInputs = { services: rt, scope: rt.scope, events: createEventChannel<HarnessEvents>().source,
    adapters: { root, children, transcripts: {
      listThreads: async () => [], readEntries: async () => [{ entryId: "entry", role: "user", completed: true, visible: true, blocks: [{ kind: "text", text: "visible" }] }],
    } }, canReadTranscript: async (receiver, source) => receiver === binding.rootAgentId && source === "child" };
  const assembled = assembleNativeRuntime(host, inputs);
  assert.equal(assembled.runners.for(binding.rootAgentId), root);
  assert.equal(assembled.runners.for("child"), child);
  assert.throws(() => assembled.runners.openExistingSession(binding.rootAgentId), /already owned/);
  await assembled.runners.closeAll(); assert.equal(childCloses, 1); assert.equal(rootCloses, 0);
  assert.equal(await assembled.transcripts.lastCompletedEntry(binding.rootAgentId, "child"), "entry");
  await assert.rejects(() => assembled.transcripts.lastCompletedEntry("other", "child"), /not readable/);
});

test("service lifetime wrapper rejects cancelled/wrong root and disposes exactly once", async () => {
  const f = fixture(); const pi = f.api(); const c = getNativeCoordinator(pi); collect(c, pi);
  let closes = 0;
  c.configure(createNativeServiceFactory(async () => ({ runtime: runtime(f.context("wrong")), async dispose() { closes++; } })));
  await c.start(pi, f.context(), "startup");
  assert.equal(c.state, "unavailable"); assert.equal(closes, 1);
  await c.dispose(); assert.equal(closes, 1);
});

test("observe(): late observer catches up, reruns once per bootstrap across new/resume, releases cleanups, no duplicate subscriptions", async () => {
  const f = fixture(); const pi = f.api(); const c = getNativeCoordinator(pi); collect(c, pi);
  c.configure(createNativeServiceFactory(async (host) => ({ runtime: runtime(host.context), async dispose() {} })));
  await c.start(pi, f.context(), "startup");
  let readies = 0, cleaned = 0; const live = new Set<number>(); const roots: string[] = [];
  const hooks = { ready(rt: HarnessRuntime) {
    const id = ++readies; live.add(id); roots.push(rt.scope.agentId);
    return () => { cleaned++; live.delete(id); };
  } };
  const stop = c.observe(hooks);
  await (c as unknown as { sequence: Promise<void> }).sequence;
  assert.equal(readies, 1, "a late observer catches up with the ready runtime");
  c.observe(hooks); await (c as unknown as { sequence: Promise<void> }).sequence;
  assert.equal(readies, 1, "re-observing in the same bootstrap does not run twice");
  for (const [reason, id] of [["new", "b"], ["resume", "a"]] as const) {
    await c.start(pi, f.context(id), reason);
    assert.equal(live.size, 1, `exactly one live subscription after ${reason}`);
  }
  assert.equal(readies, 3); assert.equal(cleaned, 2);
  assert.deepEqual(roots, ["a", "b", "a"].map(id => nativeSessionBinding(f.context(id)).rootAgentId));
  await c.endSession(); assert.equal(live.size, 0, "suspension releases the observer's cleanup");
  stop();
  await c.start(pi, f.context("c"), "new");
  assert.equal(readies, 3, "an unsubscribed observer is not rerun");
  await c.dispose();
  assert.doesNotThrow(() => c.observe(hooks)()); assert.equal(readies, 3, "disposed coordinator ignores observers");
});

test("coordinator handshake request is frozen and a second responder is refused", () => {
  const f = fixture(); const pi = f.api();
  const c = getNativeCoordinator(pi);
  let mutated = false;
  pi.events.on("pi-config:native-coordinator:v1", (request) => {
    try { (request as { accept: unknown }).accept = () => {}; mutated = true; } catch { /* frozen */ }
    (request as { accept(value: unknown): void }).accept({ register() {}, observe() { return () => {}; } });
  });
  assert.throws(() => getNativeCoordinator(f.api()), /Ambiguous/);
  assert.equal(mutated, false);
  assert.ok(c);
});
