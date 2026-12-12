import assert from "node:assert/strict";
import test from "node:test";
import { createExtensionRuntime } from "@earendil-works/pi-coding-agent";
import type { Extension, ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import extension, { registerEditReview, registerNativeEditReview } from "../../../extensions/edit-review/index.ts";
import type { NativeEditReviewHandle, NativeEditReviewOptions } from "../../../extensions/edit-review/index.ts";
import { defineManagedExtension, EXTENSION_IDS, getNativeCoordinator } from "../../../core/pi/index.ts";
import type { ExtensionContext } from "../../../core/pi/index.ts";
import type { HarnessRuntime } from "../../../core/runtime/index.ts";
import type { NativeHostPorts } from "../../../core/runtime/native-services.ts";
import { beforeSettle, piFixture } from "./pi-fixture.ts";
import { deferred, fixture, stub } from "./fixture.ts";

/** Shared core registers its own commands (e.g. `/mcp`); assert only edit-review-owned ones. */

const editReviewCommands = (names: Iterable<string>): string[] => [...names];

function nativeFixture(options?: NativeEditReviewOptions, configureRuntime?: (runtime: HarnessRuntime) => HarnessRuntime) {
  const f = fixture(); const p = piFixture();
  let handle: NativeEditReviewHandle | undefined;
  if (options) {
    defineManagedExtension("edit-review", (pi, runtime) => { registerEditReview(pi, runtime); }, (pi, native) => {
      handle = registerNativeEditReview(pi, native, options);
    })(p.pi);
  } else extension(p.pi);
  const coordinator = getNativeCoordinator(p.pi);
  // Do not import sibling features: the coordinator's unrelated participants are inert fixtures.
  for (const id of EXTENSION_IDS) if (id !== "edit-review") coordinator.register(id, p.pi, () => {});
  const lifetimes: { runtime: HarnessRuntime; host: NativeHostPorts; disposed: boolean }[] = [];
  let subscriptions = 0;
  coordinator.configure(async (host) => {
    const id = host.binding.rootAgentId;
    f.addAgent(id);
    f.agents.set(id, { ...f.agents.get(id)!, session: host.binding.file === undefined
          ? { id: host.binding.id, kind: "memory" }
          : { id: host.binding.id, file: host.binding.file } });
    const baseRuntime: HarnessRuntime = { ...f.runtime,
      scope: { ...f.runtime.scope, rootAgentId: id, agentId: id, workingCopyId: `${id}-copy` },

      events: { subscribe(type, listener) {
        subscriptions++;
        const off = f.runtime.events.subscribe(type, listener);
        let active = true;
        return () => { if (active) { active = false; subscriptions--; off(); } };
      } },
    };
    const runtime = configureRuntime?.(baseRuntime) ?? baseRuntime;
    const lifetime = { runtime, host, disposed: false };
    lifetimes.push(lifetime);
    return { runtime, async dispose() { lifetime.disposed = true; } };
  });
  const start = async (): Promise<void> => {
    await p.emit("session_start", { type: "session_start", reason: "startup" });
    assert.equal(coordinator.state, "ready", String(coordinator.error));
  };
  const dispose = async (): Promise<void> => { await p.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }); };
  return { ...f, ...p, coordinator, lifetimes, start, dispose,
    subscriptions: () => subscriptions, waitForIdle: async () => {
      assert.ok(handle, "The default factory has no test drain handle; await its observable command completion instead.");
      await handle.waitForIdle();
    } };
}

test("native default factory loads through the installed Pi SDK loader with synchronous commands and readiness guards", async (t) => {
  // Test-only pinned loader adapter, as in core's SDK compatibility tests. Production uses public APIs only.
  const loader = await import(new URL("./core/extensions/loader.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href) as {
    loadExtensionFromFactory(factory: ExtensionFactory, cwd: string, bus: ExtensionAPI["events"], runtime: ReturnType<typeof createExtensionRuntime>, path: string): Promise<Extension>;
  };
  const p = piFixture();
  const loaded = await loader.loadExtensionFromFactory(extension, process.cwd(), p.pi.events, createExtensionRuntime(), "edit-review-native-test");
  const coordinator = getNativeCoordinator(p.pi);
  t.after(() => coordinator.dispose());
  assert.ok(loaded.commands.has("review"));
  assert.deepEqual(editReviewCommands(loaded.commands.keys()), ["review"]);
  assert.equal([...loaded.tools.keys()].length, 8, "no codemode replacement");
  assert.ok(loaded.handlers.has("agent_settled"));
  assert.equal(loaded.handlers.has("agent_end"), false);
  await loaded.commands.get("review")!.handler("status", p.ctx);
  assert.match(p.notices.at(-1)!.text, /Native harness unavailable \(collecting\)/);
});

test("native default factory: current-session runtime drives the same snapshot/hunk commands without a managed host", { timeout: 5000 }, async (t) => {
  const f = nativeFixture(); t.after(f.dispose);
  assert.equal(f.coordinator.state, "collecting");
  await f.start();
  assert.equal(f.lifetimes.length, 1);
  const rootId = f.lifetimes[0]!.runtime.scope.agentId;
  f.menuScripts.push(["<confirm>"]);
  f.selects.push("Yes");
  f.panelScripts.push(["j", " ", "<confirm>"]);
  await f.command("review");
  await f.waitForNotice((text) => text.startsWith("Applied selected proposals."));
  assert.equal(f.transactions.get("journal-1")!.plan.agentId, rootId);
  assert.deepEqual(f.prepared.at(-1)!.selection, [{ changeId: "text", scope: { kind: "hunks", hunkIds: ["text-h1"] } }]);
  assert.ok(f.rendered.flat().some((line) => line.includes("\x1b[32m+1\x1b[39m \x1b[31m-1\x1b[39m")));
  assert.deepEqual(editReviewCommands(f.commands.keys()), ["review"]);
});

test("native Skip: public final settlement, not agent_end, publishes once in journal order and skips pending input", { timeout: 5000 }, async (t) => {
  const f = nativeFixture(); t.after(f.dispose);
  await f.start();
  await f.command("review", "skip");
  await f.waitForNotice((text) => text.includes("Skip enabled"));
  await f.emit("agent_start", { type: "agent_start" });
  await f.emit("agent_end", { type: "agent_end", messages: [] });
  await f.emit("agent_before_settle", beforeSettle());
  assert.equal(f.transactions.size, 0);
  f.setPending(true);
  await f.emit("agent_settled", { type: "agent_settled", aborted: false });
  assert.equal(f.transactions.size, 0);
  f.setPending(false);
  await f.emit("agent_start", { type: "agent_start" });
  f.newTaskEdit(f.lifetimes[0]!.runtime.scope.agentId);
  await f.emit("agent_before_settle", beforeSettle());
  await f.emit("agent_settled", { type: "agent_settled", aborted: false });
  assert.equal(f.transactions.get("journal-1")!.plan.kind, "yolo");
  assert.deepEqual(f.log.filter((line) => /^(lock:|prepare:|pending|apply:|progress:|commit:|unlock:)/.test(line)), [
    "prepare:yolo:routing", "lock:user-files", "prepare:yolo:locked", "pending", "apply:journal-1", "progress:journal-1", "commit:journal-1", "unlock:user-files",
  ]);
  await f.emit("agent_settled", { type: "agent_settled", aborted: false });
  assert.equal(f.transactions.size, 1);
});

for (const outcome of ["error", "aborted"] as const) {
  test(`native Skip: ${outcome} task does not publish`, { timeout: 5000 }, async (t) => {
    const f = nativeFixture(); t.after(f.dispose);
    await f.start(); await f.command("review", "skip");
    await f.waitForNotice((text) => text.includes("Skip enabled"));
    await f.emit("agent_start", { type: "agent_start" });
    await f.emit("agent_before_settle", beforeSettle(outcome));
    await f.emit("agent_settled", { type: "agent_settled", aborted: outcome === "aborted" });
    assert.equal(f.transactions.size, 0);
    assert.ok(f.statuses.every((status) => status === undefined || status.startsWith("Edits: ")));
  });
}

test("native lifecycle: replacement disposes subscriptions, resets mode/history and rejects stale command/event contexts", { timeout: 5000 }, async (t) => {
  const f = nativeFixture(); t.after(f.dispose);
  await f.start();
  const old = f.lifetimes[0]!;
  const oldContext: ExtensionContext = { ...f.ctx, sessionManager: stub<ExtensionContext["sessionManager"]>({
    getSessionId: () => old.host.binding.id, getSessionFile: () => old.host.binding.file,
  }) };
  await f.command("review", "skip"); await f.waitForNotice((text) => text.includes("Skip enabled"));
  assert.equal(f.subscriptions(), 4);
  f.setSession("native-new");
  await f.coordinator.start(f.pi, f.ctx, "new");
  assert.equal(old.host.signal.aborted, true);
  assert.equal(old.disposed, true);
  assert.equal(f.subscriptions(), 4, "old review unsubscribed before the replacement subscribed");
  assert.notEqual(f.lifetimes[1]!.runtime.scope.agentId, old.runtime.scope.agentId);
  assert.ok(f.statuses.every((status) => status === undefined || status.startsWith("Edits: ")));
  assert.deepEqual(editReviewCommands(f.commands.keys()), ["review"], "ready must not re-register commands");
  const before = f.log.length;
  await f.command("review", "status", oldContext as typeof f.ctx);
  await f.emit("agent_start", { type: "agent_start" }, oldContext);
  await f.emit("agent_settled", { type: "agent_settled", aborted: false }, oldContext);
  assert.equal(f.log.length, before, "stale contexts never reach services");
  await f.emit("agent_start", { type: "agent_start" });
  await f.emit("agent_before_settle", beforeSettle());
  await f.emit("agent_settled", { type: "agent_settled", aborted: false });
  assert.equal(f.transactions.size, 0, "new session defaults to review");
  await f.dispose();
  assert.equal(f.subscriptions(), 0);
});

test("native command: pending custom panel does not hold command completion; replacement dismisses it and releases old work", { timeout: 5000 }, async (t) => {
  const f = nativeFixture(); t.after(f.dispose);
  await f.start();
  type Factory = Parameters<ExtensionContext["ui"]["custom"]>[0];
  type Component = Awaited<ReturnType<Factory>>;
  const opened = deferred(); const closed = deferred();
  let panel: Component | undefined;
  async function hold<T>(factory: (tui: Parameters<Factory>[0], theme: Parameters<Factory>[1], keys: Parameters<Factory>[2], done: (result: T) => void) => Component | Promise<Component>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const tui = stub<Parameters<Factory>[0]>({ terminal: stub<Parameters<Factory>[0]["terminal"]>({ rows: 24, columns: 100 }), requestRender() {} });
      void Promise.resolve(factory(tui, stub<Parameters<Factory>[1]>({ fg(_token, text) { return text; } }), stub<Parameters<Factory>[2]>({ matches: () => false }), (result) => {
        resolve(result); panel?.dispose?.(); closed.resolve();
      })).then((component) => { panel = component; panel.render(100); opened.resolve(); }).catch(reject);
    });
  }
  const context = { ...f.ctx, ui: { ...f.ctx.ui, custom: hold } };
  await f.command("review", "", context);
  await opened.promise;
  assert.equal(f.transactions.size, 0);
  // Native command has already completed while its feature-owned modal is still open.
  await f.emit("agent_start", { type: "agent_start" });
  f.setSession("after-panel");
  await f.coordinator.start(f.pi, f.ctx, "new");
  await closed.promise;
  assert.deepEqual(panel!.render(100), []);
  panel!.handleInput?.("\r");
  assert.equal(f.transactions.size, 0);
  assert.equal(f.lifetimes[0]!.disposed, true);
});

test("native custom runtime without optional recovery: unavailable UI is explicit and never invokes automatic replay", { timeout: 5000 }, async (t) => {
  const f = nativeFixture(); t.after(f.dispose);
  await f.start();
  f.hooks.apply = () => { throw new Error("native partial publication"); };
  f.menuScripts.push(["<confirm>"]);
  f.panelScripts.push(["a", "<confirm>"], ["\t", "\r"]);
  await f.command("review"); await f.waitForNotice((text) => text.includes("native partial publication"));
  assert.equal(f.transactions.get("journal-1")!.status, "recovery-required");
  await f.command("review", "recovery");
  await f.waitForNotice((text) => text.includes("Forward recovery is not wired"));
  assert.equal(f.log.filter((line) => line.startsWith("apply:")).length, 1);
  assert.equal(f.log.some((line) => line.startsWith("recover-port:")), false);
});

test("native runtime recovery: explicit selection/confirmation uses the current workspace method and stale lifecycle rejects", { timeout: 5000 }, async (t) => {
  const called: string[] = []; 
  const confirmation = deferred(); const yes = deferred();
  const f = nativeFixture(undefined, (runtime) => {
    const workspace: HarnessRuntime["workspace"] = { ...runtime.workspace, async recover(agentId, journalId) {
      assert.equal(this, workspace, "fallback must preserve the workspace method receiver");
      assert.equal(f.coordinator.requireRuntime(f.ctx).workspace, workspace);
      called.push(`${agentId}:${journalId}`);
      return f.ports.recover!(agentId, journalId);
    } };
    return { ...runtime, workspace };
  });
  t.after(async () => { yes.resolve(); await f.dispose(); });
  await f.start();
  const lifetime = f.lifetimes[0]!;
  const rootId = lifetime.runtime.scope.agentId;
  f.hooks.apply = () => { throw new Error("explicit native recovery needed"); };
  f.menuScripts.push(["<confirm>"]);
  f.panelScripts.push(["a", "<confirm>"], ["\t", "\r"]);
  await f.command("review"); await f.waitForNotice((text) => text.includes("explicit native recovery needed"));
  assert.equal(f.transactions.get("journal-1")!.status, "recovery-required");
  assert.equal(f.transactions.get("journal-1")!.plan.agentId, rootId);
  assert.deepEqual(called, [], "failure must not trigger automatic recovery");
  delete f.hooks.apply;
  const context = { ...f.ctx, mode: "rpc" as const, ui: { ...f.ctx.ui, async confirm(...args: Parameters<typeof f.ctx.ui.confirm>) {
    const decision = await f.ctx.ui.confirm(...args);
    confirmation.resolve(); await yes.promise;
    return decision;
  } } };
  f.confirms.push(true);
  const recovering = f.command("review", "recovery", context);
  await confirmation.promise;
  assert.deepEqual(called, [], "selection alone must not recover before explicit confirmation");
  assert.equal(f.transactions.get("journal-1")!.status, "recovery-required");
  yes.resolve();
  await recovering;
  await f.waitForNotice((text) => text.startsWith("Recovery committed."));
  assert.deepEqual(called, [`${rootId}:journal-1`]);
  assert.equal(f.transactions.get("journal-1")!.status, "applied");
  assert.deepEqual(await lifetime.runtime.journal.listIncomplete(rootId), []);
  assert.equal(f.log.filter((line) => line === "pending").length, 1);
  assert.equal(f.dialogs.at(-1), "Recover edit transaction");

  const oldContext = { ...f.ctx, sessionManager: stub<ExtensionContext["sessionManager"]>({
    getSessionId: () => lifetime.host.binding.id, getSessionFile: () => lifetime.host.binding.file,
  }) };
  f.setSession("after-runtime-recovery");
  await f.coordinator.start(f.pi, f.ctx, "new");
  const before = f.log.length;
  await f.command("review", "recovery", oldContext);
  assert.match(f.notices.at(-1)!.text, /Native harness unavailable/);
  assert.equal(f.log.length, before, "a stale command must not enter the old recovery service");
  assert.deepEqual(called, [`${rootId}:journal-1`]);
});

test("native configurable port: explicit selection/confirmation recovers via the current runtime's backend only", { timeout: 5000 }, async (t) => {
  const roots: string[] = []; 
  const fallbackCalls: string[] = [];
  const f = nativeFixture({ portsFor(runtime, host) {
    roots.push(runtime.scope.agentId);
    return { async recover(agentId, journalId) {
      assert.equal(host.signal.aborted, false);
      assert.equal(f.coordinator.requireRuntime(f.ctx), runtime);
      // This fixture owns the same service graph used by the runtime; no second publisher.
      return f.ports.recover!(agentId, journalId);
    } };
  } }, (runtime) => ({ ...runtime, workspace: { ...runtime.workspace, async recover(agentId, journalId) {
    fallbackCalls.push(`${agentId}:${journalId}`);
    throw new Error("An explicit portsFor recovery override must take precedence");
  } } }));
  t.after(f.dispose);
  await f.start();
  f.hooks.apply = () => { throw new Error("explicit native recovery needed"); };
  f.menuScripts.push(["<confirm>"]);
  f.panelScripts.push(["a", "<confirm>"], ["\t", "\r"]);
  await f.command("review"); await f.waitForIdle();
  assert.equal(f.transactions.get("journal-1")!.status, "recovery-required");
  assert.equal(f.log.some((line) => line.startsWith("recover-port:")), false);
  delete f.hooks.apply;
  f.confirms.push(true);
  await f.command("review", "recovery"); await f.waitForIdle();
  assert.equal(f.transactions.get("journal-1")!.status, "applied");
  assert.equal(f.log.filter((line) => line.startsWith("recover-port:")).length, 1);
  assert.deepEqual(fallbackCalls, [], "explicit recovery injection must override the optional workspace method");
  assert.equal(f.log.filter((line) => line === "pending").length, 1);
  f.setSession("recover-new"); await f.coordinator.start(f.pi, f.ctx, "new");
  assert.equal(roots.length, 2);
  assert.notEqual(roots[0], roots[1]);
});

test("native replacement after pending journal: abort prevents apply, retains recovery and quiesces before disposing services", { timeout: 5000 }, async (t) => {
  const f = nativeFixture(); t.after(f.dispose);
  await f.start(); await f.command("review", "skip");
  await f.waitForNotice((text) => text.includes("Skip enabled"));
  await f.emit("agent_start", { type: "agent_start" }); await f.emit("agent_before_settle", beforeSettle());
  f.newTaskEdit(f.lifetimes[0]!.runtime.scope.agentId);
  let replacement: Promise<void> | undefined;
  f.hooks.pending = () => {
    assert.equal(f.lifetimes[0]!.disposed, false);
    f.setSession("after-pending");
    replacement = f.coordinator.start(f.pi, f.ctx, "new");
  };
  await f.emit("agent_settled", { type: "agent_settled", aborted: false });
  await replacement;
  assert.equal(f.transactions.get("journal-1")!.status, "recovery-required");
  assert.equal(f.log.some((line) => line.startsWith("apply:")), false);
  assert.equal(f.lifetimes[0]!.disposed, true);
  assert.equal(f.coordinator.state, "ready");
  assert.equal(f.transactions.size, 1, "replacement startup must not replay the old transaction");
});
