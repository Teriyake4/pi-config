import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionCommandContext, ToolDefinition } from "../../../core/pi/index.ts";
import { defineManagedExtension, EXTENSION_IDS, getNativeCoordinator } from "../../../core/pi/index.ts";
import { configureNativeServices, nativeSessionBinding } from "../../../core/pi/native-coordinator.ts";
import { createNativeCompositionFactory, nativeServicesFactory, refreshNativeProfile } from "../../../core/runtime/native-composition.ts";
import type { HarnessRuntime } from "../../../core/runtime/index.ts";
import type { JsonObject } from "../../../core/types.ts";
import extension, { NATIVE_PROFILES_CHANGED, NATIVE_PROFILES_REQUEST, ToolProfilesController } from "../../../extensions/tool-profiles/index.ts";
import { partialService } from "./fixture.ts";
import { until } from "../../core/runner-fixtures.ts";

type Context = ExtensionCommandContext & NonNullable<Parameters<ToolDefinition["execute"]>[4]>;
type Custom = Parameters<Context["ui"]["custom"]>[0];
type Screen = Awaited<ReturnType<Custom>>;

const UP = "\x1b[A";
const DOWN = "\x1b[B";
const ENTER = "\r";
const ESCAPE = "\x1b";

async function nativeFixture(t: TestContext, factory = nativeServicesFactory) {
  const directory = await mkdtemp(fileURLToPath(new URL("./.test-native-", import.meta.url)));
  await mkdir(join(directory, ".harness"), { mode: 0o700 });
  await writeFile(join(directory, "source.txt"), "native permitted source\n");
  let providerCalls = 0;
  const denyProvider = (): never => { providerCalls++; throw new Error("Profile integration must not call provider/auth/model services"); };
  const modelRegistry = partialService<Context["modelRegistry"]>("native models", {
    getModelsOfType: denyProvider, getModelOfType: denyProvider, getAvailableOfType: denyProvider,
    classify: denyProvider, generateImages: denyProvider, streamSimple: denyProvider, stream: denyProvider,
  });
  let runtime: HarnessRuntime | undefined;
  const make = (manager: SessionManager) => {
    const bus = new EventEmitter();
    const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
    const tools = new Map<string, Pick<ToolDefinition<any, any, any>, "parameters" | "execute" | "description" | "exposure">>();
    const sourceInfo = new Map<string, ReturnType<ExtensionAPI["getAllTools"]>[number]["sourceInfo"]>();
    const statuses: (string | undefined)[] = [];
    const notices: string[] = [];
    let idle = true;
    const screens: Screen[] = [];
    const confirmations: string[] = [];

    const active: string[][] = [];
    const handlers = new Map<string, Set<unknown>>();
    const context = partialService<Context>("native context", {
      cwd: directory, sessionManager: manager, model: undefined, modelRegistry, signal: new AbortController().signal, hasUI: true, mode: "rpc", isIdle: () => idle,
      isProjectTrusted: () => false,
      ui: partialService<Context["ui"]>("native UI", {
        setStatus(_key, value) { statuses.push(value); }, notify(message) { notices.push(message); },
        select: async (_title, choices) => choices[0],
        async confirm(_title, message) { confirmations.push(message); return true; },
        custom: ((factory: Custom) => new Promise<unknown>((resolve, reject) => {
          const tui = { terminal: { columns: 100, rows: 30 }, requestRender() {} } as Parameters<Custom>[0];
          const keys = { matches(data: string, action: string) {
            const key = action.split(".").at(-1);
            return (key === "up" && data === UP) || (key === "down" && data === DOWN) ||
              (key === "confirm" && (data === ENTER || data === " ")) || (key === "cancel" && data === ESCAPE);
          } } as Parameters<Custom>[2];
          const theme = { fg: (_style: string, text: string) => text } as Parameters<Custom>[1];
          let component: Screen | undefined;
          void Promise.resolve(factory(tui, theme, keys, value => {
            if (component) {
              component.dispose?.();
              const index = screens.lastIndexOf(component);
              if (index >= 0) screens.splice(index, 1);
            }
            resolve(value);
          })).then(value => {
            component = value;
            screens.push(value);
            const menu = value as unknown as { title?: unknown; options?: unknown; handleInput?: (data: string) => void };
            if (typeof menu.title === "string" && Array.isArray(menu.options) && typeof menu.handleInput === "function") {
              if (menu.options.length === 2 && menu.options[0] === "Yes" && menu.options[1] === "No") {
                confirmations.push(menu.title.split("\n").slice(1).join("\n"));
              }
              queueMicrotask(() => { if (screens.includes(value)) menu.handleInput!(ENTER); });
            }
          }, reject);
        })) as Context["ui"]["custom"],
      }),
    });
    const pi = partialService<ExtensionAPI>("native Pi", {
      events: { emit(name, data) { bus.emit(name, data); }, on(name, listener) {
        bus.on(name, listener); return () => { bus.off(name, listener); };
      } },
      on(name: string, handler: unknown) {
        let bucket = handlers.get(name);
        if (!bucket) { bucket = new Set(); handlers.set(name, bucket); }
        bucket.add(handler); return () => { bucket.delete(handler); };
      },
      registerCommand(name, command) { commands.set(name, command); },
      registerTool(tool) { tools.set(tool.name, tool); },
      getAllTools() { return [...tools].map(([name, tool]) => ({ name, description: tool.description,
        parameters: tool.parameters, exposure: tool.exposure ?? "direct",
        ...(sourceInfo.has(name) ? { sourceInfo: sourceInfo.get(name)! } : {}) } as ReturnType<ExtensionAPI["getAllTools"]>[number])); },
      setActiveTools(ids) { active.push([...ids]); },
      getActiveTools() { return [...(active.at(-1) ?? [])]; },
    });
    configureNativeServices(pi, factory);
    for (const id of EXTENSION_IDS) {
      if (id === "tool-profiles") {
        assert.equal(extension(pi), undefined);
        assert.ok(commands.has("profile"), "native command registration must be synchronous");
      } else {
        defineManagedExtension(id, () => { throw new Error("Managed callback must not run for a native root"); }, (_pi, native) => {
          native.onLifecycle({ ready(value) { runtime = value; } });
        })(pi);
      }
    }
    return { manager, pi, context, commands, tools, sourceInfo, statuses, notices, active, bus, confirmations,
      get screen() { return screens.at(-1); },
      async boundary(name: string, event: object = {}) {
        const results: unknown[] = [];
        for (const hook of handlers.get(name) ?? []) results.push(await (hook as (event: object, ctx: Context) => unknown)(event, context));
        return results;
      },
      setIdle(value: boolean) { idle = value; },
      coordinator: getNativeCoordinator(pi),
      async command(args: string, mode: Context["mode"] = "rpc") {
        await commands.get("profile")!.handler(args, new Proxy(context, { get(target, key) { return key === "mode" ? mode : Reflect.get(target, key); } }));
      },
      async call(name: string, args: JsonObject) {
        const tool = tools.get(name);
        if (!tool) throw new Error(`Missing native schema ${name}`);
        return tool.execute("native-profile-test", args, undefined, undefined, context);
      },
    };
  };
  let current: ReturnType<typeof make> | undefined;
  const manager = () => SessionManager.create(directory, join(directory, ".harness", "native-sessions"));
  t.after(async () => { try { await current?.coordinator.dispose(); } finally { await rm(directory, { recursive: true, force: true }); } });
  return {
    directory, manager,
    get runtime() { if (!runtime) throw new Error("Native runtime not prepared"); return runtime; },
    get providerCalls() { return providerCalls; },
    async start(session = manager(), reason: "startup" | "new" | "resume" | "fork" | "reload" = "startup", expectedState = "ready") {
      await current?.coordinator.dispose();
      const metadata = join(directory, ".harness", "session-policy.json");
      const before = await readFile(metadata, "utf8").catch((error: unknown) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
        throw error;
      });
      current = make(session);
      if (before !== undefined) assert.equal(await readFile(metadata, "utf8"), before, "discovery must not reset durable selection");
      await assert.rejects(current.command("list"), /Native harness unavailable/u);
      await current.coordinator.start(current.pi, current.context, reason);
      assert.equal(current.coordinator.state, expectedState, String(current.coordinator.error));
      return current;
    },
  };
}

test("native profile: interruption after copy creation cannot register provisional Write", { timeout: 20000 }, async (t) => {
  let interrupt = false;
  let interruptedCopy: string | undefined;
  const factory = createNativeCompositionFactory({ async workspaceFactory(options) {
    const { createWorkspaceServices } = await import("../../../core/workspace/service.ts");
    const backend = await createWorkspaceServices(options);
    return { ...backend, workspace: { ...backend.workspace, async createRootCopy(...args) {
      const copy = await backend.workspace.createRootCopy(...args);
      if (interrupt) {
        interruptedCopy = copy.id;
        assert.equal(args[2].profileId, "ask");
        assert.ok(args[2].write.every(rule => rule.effect === "deny"));
        assert.equal(args[2].command, "deny");
        throw new Error("interrupted after durable working copy creation");
      }
      return copy;
    } } };
  } });
  const f = await nativeFixture(t, factory);
  await (await f.start()).command("switch ask");
  const fresh = f.manager();
  interrupt = true;
  const interrupted = await f.start(fresh, "new", "unavailable");
  assert.match(String(interrupted.coordinator.error), /interrupted after durable working copy/u);
  const id = nativeSessionBinding(interrupted.context).rootAgentId;
  const metadata = JSON.parse(await readFile(join(f.directory, ".harness", "session-policy.json"), "utf8"));
  assert.equal(metadata.value.sessions.agents.some((agent: { id: string }) => agent.id === id), false);
  // Leave the injection armed: recovery must reuse the already persisted copy.
  const resumed = await f.start(fresh, "resume");
  assert.equal((await f.runtime.sessions.requireAgent(id)).workingCopyId, interruptedCopy);
  assert.equal((await f.runtime.policy.effective(id)).profileId, "ask");
  assert.equal(resumed.statuses.at(-1), "Ask");
  await resumed.command("switch write");
  assert.ok((await f.runtime.policy.effective(id)).write.some(rule => rule.effect === "allow"), "Ask must not narrow the permanent workspace ceiling");
});

test("native profile: actual factory preserves SDK schemas, visible tools and policy-backed Ask/Minimal dispatch", { timeout: 20000 }, async (t) => {
  const f = await nativeFixture(t);
  const sdk = await f.start();
  const runtime = f.runtime;
  const id = runtime.scope.agentId;
  assert.equal(id, nativeSessionBinding(sdk.context).rootAgentId);
  const write = (await new ToolProfilesController({ runtime }).list()).find(profile => profile.id === "write")!;
  assert.ok(!runtime.tools.capabilities().some(tool => tool.id === "codemode"), "pi-config no longer registers Code Mode");
  assert.deepEqual(write.tools, runtime.tools.capabilities().map(tool => tool.id).sort());
  for (const name of ["read", "write", "edit", "bash", "powershell", "grep", "find", "ls"]) {
    assert.equal(sdk.tools.get(name)!.parameters.type, "object", name);
    assert.ok(write.tools.includes(name), name);
  }
  assert.deepEqual(sdk.active.at(-1), runtime.tools.directToolsAllowedBy(await runtime.policy.effective(id)));
  await sdk.command("switch ask");
  const ask = await runtime.policy.effective(id);
  for (const alias of ["read", "grep", "find", "ls"]) assert.ok(ask.toolIds.includes(alias), alias);
  assert.equal(ask.command, "deny");
  assert.match(JSON.stringify(await sdk.call("read", { path: "source.txt" })), /native permitted source/u);
  await assert.rejects(sdk.call("bash", { command: "echo must-not-run" }));
  await assert.rejects(runtime.tools.dispatch(id, "write", { path: "source.txt", content: "must-not-write" }));
  // Visibility is not authority, including indirect calls that do not consult Pi's active list.
  sdk.pi.setActiveTools(["bash", "write"]);
  await assert.rejects(runtime.tools.dispatch(id, "bash", { command: "echo must-not-run" }));
  await sdk.command("switch minimal");
  assert.deepEqual(sdk.active.at(-1), []);
  assert.deepEqual((await runtime.policy.effective(id)).toolIds, []);
  await assert.rejects(sdk.call("read", { path: "source.txt" }));
  await assert.rejects(runtime.tools.dispatch(id, "grep", { pattern: "native", path: "." }));
  const copy = await runtime.workspace.currentWorkingCopy(id);
  const attached = await runtime.workspace.readAllowedFile(id, { workspaceId: copy.workspaceId, rootId: "project", path: "source.txt" }, { maxBytes: 100 });
  assert.match(attached.text, /native permitted source/u);
  assert.equal(f.providerCalls, 0);
});

test("native Ask and Minimal can persist staged write/edit without enabling shell or network", { timeout: 20000 }, async (t) => {
  let commandCalls = 0;
  const f = await nativeFixture(t, createNativeCompositionFactory({ commandBackend: () => ({
    async probe() { return { available: true }; }, async cancelFor() {},
    async run() { commandCalls++; throw new Error("Command must not reach the backend"); },
  }) }));
  const sdk = await f.start();
  const runtime = f.runtime, agentId = runtime.scope.agentId;
  const controller = new ToolProfilesController({ runtime });
  const workspace = await runtime.workspace.policyFor(agentId);
  const copy = await runtime.workspace.currentWorkingCopy(agentId);
  for (const profile of (await controller.list()).slice(1, 3)) {
    const { id, schemaVersion: _version, ...draft } = profile;
    const tools = ["write", "edit", "bash", "powershell"];
    const shellOnly = await controller.edit(profile, { ...draft, tools: ["bash", "powershell"] });
    assert.deepEqual(shellOnly.write, [], "denied shell tools do not add write rules");
    const { id: _id, schemaVersion: _editedVersion, ...editedDraft } = shellOnly;
    const saved = await controller.edit(shellOnly, { ...editedDraft, tools });
    assert.deepEqual(saved.write, workspace.write);
    assert.deepEqual(await controller.duplicate(id, `${profile.name} copy`).then(copy => copy.write), workspace.write);
    await sdk.command(`switch ${id}`);
    const effective = await runtime.policy.effective(agentId);
    assert.deepEqual(effective.toolIds, tools);
    assert.equal(effective.command, "deny");
    assert.equal(effective.commandNetwork, "off");
    assert.deepEqual(effective.write, workspace.write);

    const path = `${id}.txt`;
    await sdk.call("write", { path, content: "before\n" });
    await sdk.call("edit", { path, edits: [{ oldText: "before", newText: "after" }] });
    assert.equal(await readFile(join(copy.roots[0]!.stagedDirectory, path), "utf8"), "after\n");
    await assert.rejects(sdk.call("write", { path: "../outside.txt", content: "outside" }));
    await assert.rejects(sdk.call("edit", { path: join(f.directory, "source.txt"), edits: [{ oldText: "native", newText: "outside" }] }));
    await assert.rejects(sdk.call("bash", { command: "echo must-not-run" }), /denied/u);
    await assert.rejects(sdk.call("powershell", { command: "echo must-not-run" }), /unsupported/u);
  }
  assert.deepEqual((await controller.list()).slice(1, 3).map(profile => profile.tools), [
    ["write", "edit", "bash", "powershell"], ["write", "edit", "bash", "powershell"],
  ]);
  assert.equal(commandCalls, 0);
  assert.equal(await readFile(join(f.directory, "source.txt"), "utf8"), "native permitted source\n");
});

test("native profile: new/resume/fork/reload clean up old bindings and restore the durable custom session selection", { timeout: 20000 }, async (t) => {
  const f = await nativeFixture(t);
  const original = await f.start();
  const originalRuntime = f.runtime;
  const root = await originalRuntime.sessions.requireAgent(originalRuntime.scope.agentId);
  await original.command("duplicate ask Native custom");
  const custom = (await new ToolProfilesController({ runtime: originalRuntime }).list()).find(profile => profile.name === "Native custom")!;
  await original.command(`switch ${custom.id}`);
  assert.equal((await originalRuntime.sessions.requireAgent(root.id)).profileId, custom.id);
  const next = await f.start(undefined, "new");
  assert.notEqual(f.runtime.scope.agentId, root.id);
  assert.equal((await f.runtime.sessions.requireAgent(f.runtime.scope.agentId)).profileId, custom.id);
  await next.command("switch ask");
  assert.equal(original.statuses.at(-1), undefined);
  await assert.rejects(original.command("switch write"), /Native harness unavailable/u);
  const resumed = await f.start(original.manager, "resume");
  assert.equal(next.statuses.at(-1), undefined);
  const restored = await f.runtime.sessions.requireAgent(root.id);
  assert.equal(restored.profileId, custom.id);
  assert.equal(restored.workingCopyId, root.workingCopyId);
  assert.deepEqual(restored.session, root.session);
  assert.match(resumed.statuses.at(-1)!, /Native custom/u);
  const reloaded = await f.start(original.manager, "reload");
  assert.equal(resumed.statuses.at(-1), undefined);
  assert.equal((await f.runtime.sessions.requireAgent(root.id)).profileId, custom.id);
  await assert.rejects(resumed.command("list"), /Native harness unavailable/u);
  const forked = await f.start(undefined, "fork");
  assert.notEqual(f.runtime.scope.agentId, root.id);
  assert.equal(reloaded.statuses.at(-1), undefined);
  assert.equal((await f.runtime.sessions.requireAgent(f.runtime.scope.agentId)).profileId, "ask", "restoring an older chat does not replace the preference");
  await forked.command("switch minimal");
  assert.deepEqual(forked.active.at(-1), []);
  assert.equal(f.providerCalls, 0);
});

test("native profile: pending survives reopen, and missing saved and remembered selections differ", { timeout: 20000 }, async (t) => {
  const f = await nativeFixture(t);
  const original = await f.start();
  await original.command("duplicate minimal Removable");
  const custom = (await new ToolProfilesController({ runtime: f.runtime }).list()).find(profile => profile.name === "Removable")!;
  await original.command(`switch ${custom.id}`);
  original.setIdle(false);
  await original.command("switch ask");
  const resumed = await f.start(original.manager, "resume");
  assert.equal(resumed.statuses.at(-1), "Removable · Ask (queued)");
  await resumed.command(`switch ${custom.id}`);
  assert.equal(resumed.statuses.at(-1), "Removable");
  await rm(join(f.directory, ".harness", "tool-profiles.json"));
  const missing = await f.start(original.manager, "resume");
  assert.equal((await f.runtime.sessions.requireAgent(f.runtime.scope.agentId)).profileId, custom.id);
  assert.deepEqual(missing.active.at(-1), []);
  assert.match(missing.statuses.at(-1)!, /blocked/u);
  const next = await f.start(undefined, "new");
  assert.equal(next.statuses.at(-1), "Ask");
  assert.match(next.notices.at(-1)!, /missing; using Ask/u);
  const repair = await f.start(original.manager, "resume");
  await repair.command("switch minimal");
  assert.equal(repair.statuses.at(-1), "Minimal");
});

test("native missing preference keeps original Ask through reopen, reload and late refresh until explicitly selected", { timeout: 20000 }, async (t) => {
  const f = await nativeFixture(t);
  const original = await f.start();
  const controller = new ToolProfilesController({ runtime: f.runtime });
  const [, ask] = await controller.list();
  const { id: _id, schemaVersion: _version, ...draft } = ask!;
  const configured = await controller.edit(ask!, { ...draft, tools: ["write"] });
  const custom = await controller.duplicate("minimal", "Missing remembered profile");
  await original.command(`switch ${custom.id}`);
  await controller.delete(custom);

  const assertOriginalAsk = async (remembered = custom.id) => {
    const runtime = f.runtime, agentId = runtime.scope.agentId;
    const policy = await runtime.policy.effective(agentId);
    assert.equal(policy.profileId, "ask");
    assert.deepEqual(policy.toolIds, ask!.tools);
    assert.ok(policy.write.every(rule => rule.effect === "deny"));
    assert.equal(policy.command, "deny");
    assert.equal(policy.commandNetwork, "off");
    assert.equal(await runtime.native!.profiles!.last(), remembered);
    await assert.rejects(runtime.tools.dispatch(agentId, "write", { path: "fallback.txt", content: "denied" }), /denied/u);
  };
  const fresh = await f.start(undefined, "new");
  assert.match(fresh.notices.at(-1)!, /using Ask.*original read-only/u);
  await assertOriginalAsk();
  await fresh.command("reload");
  await assertOriginalAsk();
  const resumed = await f.start(fresh.manager, "resume");
  await assertOriginalAsk();
  const reloaded = await f.start(resumed.manager, "reload");
  await refreshNativeProfile(f.runtime);
  await assertOriginalAsk();

  const runtime = f.runtime, agentId = runtime.scope.agentId;
  reloaded.setIdle(false);
  const beforeReload = await runtime.policy.effective(agentId);
  await refreshNativeProfile(runtime);
  await reloaded.command("reload");
  assert.deepEqual(await runtime.policy.effective(agentId), beforeReload);
  reloaded.setIdle(true);
  await reloaded.boundary("agent_settled");
  await assertOriginalAsk();

  reloaded.setIdle(false);
  const running = await runtime.policy.effective(agentId);
  await reloaded.command("Ask");
  assert.deepEqual(await runtime.policy.effective(agentId), running);
  assert.equal(reloaded.statuses.at(-1), "Ask · Ask (queued)");
  await assertOriginalAsk("ask");
  const queued = await f.start(fresh.manager, "resume");
  await assertOriginalAsk("ask");
  assert.equal(queued.statuses.at(-1), "Ask · Ask (queued)");
  await queued.boundary("before_agent_start");
  assert.deepEqual((await f.runtime.policy.effective(agentId)).toolIds, configured.tools);
  assert.deepEqual(await f.runtime.native!.profiles!.pending(), {});
  await queued.call("write", { path: "fallback.txt", content: "explicitly authorized" });
  await f.start(fresh.manager, "resume");
  assert.deepEqual((await f.runtime.policy.effective(agentId)).toolIds, configured.tools);
});

test("native invalid catalog is not a missing remembered profile", { timeout: 20000 }, async (t) => {
  const f = await nativeFixture(t);
  const original = await f.start();
  await original.command("switch minimal");
  const controller = new ToolProfilesController({ runtime: f.runtime });
  await writeFile(controller.store.file, "{", { mode: 0o600 });
  const chat = await f.start(undefined, "new");
  assert.deepEqual(chat.active.at(-1), []);
  assert.deepEqual(await chat.boundary("input"), [{ action: "handled" }]);
  assert.match(chat.notices.at(-1)!, /invalid UTF-8 JSON/u);
  assert.equal((await f.runtime.native!.profiles!.pending()).fallbackAsk, undefined);
  assert.equal(await f.runtime.native!.profiles!.last(), "minimal");
});

test("native picker opens only for bare TUI /profile, queues selection, and aborts on teardown", { timeout: 20000 }, async (t) => {
  const f = await nativeFixture(t);
  const sdk = await f.start();
  await sdk.command("switch ask");
  await sdk.command("show", "tui");
  assert.equal(sdk.screen, undefined);
  assert.match(sdk.notices.at(-1)!, /Profile: Ask/u);
  const cancelled = sdk.command("", "tui");
  await until(() => !!sdk.screen);
  assert.match(sdk.screen!.render(100).join("\n"), /→ ✓ Ask/u);
  sdk.screen!.handleInput?.(DOWN);
  sdk.screen!.handleInput?.(ESCAPE);
  await cancelled;
  assert.equal(sdk.statuses.at(-1), "Ask");
  sdk.setIdle(false);
  const choosing = sdk.command("", "tui");
  await until(() => !!sdk.screen);
  sdk.screen!.handleInput?.(UP);
  sdk.screen!.handleInput?.(ENTER);
  await choosing;
  assert.equal(sdk.statuses.at(-1), "Ask · Write (queued)");
  const queued = sdk.command("", "tui");
  await until(() => !!sdk.screen);
  assert.match(sdk.screen!.render(100).join("\n"), /→ {3}Write \[queued\]/u);
  await sdk.coordinator.dispose();
  await queued;
  assert.equal(sdk.screen, undefined);
});

test("native built-in edit changes only tools, persists, and refreshes authority at the next run boundary", { timeout: 20000 }, async (t) => {
  const f = await nativeFixture(t);
  const sdk = await f.start();
  const controller = new ToolProfilesController({ runtime: f.runtime });
  const before = (await controller.list()).find(profile => profile.id === "write")!;
  assert.ok(before.tools.includes("bash"));

  const management = sdk.command("", "tui");
  await until(() => !!sdk.screen);
  const picker = sdk.screen!;
  for (let press = 0; press < 5; press++) picker.handleInput?.(DOWN);
  picker.handleInput?.(ENTER);
  await until(() => !!sdk.screen && sdk.screen !== picker);
  const toggle = sdk.screen!;
  assert.match(toggle.render(100).join("\n"), /bash/u);
  for (const character of "bash") toggle.handleInput?.(character);
  toggle.handleInput?.("\r");
  toggle.handleInput?.("\x1b[27;5;115~");
  await until(() => picker.render(100).join("\n").includes("Saved Write."));
  const edited = (await controller.list()).find(profile => profile.id === "write")!;
  assert.ok(!edited.tools.includes("bash"));
  assert.deepEqual({ ...edited, tools: before.tools }, before, "a built-in edit must preserve every non-tool field");
  assert.ok((await f.runtime.policy.effective(f.runtime.scope.agentId)).toolIds.includes("bash"), "the current run keeps its existing authority");
  assert.match(await readFile(controller.store.file, "utf8"), /"builtinTools"[\s\S]*"write"/u);
  picker.handleInput?.(ESCAPE);
  await management;

  await sdk.boundary("before_agent_start");
  assert.equal((await f.runtime.policy.effective(f.runtime.scope.agentId)).profileId, "write");
  assert.ok(!(await f.runtime.policy.effective(f.runtime.scope.agentId)).toolIds.includes("bash"));
  await f.start(sdk.manager, "resume");
  const restored = (await new ToolProfilesController({ runtime: f.runtime }).list()).find(profile => profile.id === "write")!;
  assert.deepEqual(restored.tools, edited.tools);
  assert.ok(!(await f.runtime.policy.effective(f.runtime.scope.agentId)).toolIds.includes("bash"));
  assert.equal(f.providerCalls, 0);
});

test("native tool picker identifies native aliases and leaves host-only names unmanaged", { timeout: 20000 }, async (t) => {
  const f = await nativeFixture(t);
  const sdk = await f.start();
  const runtime = f.runtime;
  const extensionTool = "extension_probe";
  runtime.tools.register({ capability: { id: extensionTool, kind: "read", operations: ["read"], execution: "policy-backed", exposure: "direct" },
    async describeOperation() { throw new Error("Registration-only picker test tool"); }, async execute() { throw new Error("Registration-only picker test tool"); },
  });
  sdk.pi.registerTool({ name: extensionTool, label: "Extension probe", description: "Fixture source metadata",
    parameters: { type: "object", properties: {} } as ToolDefinition["parameters"], async execute() { throw new Error("Must not run"); } });
  sdk.sourceInfo.set(extensionTool, { path: "/extensions/subagents/index.ts", source: "local", scope: "project", origin: "top-level" });
  await refreshNativeProfile(runtime);
  const packageTool = "package_probe";
  runtime.tools.register({ capability: { id: packageTool, kind: "read", operations: ["read"], execution: "policy-backed", exposure: "direct" },
    async describeOperation() { throw new Error("Registration-only picker test tool"); }, async execute() { throw new Error("Registration-only picker test tool"); },
  });
  sdk.pi.registerTool({ name: packageTool, label: "Package probe", description: "Fixture package source metadata",
    parameters: { type: "object", properties: {} } as ToolDefinition["parameters"], async execute() { throw new Error("Must not run"); } });
  sdk.sourceInfo.set(packageTool, { path: "/cache/extensions/private-extension/index.ts", source: "git:https://example.invalid/extensions/private-extension.git", scope: "user", origin: "package" });
  await refreshNativeProfile(runtime);
  const sourceBuiltIn = "source_builtin_probe";
  runtime.tools.register({ capability: { id: sourceBuiltIn, kind: "read", operations: ["read"], execution: "policy-backed", exposure: "direct" },
    async describeOperation() { throw new Error("Registration-only picker test tool"); }, async execute() { throw new Error("Registration-only picker test tool"); },
  });
  await refreshNativeProfile(runtime);
  sdk.pi.registerTool({ name: sourceBuiltIn, label: "Source built-in probe", description: "Reports safe fixture status\nand recent activity.",
    parameters: { type: "object", properties: {} } as ToolDefinition["parameters"], async execute() { throw new Error("Must not run"); } });
  sdk.sourceInfo.set(sourceBuiltIn, { path: "builtin:fixture", source: "builtin:fixture", scope: "user", origin: "top-level" });
  const sourceBuiltInNoDescription = "source_builtin_no_description";
  runtime.tools.register({ capability: { id: sourceBuiltInNoDescription, kind: "read", operations: ["read"], execution: "policy-backed", exposure: "direct" },
    async describeOperation() { throw new Error("Registration-only picker test tool"); }, async execute() { throw new Error("Registration-only picker test tool"); },
  });
  await refreshNativeProfile(runtime);
  sdk.pi.registerTool({ name: sourceBuiltInNoDescription, label: "Built-in without description", description: "",
    parameters: { type: "object", properties: {} } as ToolDefinition["parameters"], async execute() { throw new Error("Must not run"); } });
  sdk.sourceInfo.set(sourceBuiltInNoDescription, { path: "builtin:fixture", source: "builtin:fixture", scope: "user", origin: "top-level" });

  sdk.pi.registerTool({ name: "mcp_only", label: "MCP only", description: "Host registration without a profile route",
    parameters: { type: "object", properties: {} } as ToolDefinition["parameters"], async execute() { throw new Error("Must not run"); } });
  sdk.pi.registerTool({ name: "tool_search", label: "Tool search", description: "Deferred activation for finding tools across the configured catalog, with additional metadata that should not hide its policy status.",
    parameters: { type: "object", properties: {} } as ToolDefinition["parameters"], async execute() { throw new Error("Must not run"); } });
  sdk.sourceInfo.set("tool_search", { path: "builtin:tool-search", source: "builtin", scope: "temporary", origin: "top-level" });
  const mcpFixtures: readonly [string, string, string][] = [
    ["mcp__stock_tool", "builtin:mcp", "builtin"],
    ["mcp__adapter_tool", "/extensions/adapter/index.ts", "local"],
  ];
  for (const [name, path, source] of mcpFixtures) {
    sdk.pi.registerTool({ name, label: name, description: "MCP source fixture", parameters: { type: "object", properties: {} } as ToolDefinition["parameters"],
      async execute() { throw new Error("Must not run"); } });
    sdk.sourceInfo.set(name, { path, source, scope: "project", origin: "top-level" } as ReturnType<ExtensionAPI["getAllTools"]>[number]["sourceInfo"]);
  }

  const controller = new ToolProfilesController({ runtime });
  const before = (await controller.list()).find((profile) => profile.id === "write")!;
  assert.ok(before.tools.includes(extensionTool));
  const picker = sdk.command("", "tui");
  await until(() => !!sdk.screen);
  const main = sdk.screen!;
  for (let press = 0; press < 5; press++) main.handleInput?.(DOWN);
  main.handleInput?.(ENTER);
  await until(() => !!sdk.screen && sdk.screen !== main);
  const toggle = sdk.screen!;
  const rows = toggle.render(160).join("\n");
  assert.match(rows, /bash/u, "native tool aliases remain available");
  assert.ok(rows.split("\n").includes("built-in"), "the built-in group heading remains visible");
  assert.match(rows, /Enabled tools/u);
  toggle.handleInput?.("\x15");
  for (const character of "mcp__stock_tool") toggle.handleInput?.(character);
  const stockMcp = toggle.render(120).join("\n");
  assert.match(stockMcp, /mcp__stock_tool .*load pi-config MCP wrapper with `pi -e …\/mcp-extension\.ts`/u,
    "stock builtin MCP explains how to get the profile-managed replacement");
  toggle.handleInput?.("\x15");
  for (const character of "mcp__adapter_tool") toggle.handleInput?.(character);
  const adapterMcp = toggle.render(120).join("\n");
  assert.match(adapterMcp, /mcp__adapter_tool .*third-party MCP adapter; not managed by profiles/u,
    "third-party MCP-shaped tools remain disabled and identify their distinct authority");
  toggle.handleInput?.("\x15");
  for (const character of "source_builtin_probe") toggle.handleInput?.(character);
  const describedBuiltIn = toggle.render(100).join("\n");
  assert.match(describedBuiltIn, /source_builtin_probe Reports safe fixture status and recent activity\./u, "built-in description replaces the inline badge");
  assert.doesNotMatch(describedBuiltIn, /source_builtin_probe \[built-in\]/u, "built-in source badge is omitted");
  toggle.handleInput?.("\x15");
  for (const character of "source_builtin_no_description") toggle.handleInput?.(character);
  const undescribedBuiltIn = toggle.render(100).join("\n");
  assert.match(undescribedBuiltIn, /source_builtin_no_description/u, "built-ins with missing descriptions remain listed");
  assert.doesNotMatch(undescribedBuiltIn, /source_builtin_no_description \[built-in\]/u, "missing descriptions do not invent a replacement badge");
  toggle.handleInput?.("\x15");
  assert.doesNotMatch(rows, /\(read, direct\)/u);

  for (const character of "extension_probe") toggle.handleInput?.(character);
  const extensionRows = toggle.render(160).join("\n");
  assert.match(extensionRows, /✓ extension_probe \[subagents\]/u, "extension source paths are reduced to a short source label");
  assert.doesNotMatch(extensionRows, /\/extensions\/subagents/u, "filesystem paths are not displayed");
  assert.doesNotMatch(extensionRows, /extension_probe \[built-in\]/u, "an extension is not assumed built-in");
  toggle.handleInput?.("\x15");
  for (const character of "package_probe") toggle.handleInput?.(character);
  const packageRows = toggle.render(160).join("\n");
  assert.match(packageRows, /✓ package_probe \[private-extension\]/u);
  assert.doesNotMatch(packageRows, /https:\/\/example\.invalid/u, "package URLs are not displayed");
  toggle.handleInput?.("\x15");
  for (const character of "mcp_only") toggle.handleInput?.(character);
  const hostRows = toggle.render(160).join("\n");
  assert.match(hostRows, /mcp_only \[extension\] \[not managed by profiles\]/u);
  assert.doesNotMatch(hostRows, /✓ mcp_only/u);
  toggle.handleInput?.(ENTER);
  assert.doesNotMatch(toggle.render(160).find((line) => line.includes("mcp_only"))!, /✓/u);
  toggle.handleInput?.("\x15");
  for (const character of "tool_search") toggle.handleInput?.(character);
  const deferredRows = toggle.render(160);
  const deferredRow = () => toggle.render(160).find((line) => line.includes("tool_search Deferred"))!;
  assert.match(deferredRows.join("\n"), /tool_search Deferred activation/u, "Pi built-in tool_search is a profile-managed row");
  assert.doesNotMatch(deferredRow(), /✓/u, "managed built-ins default OFF");
  toggle.handleInput?.(ENTER);
  assert.match(deferredRow(), /✓/u, "managed built-in is toggleable");
  toggle.handleInput?.(ENTER);
  assert.doesNotMatch(deferredRow(), /✓/u);
  toggle.handleInput?.("\x13");
  await until(() => main.render(100).join("\n").includes("Saved Write."));
  const after = (await controller.list()).find((profile) => profile.id === "write")!;
  assert.deepEqual(after.tools, before.tools, "only the exact policy-backed selection is saved; the host-only name is never added");
  assert.ok(!after.tools.includes("mcp_only"));
  sdk.screen!.handleInput?.(ESCAPE);
  await picker;
});

 test("native picker deletion leaves current authority intact and blocks the next run even with a valid queued choice", { timeout: 20000 }, async (t) => {
  const f = await nativeFixture(t);
  const sdk = await f.start();
  await sdk.command("duplicate ask Removable");
  const runtime = f.runtime;
  const controller = new ToolProfilesController({ runtime });
  const custom = (await controller.list()).find(profile => profile.name === "Removable")!;
  await sdk.command(`switch ${custom.id}`);
  const policy = await runtime.policy.effective(runtime.scope.agentId);
  sdk.setIdle(false);
  const management = sdk.command("", "tui");
  await until(() => !!sdk.screen);
  for (let press = 0; press < 4; press++) sdk.screen!.handleInput?.(DOWN);
  sdk.screen!.handleInput?.(ENTER);
  await until(() => sdk.screen?.render(100).join("\n").includes("No replacement was selected.") === true);
  assert.equal(sdk.confirmations.length, 1);
  assert.match(sdk.confirmations[0]!, /replacement is required before the next run/u);
  assert.match(sdk.confirmations[0]!, /project default/u);
  assert.equal(await runtime.native!.profiles!.last(), custom.id);
  sdk.screen!.handleInput?.(ESCAPE);
  await management;
  assert.deepEqual(await runtime.policy.effective(runtime.scope.agentId), policy);
  await sdk.command("switch write");
  sdk.setIdle(true);
  await sdk.boundary("agent_settled", { aborted: false });
  assert.match(sdk.statuses.at(-1)!, /blocked/u);
  assert.deepEqual(sdk.active.at(-1), []);
  assert.deepEqual(await sdk.boundary("input"), [{ action: "handled" }]);
  await sdk.command("switch minimal");
  assert.equal(sdk.statuses.at(-1), "Minimal");
});

test("native text selectors use exact IDs or case-insensitive names through the queued activation path", { timeout: 20000 }, async (t) => {
  const f = await nativeFixture(t);
  const sdk = await f.start();
  await sdk.command("aSk");
  assert.equal((await f.runtime.policy.effective(f.runtime.scope.agentId)).profileId, "ask");

  await sdk.command("duplicate minimal Name With Spaces");
  const spaced = (await new ToolProfilesController({ runtime: f.runtime }).list()).find(profile => profile.name === "Name With Spaces")!;
  await sdk.command("nAmE wItH sPaCeS");
  assert.equal((await f.runtime.policy.effective(f.runtime.scope.agentId)).profileId, spaced.id);

  await sdk.command('duplicate minimal "Literal Name"');
  const quoted = (await new ToolProfilesController({ runtime: f.runtime }).list()).find(profile => profile.name === '"Literal Name"')!;
  await sdk.command('"literal name"');
  assert.equal((await f.runtime.policy.effective(f.runtime.scope.agentId)).profileId, quoted.id);

  await sdk.command("duplicate minimal Name Collision");
  const collisions = (await new ToolProfilesController({ runtime: f.runtime }).list()).filter(profile => profile.name === "Name Collision");
  await sdk.command("duplicate minimal Name Collision");
  await sdk.command("name collision");
  assert.equal((await f.runtime.policy.effective(f.runtime.scope.agentId)).profileId, quoted.id);
  assert.match(sdk.notices.at(-1)!, /ambiguous/u);
  await sdk.command(collisions[0]!.id);
  assert.equal((await f.runtime.policy.effective(f.runtime.scope.agentId)).profileId, collisions[0]!.id);

  await sdk.command("duplicate minimal list");
  const managementCollision = (await new ToolProfilesController({ runtime: f.runtime }).list()).find(profile => profile.name === "list")!;
  await sdk.command("list");
  assert.equal((await f.runtime.policy.effective(f.runtime.scope.agentId)).profileId, collisions[0]!.id);
  assert.match(sdk.notices.at(-1)!, new RegExp(managementCollision.id, "u"));
  await sdk.command(managementCollision.id);
  assert.equal((await f.runtime.policy.effective(f.runtime.scope.agentId)).profileId, managementCollision.id);

  await sdk.command("switch ask");
  sdk.setIdle(false);
  const running = await f.runtime.policy.effective(f.runtime.scope.agentId);
  await sdk.command("switch Name With Spaces");
  assert.match(sdk.notices.at(-1)!, /Usage: \/profile switch <id>/u);
  assert.deepEqual(await f.runtime.policy.effective(f.runtime.scope.agentId), running);
  assert.equal((await f.runtime.native!.profiles!.pending()).queuedId, undefined);
  await sdk.command("WRITE");
  assert.equal((await f.runtime.policy.effective(f.runtime.scope.agentId)).profileId, "ask");
  assert.equal((await f.runtime.sessions.requireAgent(f.runtime.scope.agentId)).profileId, "ask");
  assert.equal((await f.runtime.native!.profiles!.pending()).queuedId, "write");
  assert.equal(sdk.statuses.at(-1), "Ask · Write (queued)");
  sdk.setIdle(true);
  await sdk.boundary("agent_settled", { aborted: false });
  assert.equal((await f.runtime.policy.effective(f.runtime.scope.agentId)).profileId, "write");
  assert.equal((await f.runtime.native!.profiles!.pending()).queuedId, undefined);
});

test("native profile: public event bridge lists stable choices, activates through controller, and resyncs safely", { timeout: 20000 }, async (t) => {
  const f = await nativeFixture(t);
  const sdk = await f.start();
  const request = <T>(value: unknown): Promise<T> => new Promise((resolve) => {
    sdk.pi.events.emit(NATIVE_PROFILES_REQUEST, { ...value as object, reply: resolve });
  });
  const listed = await request<{ choices: { id: string; name: string; description: string; selected: boolean }[]; selectedId: string }>({ type: "list" });
  assert.equal(listed.selectedId, "write");
  assert.deepEqual(listed.choices.map(choice => choice.id).slice(0, 3), ["write", "ask", "minimal"]);
  assert.ok(listed.choices.every(choice => choice.name && choice.description));
  assert.match(listed.choices.find(choice => choice.id === "write")!.description, /^All callable tools$/u);
  assert.match(listed.choices.find(choice => choice.id === "ask")!.description, /^Read and search; no writes or commands$/u);
  assert.match(listed.choices.find(choice => choice.id === "minimal")!.description, /^No callable tools$/u);
  const controller = new ToolProfilesController({ runtime: f.runtime });
  const builtins = await controller.list();
  for (const [id, tools] of [["write", []], ["ask", ["write"]], ["minimal", ["read"]]] as const) {
    const expected = builtins.find(profile => profile.id === id)!;
    await controller.edit(expected, { name: expected.name, tools, read: expected.read, write: expected.write,
      command: expected.command, commandNetwork: expected.commandNetwork });
  }
  const customized = await request<{ choices: { id: string; description: string }[] }>({ type: "list" });
  assert.match(customized.choices.find(choice => choice.id === "write")!.description, /0 tools; workspace permissions/u);
  assert.match(customized.choices.find(choice => choice.id === "ask")!.description, /1 tool; commands deny/u);
  assert.doesNotMatch(customized.choices.find(choice => choice.id === "ask")!.description, /no writes/u);
  assert.match(customized.choices.find(choice => choice.id === "minimal")!.description, /1 tool; commands deny/u);
  const changed: { reason: string }[] = [];
  let stop!: () => void;
  await new Promise<void>((resolve) => sdk.pi.events.emit(NATIVE_PROFILES_REQUEST, {
    type: "subscribe", changed: (notice: { reason: string }) => changed.push(notice), reply: (unsubscribe: () => void) => { stop = unsubscribe; resolve(); },
  }));
  const result = await request<{ selectedId: string; name: string }>({ type: "set", id: "ask" });
  assert.equal(result.selectedId, "ask");
  assert.equal((await f.runtime.policy.effective(f.runtime.scope.agentId)).profileId, "ask");
  assert.deepEqual(changed, [{ reason: "changed" }]);
  await sdk.command("duplicate ask Bridge custom");
  assert.deepEqual(changed.at(-1), { reason: "changed" });
  const invalid = await request<{ error: string }>({ type: "set", id: "unknown" });
  assert.match(invalid.error, /unknown profile/u);
  stop();
  await sdk.command("ls");
  assert.match(sdk.notices.at(-1)!, /custom-/u);
  assert.equal(f.providerCalls, 0);
});

test("native profile: late subagents registration refreshes the selected catalog without granting excluded tools",  { timeout: 20000 }, async (t) => {
  const f = await nativeFixture(t);
  const sdk = await f.start();
  const runtime = f.runtime;
  runtime.tools.register({ capability: { id: "subagents", kind: "delegate", operations: ["read"], execution: "policy-backed", exposure: "both" },
    async describeOperation() { throw new Error("Registration-only test tool"); }, async execute() { throw new Error("Registration-only test tool"); },
  });
  await refreshNativeProfile(runtime);
  assert.ok(sdk.active.at(-1)!.includes("agent"));
  await sdk.command("duplicate ask Custom read");
  const custom = (await new ToolProfilesController({ runtime }).list()).find(profile => profile.name === "Custom read")!;
  await sdk.command(`switch ${custom.id}`);
  await refreshNativeProfile(runtime);
  assert.equal((await runtime.sessions.requireAgent(runtime.scope.agentId)).profileId, custom.id);
  assert.ok(!sdk.active.at(-1)!.includes("agent"));
  await sdk.command("switch minimal");
  await refreshNativeProfile(runtime);
  assert.deepEqual(sdk.active.at(-1), []);
  assert.deepEqual((await runtime.policy.effective(runtime.scope.agentId)).toolIds, []);
  await assert.rejects(refreshNativeProfile(runtime, "foreign"), /outside/u);
  await sdk.coordinator.dispose();
  await assert.rejects(refreshNativeProfile(runtime), /unavailable/u);
});

test("native profile: a cancelled controller cannot install a late prospective policy", { timeout: 20000 }, async (t) => {
  const f = await nativeFixture(t);
  const sdk = await f.start();
  const runtime = f.runtime;
  let entered!: () => void;
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const cancelled = new AbortController();
  const controller = new ToolProfilesController({ runtime: { ...runtime, policy: { ...runtime.policy, async resolve(input) {
    if (input.selected.id === "write") { entered(); await gate; }
    return runtime.policy.resolve(input);
  } } }, signal: cancelled.signal });
  const activation = controller.activate("write");
  const rejected = assert.rejects(activation, /aborted/u);
  await waiting;
  cancelled.abort();
  release();
  await rejected;
  assert.deepEqual((await runtime.policy.effective(runtime.scope.agentId)).toolIds, []);
  assert.deepEqual(sdk.active.at(-1), []);
  await assert.rejects(controller.command("list"), /aborted/u);
});
