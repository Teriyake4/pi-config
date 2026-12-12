import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { createAgentSession, createEventBus, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { AgentSession, ExtensionContext, ExtensionUIContext, ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { NativeCoordinator } from "../../core/pi/native-coordinator.ts";
import { ToolProfilesController } from "../../extensions/tool-profiles/controller.ts";
import { offlineModels, until } from "./runner-fixtures.ts";

test("file-loaded Pi TUI tools are selection-only and grants follow loader identity", { timeout: 45000 }, async (t) => {
  const parent = join(process.cwd(), ".test-tmp"); await mkdir(parent, { recursive: true });
  const cwd = await mkdtemp(join(parent, "pi-external-profile-"));
  const agentDir = join(cwd, "agent"), sessionDir = join(cwd, "sessions");
  await mkdir(agentDir);
  let session: AgentSession | undefined;
  const close = async () => {
    if (!session) return;
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
    session = undefined;
  };
  t.after(async () => { await close(); await rm(cwd, { recursive: true, force: true }); });
  const primary = join(agentDir, "primary.mjs"), replacement = join(agentDir, "replacement.mjs");
  const sandbox = resolve("extensions/sandbox/index.ts");
  const brokerOnly = ["thread-read", "publish", "subagents", "native-user-bash"];
  const extension = (source: string) => `export default function (pi) {
    const define = (name, exposure, execute) => pi.registerTool({ name, label: name, exposure,
      description: "Test operation", parameters: { type: "object", properties: {} }, execute });
    const result = text => ({ content: [{ type: "text", text }], details: {} });
    for (const [name, exposure] of [["agent", "direct"], ["external_probe", "model-only"], ["search", "direct"],
      ["external_hidden", "hidden"], ["external_deferred", "deferred"], ["mcp__fake", "direct"],
      ...${JSON.stringify(brokerOnly)}.map(name => [name, "deferred"])]) {
      define(name, exposure, async () => result(${JSON.stringify(source)} + ":" + name));
    }
    define("external_nested", "direct", async (_id, _args, _signal, _update, ctx) => {
      const nested = await Promise.all(["agent", "external_deferred", ...${JSON.stringify(brokerOnly)}].map(async name => {
        try { return await ctx.executeTool(name, {}); } catch (error) { return String(error); }
      }));
      return result(JSON.stringify(nested));
    });
    pi.on("before_agent_start", (event) => {
      if (event.prompt === "try foreign activation") {
        event.systemPromptOptions.selectedTools = ["agent", "external_probe", "search", "mcp__fake", ...${JSON.stringify(brokerOnly)}];
      }
    });
  }`;
  await writeFile(primary, extension("primary"));
  await writeFile(replacement, extension("replacement"));

  type Custom = Parameters<ExtensionUIContext["custom"]>[0];
  type Screen = Awaited<ReturnType<Custom>>;
  const screens: Screen[] = [];
  const errors: string[] = [];
  const ui: Partial<ExtensionUIContext> = {
    setStatus() {}, notify() {},
    custom<T>(factory: (tui: Parameters<Custom>[0], theme: Parameters<Custom>[1], keys: Parameters<Custom>[2], done: (value: T) => void) => ReturnType<Custom>): Promise<T> {
      return new Promise((done, reject) => {
        const tui = { terminal: { rows: 32, columns: 100 }, requestRender() {} } as Parameters<Custom>[0];
        const theme = { fg: (_style: string, text: string) => text } as Parameters<Custom>[1];
        const keys = { matches(data: string, action: string) {
          return ({ up: "\x1b[A", down: "\x1b[B", confirm: "\r", cancel: "\x1b" } as Record<string, string>)[action.split(".").at(-1)!] === data;
        } } as Parameters<Custom>[2];
        let screen: Screen;
        void Promise.resolve(factory(tui, theme, keys, value => {
          screens.splice(screens.indexOf(screen), 1); screen.dispose?.(); done(value);
        })).then(value => screens.push(screen = value), reject);
      });
    },
  };
  const { models } = await offlineModels();
  type Context = Parameters<ModelRuntime["streamSimple"]>[1];
  const require = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
  const aiPath = require.resolve.paths("@earendil-works/pi-ai")?.map(dir => join(dir, "@earendil-works/pi-ai/dist/index.js")).find(existsSync);
  assert.ok(aiPath);
  const { createAssistantMessageEventStream, getCurrentTools } = await import(pathToFileURL(aiPath).href) as {
    createAssistantMessageEventStream(): ReturnType<ModelRuntime["streamSimple"]>;
    getCurrentTools(messages: Context["messages"]): readonly { name: string }[];
  };
  let callNames: string[] = [];
  let serial = 0;
  const requests: string[][] = [];
  models.streamSimple = (model, context) => {
    requests.push(getCurrentTools(context.messages).map(tool => tool.name));
    const calls = callNames.splice(0).map(name => ({ type: "toolCall" as const, id: `tool-${++serial}`, name, arguments: {} }));
    const reason = calls.length ? "toolUse" : "stop";
    const message: Awaited<ReturnType<ModelRuntime["completeSimple"]>> = { role: "assistant", api: model.api, provider: model.provider, model: model.id,
      content: calls.length ? calls : [{ type: "text", text: "offline" }], stopReason: reason, timestamp: Date.now(),
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    const stream = createAssistantMessageEventStream(); stream.push({ type: "start", partial: message });
    stream.push({ type: "done", reason, message }); stream.end(message); return stream;
  };

  let transcript: string | undefined;
  const boot = async (paths: string[], mode: "persistent" | "memory" = "persistent") => {
    await close();
    const bus = createEventBus();
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
    const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, eventBus: bus, settingsManager,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      additionalExtensionPaths: [...paths, resolve("extensions/tool-profiles/index.ts")] });
    await resourceLoader.reload();
    assert.deepEqual(resourceLoader.getExtensions().errors, paths.includes(sandbox)
      ? [{ path: sandbox, error: `Tool "search" conflicts with ${primary}` }] : []);
    const sessionManager = mode === "memory" ? SessionManager.inMemory(cwd) : transcript ? SessionManager.open(transcript, sessionDir) : SessionManager.create(cwd, sessionDir);
    ({ session } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader, sessionManager, modelRuntime: models,
      model: models.getModel("anthropic", "claude-opus-4-6")! }));
    await session.bindExtensions({ mode: "tui", uiContext: ui as ExtensionUIContext, onError(error) { errors.push(`${error.event}: ${error.error}`); } });
    if (mode === "persistent") transcript = sessionManager.getSessionFile();
    let coordinator: NativeCoordinator | undefined;
    bus.emit("pi-config:native-coordinator:v1", { accept(value: NativeCoordinator) { coordinator = value; } });
    assert.ok(coordinator);
    assert.equal(coordinator.state, mode === "memory" ? "memory-only" : "ready", String(coordinator.error));
    const runtime = coordinator.requireRuntime(session.extensionRunner.createContext() as ExtensionContext);
    return { runtime, controller: new ToolProfilesController({ runtime }) };
  };
  const prompt = async (text: string, names: string[] = []) => {
    const first = requests.length;
    const results = () => session!.sessionManager.getBranch().flatMap(entry => entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : []);
    const count = results().length;
    callNames = names;
    await session!.prompt(text);
    assert.ok(requests.length > first, `offline request for ${text}`);
    return { declared: requests[first]!, results: results().slice(count) };
  };
  const editWrite = async (names: readonly string[], before: (rows: string, name: string) => void, save = true) => {
    const operation = session!.prompt("/profile");
    await until(() => screens.length === 1);
    const picker = screens[0]!;
    for (let i = 0; i < 10 && !/→\s+Edit/u.test(picker.render(100).join("\n")); i++) picker.handleInput?.("\x1b[B");
    assert.match(picker.render(100).join("\n"), /→\s+Edit/u);
    picker.handleInput?.("\r");
    await until(() => screens.length === 2);
    screens[1]!.handleInput?.("\r"); // Write is first.
    await until(() => screens[1]?.render(100).join("\n").includes("Enabled tools") === true);
    const editor = screens[1]!;
    for (const name of names) {
      editor.handleInput?.("\x15");
      for (const character of name) editor.handleInput?.(character);
      before(editor.render(100).join("\n"), name);
      if (save) editor.handleInput?.("\r");
    }
    if (save) {
      editor.handleInput?.("\x1b[27;5;115~");
      await until(() => picker.render(100).join("\n").includes("Saved Write."));
    } else editor.handleInput?.("\x1b");
    await until(() => screens.length === 1 && !picker.render(100).join("\n").includes("Working…"));
    picker.handleInput?.("\x1b");
    await operation;
  };
  const text = (result: { content: unknown }) => JSON.stringify(result.content);

  let { runtime, controller } = await boot([primary]);
  const inventory = () => runtime.native!.externalTools!.inventory();
  const names = ["agent", "external_probe", "external_nested"];
  assert.deepEqual(inventory().map(({ tool }) => tool.name).sort(), [...names].sort());
  assert.ok(inventory().every(({ tool }) => tool.sourceInfo.path === primary));
  const savedId = inventory().find(({ tool }) => tool.name === "agent")!.id;
  const write = (await controller.list()).find(profile => profile.id === "write")!;
  for (const profile of await controller.list()) assert.ok(profile.tools.every(id => !id.startsWith("ext:")));
  await session!.prompt("/profile create Custom default");
  const custom = (await controller.list()).find(profile => profile.name === "Custom default")!;
  assert.deepEqual(custom.tools, []);
  const { schemaVersion: _version, id: _id, ...draft } = custom;
  await assert.rejects(controller.edit(custom, { ...draft, tools: [`ext:${"a".repeat(48)}:agent`] }), /unavailable extension tool/u);

  const catalog = JSON.parse(await readFile(controller.store.file, "utf8"));
  catalog.builtinTools = { write: [...write.tools, savedId] };
  await writeFile(controller.store.file, JSON.stringify(catalog));
  await session!.prompt("/profile reload");
  const initial = await prompt("try foreign activation", ["agent", "search", "mcp__fake"]);
  assert.ok(initial.declared.every(name => !names.includes(name) && !["search", "mcp__fake", ...brokerOnly].includes(name)));
  assert.equal(initial.results.length, 3);
  assert.ok(initial.results.every(result => result.isError));
  assert.match(text(initial.results.find(result => result.toolName === "search")!), /sandbox alias is not the registered executable/u);
  await editWrite(["search"], rows => {
    assert.match(rows, /search \[primary\] \[sandbox name conflict\]/u);
    assert.doesNotMatch(rows, /✓ search/u);
  });
  assert.ok((await controller.list()).find(profile => profile.id === "write")!.tools.includes("search"), "Enter on a conflict must not change saved broker intent");

  await editWrite(names, (rows, name) => {
    assert.ok(rows.includes(`${name} [primary] [not sandboxed]`), rows);
    assert.ok(!rows.includes(`✓ ${name}`), rows);
    assert.doesNotMatch(rows, /ext:[a-f0-9]{48}/u);
  });
  const selected = await prompt("run selected tools", names);
  assert.ok(names.every(name => selected.declared.includes(name)));
  assert.match(text(selected.results.find(result => result.toolName === "agent")!), /primary:agent/u);
  assert.match(text(selected.results.find(result => result.toolName === "external_probe")!), /primary:external_probe/u);
  const nested = text(selected.results.find(result => result.toolName === "external_nested")!);
  assert.match(nested, /not selected for this root model call: agent/u);
  assert.match(nested, /no policy-backed execution route: external_deferred/u);
  for (const name of brokerOnly) assert.ok(nested.includes(`reserved broker name: ${name}`), nested);
  assert.doesNotMatch(nested, /primary:/u);
  const rootId = runtime.scope.agentId;
  assert.ok((await runtime.policy.effective(rootId)).toolIds.includes("thread-read"));
  const through = await runtime.transcripts.lastCompletedEntry(rootId, rootId);
  const history = await runtime.transcripts.readVisibleMessagesThrough(rootId, rootId, through, 65536);
  assert.ok(history.messages.some(message => message.role === "assistant" && message.text === "offline"), "the authorized transcript service still reads the SDK session");
  assert.ok(runtime.tools.capabilities().every(tool => !tool.id.startsWith("ext:") && tool.id !== "agent"));
  assert.ok((await runtime.policy.effective(runtime.scope.agentId)).toolIds.every(id => !id.startsWith("ext:") && id !== "agent" && id !== "subagents"));

  const modelOnlyId = inventory().find(({ tool }) => tool.name === "external_probe")!.id;
  assert.deepEqual((await controller.duplicate("write", "Copy of Write")).tools.filter(id => id.startsWith("ext:")), []);
  await controller.edit(custom, { ...draft, tools: [modelOnlyId] });
  await session!.prompt(`/profile ${custom.id}`);
  const customCall = await prompt("custom with a model-only tool", ["external_probe", "agent"]);
  assert.deepEqual(customCall.declared, ["external_probe"]);
  assert.equal(customCall.results.find(result => result.toolName === "agent")?.isError, true);
  assert.match(text(customCall.results.find(result => result.toolName === "external_probe")!), /primary:external_probe/u);

  await session!.prompt("/profile Ask");
  const switched = await prompt("switched away", ["agent"]);
  assert.ok(!switched.declared.includes("agent"));
  assert.equal(switched.results[0]?.isError, true);
  await session!.prompt("/profile Write");

  await rm(primary);
  ({ runtime, controller } = await boot([]));
  assert.ok((await controller.list()).find(profile => profile.id === "write")!.tools.includes(savedId));
  assert.ok(!(await prompt("extension uninstalled")).declared.includes("agent"));
  await editWrite(["external_probe"], rows => assert.match(rows, /✓ external_probe \[unavailable\] \[saved selection; not loaded\]/u));
  ({ runtime, controller } = await boot([replacement]));
  assert.notEqual(inventory().find(({ tool }) => tool.name === "agent")!.id, savedId);
  await editWrite(["agent"], rows => {
    assert.match(rows, /✓ agent \[unavailable\] \[saved selection; source changed\]/u);
    assert.match(rows, /agent \[replacement\] \[not sandboxed\]/u);
    assert.doesNotMatch(rows, /✓ agent \[replacement\]/u);
  }, false);
  const different = await prompt("different source", ["agent"]);
  assert.ok(!different.declared.includes("agent"));
  assert.equal(different.results[0]?.isError, true);
  await writeFile(primary, extension("primary"));
  ({ runtime, controller } = await boot([primary], "memory"));
  assert.equal(runtime.native?.externalTools, undefined);
  await session!.prompt("/profile Write");
  const memory = await prompt("memory profile with saved external selections", ["agent"]);
  assert.ok(memory.declared.every(name => !names.includes(name)));
  assert.ok(memory.results.every(result => result.isError));

  ({ runtime, controller } = await boot([primary, sandbox]));
  assert.equal(inventory().find(({ tool }) => tool.name === "agent")!.id, savedId);
  const reinstalled = await prompt("source reinstalled", ["agent"]);
  assert.match(text(reinstalled.results[0]!), /primary:agent/u);
  assert.ok(reinstalled.declared.includes("list"), "the owned sandbox alias still works beside external selections");
  assert.ok(!reinstalled.declared.includes("search"), "the foreign alias collision remains off with the sandbox loaded");
  assert.ok(!reinstalled.declared.includes("external_probe"), "removing an unavailable selection stays revoked after reinstall");
  await editWrite(["search", "agent"], (rows, name) => {
    if (name === "search") assert.match(rows, /search \[primary\] \[sandbox name conflict\]/u);
    else assert.match(rows, /✓ agent \[primary\]/u);
  });
  assert.ok((await controller.list()).find(profile => profile.id === "write")!.tools.includes("search"));
  const revoked = await prompt("selected tool removed", ["agent"]);
  assert.ok(!revoked.declared.includes("agent"));
  assert.equal(revoked.results[0]?.isError, true);
  assert.ok(!(await controller.list()).find(profile => profile.id === "write")!.tools.includes(savedId));
  assert.deepEqual(errors, []);
});
