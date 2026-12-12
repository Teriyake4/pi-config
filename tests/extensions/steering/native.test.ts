import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { createEventBus, createExtensionRuntime } from "@earendil-works/pi-coding-agent";
import type { Extension, ExtensionAPI, ExtensionCommandContext, ExtensionEvent, ExtensionFactory, SessionStartEvent } from "@earendil-works/pi-coding-agent";
import { configureNativeServices, defineManagedExtension, EXTENSION_IDS, getNativeCoordinator } from "../../../core/pi/index.ts";
import { createNativeRootRunner } from "../../../core/pi/native-root.ts";
import type { NativeHostPorts } from "../../../core/runtime/native-services.ts";
import type { HarnessRuntime } from "../../../core/runtime/index.ts";
import extension, { createSteeringController } from "../../../extensions/steering/index.ts";
import { deferred, steeringFixture } from "./fixture.ts";

async function setup(t: TestContext, startNow = true) {
  // Test-only pinned SDK loader. Production steering uses public extension APIs only.
  const loader = await import(new URL("./core/extensions/loader.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href) as {
    loadExtensionFromFactory(factory: ExtensionFactory, cwd: string, bus: ExtensionAPI["events"], runtime: ReturnType<typeof createExtensionRuntime>, path: string): Promise<Extension>;
  };
  const sdk = createExtensionRuntime();
  const bus = createEventBus();
  const extensions: Extension[] = [];
  const submissions: { content: Parameters<ExtensionAPI["sendUserMessage"]>[0]; options: Parameters<ExtensionAPI["sendUserMessage"]>[1] }[] = [];
  sdk.sendUserMessage = (content, options) => { submissions.push({ content, options }); };
  const notifications: { text: string; kind: string | undefined }[] = [];
  const statuses: (string | undefined)[] = [];
  const editorWrites: string[] = [];
  const abortCalled = deferred();
  let aborts = 0;
  let busy = false;
  let pending = false;
  let editorDraft = "existing nonempty draft";
  const compactionDrafts: string[] = [];
  let cancelRoot = async () => {};
  function context(id: string, file = `private/${id}.jsonl`): ExtensionCommandContext {
    return {
      cwd: process.cwd(), mode: "tui", hasUI: true,
      sessionManager: { getSessionId: () => id, getSessionFile: () => file },
      isIdle: () => !busy,
      hasPendingMessages: () => pending,
      abort() {
        aborts++;
        if (compactionDrafts.length) editorDraft = [...compactionDrafts.splice(0), editorDraft].join("\n\n");
        abortCalled.resolve();
      },
      ui: {
        notify(text: string, kind: string) { notifications.push({ text, kind }); },
        setWidget() {},
        setStatus(_key: string, text: string | undefined) { statuses.push(text); },
        getEditorText() { throw new Error("Native queues/editor must remain owned by Pi"); },
        setEditorText(text: string) { editorWrites.push(text); },
      },
    } as unknown as ExtensionCommandContext;
  }
  let ctx = context("native-one");
  let captured: ExtensionAPI | undefined;
  const steering = await loader.loadExtensionFromFactory((pi) => { captured = pi; return extension(pi); }, process.cwd(), bus, sdk, "steering-native-test");
  extensions.push(steering);
  assert.ok(captured);
  const pi = captured;
  // Native commands must exist before bootstrap and without invoking managed registration.
  assert.deepEqual([...steering.commands.keys()], ["steer", "follow-up", "interrupt"]);
  for (const id of EXTENSION_IDS) {
    if (id === "steering") continue;
    extensions.push(await loader.loadExtensionFromFactory(
      defineManagedExtension(id, () => { throw new Error("Managed registration must not run during native discovery"); }, () => {}),
      process.cwd(), bus, sdk, `stub-native:${id}`));
  }
  const records: { fixture: ReturnType<typeof steeringFixture>; runtime: HarnessRuntime; host: NativeHostPorts; root: ReturnType<typeof createNativeRootRunner> }[] = [];
  configureNativeServices(pi, async (host) => {
    const fixture = steeringFixture();
    const id = host.binding.rootAgentId;
    const original = fixture.agents.get("root")!;
    fixture.agents.delete("root");
    fixture.agents.set(id, { ...original, id, session: { id: host.binding.id, file: host.binding.file! } });
    for (const [childId, child] of fixture.agents) if (child.parentId === "root") fixture.agents.set(childId, { ...child, parentId: id });
    const root = createNativeRootRunner(host, { cancelFor: () => cancelRoot(), async validateTools() {}, abortTimeoutMs: 50 });
    const runtime: HarnessRuntime = {
      ...fixture.runtime,
      scope: { ...fixture.runtime.scope, agentId: id, rootAgentId: id },
      runners: { ...fixture.runtime.runners, for: (agentId) => agentId === id ? root : fixture.runtime.runners.for(agentId) },
    };
    records.push({ fixture, runtime, host, root });
    return { runtime, dispose: () => root.close() };
  });
  async function emit(event: ExtensionEvent, eventContext = ctx): Promise<void> {
    for (const loaded of extensions) for (const handler of loaded.handlers.get(event.type) ?? []) await handler(event, eventContext);
  }
  async function start(id = "native-one", reason: SessionStartEvent["reason"] = "startup") {
    ctx = context(id);
    await emit({ type: "session_start", reason });
    assert.equal(getNativeCoordinator(pi).state, "ready", String(getNativeCoordinator(pi).error));
  }
  t.after(async () => { await emit({ type: "session_shutdown", reason: "quit" }); bus.clear(); });
  if (startNow) await start();
  return {
    submissions, notifications, statuses, editorWrites, records, abortCalled, context, emit, start,
    get ctx() { return ctx; },
    get current() { return records.at(-1)!; },
    get aborts() { return aborts; },
    get editorDraft() { return editorDraft; },
    compactionDrafts,
    setBusy(value: boolean) { busy = value; },
    setPending(value: boolean) { pending = value; },
    onRootCancel(hook: () => Promise<void>) { cancelRoot = hook; },
    run(name: string, args = "", commandContext = ctx) {
      const command = steering.commands.get(name);
      assert.ok(command);
      return command.handler(args, commandContext);
    },
  };
}

test("pinned SDK native discovery registers synchronously; each command requires current ready runtime", async (t) => {
  const f = await setup(t, false);
  for (const command of ["steer", "follow-up", "interrupt"]) await assert.rejects(f.run(command, command === "interrupt" ? "" : "request"), /unavailable/);
  assert.deepEqual(f.submissions, []);
  await f.start();
  await f.run("steer", "idle root request");
  f.setBusy(true);
  await f.run("follow-up", "busy root request");
  assert.deepEqual(f.submissions, [
    { content: "idle root request", options: { deliverAs: "steer", expandPromptTemplates: false } },
    { content: "busy root request", options: { deliverAs: "followUp", expandPromptTemplates: false } },
  ]);
  assert.ok(f.notifications.every(({ text }) => /request .* submitted to Pi.*delivery unconfirmed/.test(text)));
  assert.ok(f.statuses.filter(Boolean).every((text) => text!.includes("submitted (delivery unconfirmed)")));
  assert.deepEqual(f.editorWrites, []);
});

test("native root request IDs are not fabricated native InputIds or delivery acknowledgements", async (t) => {
  const f = await setup(t);
  const { runtime, host } = f.current;
  const controller = createSteeringController(runtime, host);
  t.after(() => controller.dispose());
  const inputs: string[] = [];
  controller.events.subscribe("input", (input) => { inputs.push(input.state); });
  const one = await controller.sendInput({ intent: "steer", text: "duplicate" });
  const two = await controller.sendInput({ intent: "followUp", text: "duplicate" });
  assert.ok("requestId" in one && "requestId" in two);
  assert.notEqual(one.requestId, two.requestId);
  assert.equal(one.acknowledgement, "request-only");
  assert.equal(one.state, "submitted");
  assert.equal("id" in one, false);
  assert.equal("disposition" in one, false);
  await f.emit({ type: "message_start", message: { role: "user", content: "duplicate", timestamp: 0 } });
  await f.emit({ type: "agent_settled", aborted: false });
  assert.deepEqual(inputs, []);
  assert.deepEqual(controller.inputs(), []);
  assert.deepEqual(Object.keys(f.submissions[0]!.options!).sort(), ["deliverAs", "expandPromptTemplates"]);
});

test("root interrupt cancels only its services, never extracts native queues, and waits for agent_settled", { timeout: 2000 }, async (t) => {
  const f = await setup(t);
  f.setBusy(true);
  await f.run("steer", "native queued request");
  const { fixture, runtime } = f.current;
  let done = false;
  const interrupted = f.run("interrupt").then(() => { done = true; });
  await f.abortCalled.promise;
  const id = runtime.scope.rootAgentId;
  assert.ok(fixture.trace.includes(`cancel-commands:${id}`));
  assert.ok(fixture.trace.includes(`cancel-approvals:${id}`));
  assert.equal(fixture.trace.some((stage) => /clear-queues|read-draft|save-draft/.test(stage)), false);
  assert.equal(fixture.trace.includes(`record-interruption:${id}`), false);
  await f.emit({ type: "agent_end", messages: [] });
  assert.equal(done, false);
  f.setBusy(false);
  await f.emit({ type: "agent_settled", aborted: true });
  await interrupted;
  assert.ok(fixture.trace.includes(`record-interruption:${id}`));
  assert.deepEqual(fixture.drafts.size, 0);
  assert.deepEqual(f.editorWrites, []);
  assert.equal(f.notifications.at(-1)!.kind, "info");
  assert.ok(f.notifications.at(-1)!.text.includes("no native queue was extracted or restored"));
  assert.equal(f.notifications.some(({ text }) => /input .*cancelled|saved to agent draft/.test(text)), false);
});

test("native root cancellation errors still attempt public abort and report partial without claiming draft recovery", { timeout: 2000 }, async (t) => {
  const f = await setup(t);
  f.setBusy(true);
  const { fixture, runtime } = f.current;
  fixture.failures.add(`cancel-commands:${runtime.scope.rootAgentId}`);
  const interrupted = f.run("interrupt");
  await f.abortCalled.promise;
  f.setBusy(false);
  await f.emit({ type: "agent_settled", aborted: true });
  await interrupted;
  assert.equal(f.aborts, 1);
  assert.match(f.notifications.at(-1)!.text, /partial cleanup.*cancel-commands/);
  assert.equal(f.notifications.at(-1)!.kind, "warning");
  assert.deepEqual(f.editorWrites, []);
});

test("missing native settlement is partial failure, not an acknowledged interruption", { timeout: 2000 }, async (t) => {
  const f = await setup(t);
  f.setBusy(true);
  await f.run("interrupt");
  assert.match(f.notifications.at(-1)!.text, /stop not acknowledged.*native queues remain Pi-owned.*abort:/);
  assert.equal(f.current.fixture.trace.some((stage) => stage.startsWith("record-interruption:")), false);
});

test("native commands reject selectors without touching child runners", async (t) => {
  const f = await setup(t);
  await f.run("steer", "--agent a duplicate");
  await f.run("interrupt", "--agent a");
  assert.equal(f.current.fixture.runner("a").submitted.length, 0);
  assert.deepEqual(f.submissions, []);
  assert.equal(f.aborts, 0);
  assert.ok(f.notifications.every(({ text }) => /selectors are not supported/.test(text)));
});

test("replacement rebinds controllers; old contexts and direct controllers reject stale bindings", async (t) => {
  const f = await setup(t);
  const oldContext = f.ctx;
  const previous = f.current;
  const controller = createSteeringController(previous.runtime, previous.host);
  t.after(() => controller.dispose());
  await f.run("steer", "old root");
  await f.start("native-two", "new");
  assert.equal(previous.host.signal.aborted, true);
  const statusCount = f.statuses.length;
  assert.equal(f.statuses.length, statusCount);
  await assert.rejects(f.run("steer", "stale", oldContext), /unavailable/);
  await assert.rejects(f.run("interrupt", "", f.context("native-two", "private/wrong-file.jsonl")), /unavailable/);
  await assert.rejects(controller.sendInput({ intent: "steer", text: "stale" }), /aborted/i);
  await f.run("follow-up", "current root");
  assert.equal(f.submissions.at(-1)?.content, "current root");
  assert.ok(f.notifications.at(-1)!.text.startsWith(f.current.runtime.scope.rootAgentId));
});


test("guarded native stop refuses input that finishes during asynchronous cancellation", async (t) => {
  const f = await setup(t);
  f.setBusy(true);
  await f.emit({ type: "agent_start" });
  const entered = deferred();
  const release = deferred();
  f.onRootCancel(async () => { entered.resolve(); await release.promise; });
  const { runtime, host } = f.current;
  const controller = createSteeringController(runtime, host);
  t.after(() => controller.dispose());
  const stop = controller.interrupt(undefined, { preserveNativePending: true });
  await entered.promise;
  // A native preflight completed after the initial empty-queue check.
  f.setPending(true);
  release.resolve();
  const result = await stop;
  assert.equal(f.aborts, 0);
  assert.equal(result.aborted, false);
  assert.equal(result.recorded, false);
  assert.match(String(result.failures[0]?.error), /pending messages at the stop boundary/);
  assert.deepEqual(f.editorWrites, []);

  // Generic interruption still delegates to Pi's native action.
  const generic = controller.interrupt();
  await f.abortCalled.promise;
  f.setBusy(false);
  await f.emit({ type: "agent_settled", aborted: true });
  assert.equal((await generic).aborted, true);
});


for (const event of ["session_before_compact", "session_before_tree"] as const) test(`${event} fences selected abort during the operation and in later runs`, async (t) => {
  const f = await setup(t);
  const stop = () => f.current.root.prepareGuardedStop()();
  f.setBusy(true);
  assert.throws(stop, /Cannot confirm the same active/);
  await f.emit({ type: "agent_start" });
  const entered = deferred(), release = deferred();
  f.onRootCancel(async () => { entered.resolve(); await release.promise; });
  const stopping = stop();
  await entered.promise;
  // A TUI-only draft is invisible to the public native pending-message counter.
  f.compactionDrafts.push("queued during compaction");
  await f.emit({ type: "agent_end", messages: [] });
  const operation = new AbortController();
  await f.emit({ type: event, signal: operation.signal } as ExtensionEvent);
  release.resolve();
  await assert.rejects(stopping, /disabled for this session after compaction/);
  operation.abort(); // Cancelled tree summaries do not emit session_tree.
  if (event === "session_before_compact") await f.emit({ type: "session_compact_failed" } as ExtensionEvent);
  // A later ordinary run does not prove the TUI-only buffer emptied.
  await f.emit({ type: "agent_start" });
  const { runtime, host } = f.current;
  const controller = createSteeringController(runtime, host);
  t.after(() => controller.dispose());
  const result = await controller.interrupt(undefined, { preserveNativePending: true });
  assert.equal(result.aborted, false);
  assert.equal(result.recorded, false);
  assert.match(String(result.failures[0]?.error), /disabled for this session after compaction/);
  assert.equal(f.aborts, 0, "stock ctx.abort would restore queued compaction text into the editor");
  assert.equal(f.editorDraft, "existing nonempty draft");
  assert.deepEqual(f.compactionDrafts, ["queued during compaction"]);
  assert.deepEqual(f.editorWrites, []);
});
