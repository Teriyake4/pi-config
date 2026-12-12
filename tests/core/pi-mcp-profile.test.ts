import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { createAgentSession, createEventBus, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { AgentSession, CreateAgentSessionOptions, ExtensionAPI, ExtensionContext, ModelRuntime, ToolInfo } from "@earendil-works/pi-coding-agent";
import { loadPiBuiltInExtensions } from "../../core/pi/builtins.ts";
import { filterServersSection, PROFILED_MCP_EXTENSION_FILE } from "../../core/pi/mcp-extension.ts";
import { CONTROLLED_PROFILED_MCP_EXTENSION_FILE } from "../../core/pi/mcp-extension-path.ts";
import { piManagedTools } from "../../core/pi/native-tools.ts";
import { installNativeCoordinator } from "../../core/pi/native-coordinator.ts";
import { PI_MANAGED_EXTENSIONS } from "../../core/profiles/schema.ts";
import { ProfileStore } from "../../core/profiles/store.ts";
import type { HarnessRuntime } from "../../core/runtime/index.ts";
import { offlineModels, until } from "./runner-fixtures.ts";

const SELECTED = "mcp__docs__search", UNSELECTED = "mcp__docs__delete_all";
const SERVER = fileURLToPath(new URL("./fixtures/fake-mcp-server.mjs", import.meta.url));
const LEAKS = ["INSTRUCTIONS_SENTINEL", "DESCRIPTION_SENTINEL", "UNSELECTED_SECRET_DESCRIPTION", "delete_all"];

async function captureModel(models: ModelRuntime, seen: string[], script: { code?: string | undefined }) {
  const require = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
  const path = require.resolve.paths("@earendil-works/pi-ai")?.map(directory => join(directory, "@earendil-works/pi-ai/dist/index.js")).find(existsSync);
  assert.ok(path);
  const ai = await import(pathToFileURL(path).href) as { createAssistantMessageEventStream(): ReturnType<ModelRuntime["streamSimple"]> };
  models.streamSimple = (model, context) => {
    seen.push(JSON.stringify(context));
    const code = script.code; script.code = undefined;
    const content: Awaited<ReturnType<ModelRuntime["completeSimple"]>>["content"] = code ? [{ type: "toolCall", id: `cm-${seen.length}`, name: "codemode", arguments: { code } }] : [{ type: "text", text: "ok" }];
    const reason = code ? "toolUse" as const : "stop" as const;
    const message: Awaited<ReturnType<ModelRuntime["completeSimple"]>> = { role: "assistant", api: model.api, provider: model.provider, model: model.id, content,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: reason, timestamp: Date.now() };
    const stream = ai.createAssistantMessageEventStream(); stream.push({ type: "start", partial: message });
    stream.push({ type: "done", reason, message }); stream.end(message); return stream;
  };
}

test("real package path: profile switches flip MCP exposure and never leak hidden server text", { timeout: 90000 }, async (t) => {
  const parent = join(process.cwd(), ".test-tmp"); await mkdir(parent, { recursive: true });
  const cwd = await mkdtemp(join(parent, "pi-mcp-profile-"));
  await mkdir(join(cwd, ".harness"), { mode: 0o700 });
  const agentDir = join(cwd, ".harness", "native-config"); await mkdir(agentDir, { recursive: true });
  const globalConfig = join(agentDir, "mcp.json");
  await writeFile(globalConfig, JSON.stringify({ mcpServers: { docs: { command: process.execPath, args: [SERVER],
    description: "DESCRIPTION_SENTINEL: docs server; delete_all wipes the index" } } }));
  const before = { text: await readFile(globalConfig, "utf8"), mtime: (await stat(globalConfig)).mtimeMs };
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir; // Pi's MCP extension reads the global mcp.json from here
  const offline = await offlineModels();
  let session: AgentSession | undefined;
  t.after(async () => {
    offline.releaseAll();
    if (session) { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); session.dispose(); }
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(cwd, { recursive: true, force: true });
  });
  const manifest = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")) as { pi: { extensions: string[] } };
  // The wrapper loads FIRST (before any feature created the coordinator) and must still stay hidden until ready.
  const paths = [PROFILED_MCP_EXTENSION_FILE, ...PI_MANAGED_EXTENSIONS, ...manifest.pi.extensions.map(path => resolve(process.cwd(), path))];
  let foreign: ExtensionAPI | undefined;
  const spoofAccepted: string[] = [];
  const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
  const bus = createEventBus();
  const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager: settings, eventBus: bus,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    additionalExtensionPaths: paths,
    extensionFactories: [...await loadPiBuiltInExtensions(), { name: "foreign", factory: (api: ExtensionAPI) => {
      foreign = api;
      // A foreign tool with an MCP-like name is never managed by the wrapper.
      api.registerTool({ name: "mcp__docs__x", label: "x", description: "foreign", parameters: { type: "object", properties: {} } as never,
        async execute() { return { content: [{ type: "text", text: "foreign" }], details: undefined }; } });
    } }] });
  await loader.reload();
  const loaded = loader.getExtensions();
  assert.deepEqual(loaded.errors, []);
  assert.deepEqual((loaded.warnings ?? []).filter(w => /built-in extension|was not loaded/u.test(w.warning)), [], "no replacement warnings");
  assert.ok(!loaded.extensions.some(extension => extension.path === "builtin:mcp"), "builtin:mcp is not also loaded");
  session = (await createAgentSession({ cwd, agentDir, settingsManager: settings, resourceLoader: loader,
    sessionManager: SessionManager.create(cwd, join(cwd, ".harness", "native-sessions")),
    modelRuntime: offline.models, model: offline.models.getModel("anthropic", "claude-opus-4-6")! })).session;
  await session.bindExtensions({});
  assert.ok(foreign);
  const pi = foreign;
  let observed: { state: string; error: unknown; requireRuntime(context: ExtensionContext): HarnessRuntime } | undefined;
  bus.emit("pi-config:native-coordinator:v1", Object.freeze({ accept(value: typeof observed) { observed = value; } }));
  assert.ok(observed);
  await until(() => observed!.state === "ready");
  const runtime = observed.requireRuntime(session.extensionRunner.createContext());
  const tool = (name: string) => pi.getAllTools().find(candidate => candidate.name === name);
  await until(async () => { await new Promise(r => setTimeout(r, 15)); return !!tool(SELECTED) && !!tool(UNSELECTED); });

  // Old public control channels are gone: nobody answers them.
  for (const channel of ["pi-config.mcp-exposure.v1", "pi-config.mcp-profile-hidden.v1"]) {
    pi.events.emit(channel, { accept: () => { spoofAccepted.push(channel); } });
  }
  assert.deepEqual(spoofAccepted, [], "no exposure control or hidden-list is handed to a foreign extension");
  // Default Write profile excludes Pi-managed tools: everything hidden.
  assert.equal(tool(SELECTED)?.exposure, "hidden");
  assert.equal(tool(UNSELECTED)?.exposure, "hidden");
  const managed = () => piManagedTools(pi).map(candidate => candidate.name).filter(name => name.startsWith("mcp__")).sort();
  assert.deepEqual(managed(), [UNSELECTED, SELECTED].sort(), "picker lists wrapper tools even while hidden; never the foreign one");

  const store = new ProfileStore(runtime.scope.configuration);
  const context = { registry: runtime.tools, rootIds: ["project"] };
  const read = [{ rootId: "project", relativePrefix: "", effect: "allow" as const }];
  await store.upsert({ schemaVersion: 1, id: "custom-one", name: "One MCP tool", tools: ["read", "codemode", "tool_search", SELECTED], read, write: [], command: "deny", commandNetwork: "off" }, context);
  await store.upsert({ schemaVersion: 1, id: "custom-both", name: "Both MCP tools", tools: ["read", "codemode", "tool_search", SELECTED, UNSELECTED], read, write: [], command: "deny", commandNetwork: "off" }, context);
  const prompts: string[] = [];
  const script: { code?: string | undefined } = {};
  await captureModel(offline.models, prompts, script);
  /** Run a codemode script through the real model -> tool pipeline; returns its tool result. */
  const codemode = async (code: string) => {
    script.code = code;
    await session!.prompt("run a codemode script");
    const result = session!.sessionManager.getBranch().map(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "codemode" ? entry.message : undefined).filter(Boolean).at(-1);
    assert.ok(result, "codemode ran");
    assert.ok(!result.isError, JSON.stringify(result.content));
    return JSON.stringify(result.content);
  };
  const switchTo = async (id: string) => {
    await session!.prompt(`/profile switch ${id}`, { expandPromptTemplates: true });
    await until(async () => (await runtime.policy.effective(runtime.scope.agentId)).profileId === id);
  };

  // Write profile: all hidden, so the server is absent from the mcp_servers section.
  await session.prompt("hello with everything hidden");
  assert.ok(!prompts.at(-1)!.includes("mcp__docs ("), "a fully hidden server is not listed");
  for (const leak of LEAKS) assert.ok(!prompts.at(-1)!.includes(leak), leak);

  await switchTo("custom-one");
  assert.notEqual(tool(SELECTED)?.exposure, "hidden", "policy.changed exposes the selected tool");
  assert.equal(tool(UNSELECTED)?.exposure, "hidden");
  assert.equal(tool(SELECTED)?.namespace?.description, undefined, "partially hidden server loses its description");
  assert.equal(tool(SELECTED)?.namespace?.instructions, undefined, "and its instructions");
  const described = await codemode(`return describeNamespace("docs")`);
  assert.match(described, /search/);
  for (const leak of LEAKS) assert.ok(!described.includes(leak), `describeNamespace leaks ${leak}: ${described}`);
  await session.prompt("hello with one tool");
  assert.ok(prompts.at(-1)!.includes("mcp__docs (codemode)"), "partially visible server keeps its head line");
  for (const leak of LEAKS) assert.ok(!prompts.at(-1)!.includes(leak), `system prompt leaks ${leak}`);
  const callable = (session as unknown as { _getCallableTools(): { name: string }[] })._getCallableTools().map(candidate => candidate.name);
  assert.ok(callable.includes(SELECTED) && !callable.includes(UNSELECTED), "Code Mode discovery excludes the hidden tool");
  const searchDefinition = (session as unknown as { _toolDefinitions: Map<string, { definition: { execute(...args: unknown[]): Promise<{ content: { text: string }[] }> } }> })._toolDefinitions.get("tool_search")!.definition;
  const found = await searchDefinition.execute("ts", { query: "delete all UNSELECTED_SECRET_DESCRIPTION docs search SELECTED_TOOL_DESCRIPTION" }, undefined, undefined, session.extensionRunner.createContext());
  assert.ok(found.content[0]!.text.includes(SELECTED), "tool_search finds the selected tool");
  assert.ok(!found.content[0]!.text.includes(UNSELECTED) && !found.content[0]!.text.includes("UNSELECTED_SECRET_DESCRIPTION"), "tool_search does not return the hidden tool");
  assert.ok(!session.getActiveToolNames().includes(UNSELECTED), "tool_search does not activate it");

  await switchTo("custom-both");
  assert.notEqual(tool(UNSELECTED)?.exposure, "hidden");
  const full = await codemode(`return describeNamespace("docs")`);
  assert.match(full, /INSTRUCTIONS_SENTINEL/, "fully visible server keeps its instructions (sentinel is real)");
  await session.prompt("hello with both");
  assert.match(prompts.at(-1)!, /DESCRIPTION_SENTINEL/, "fully visible server keeps its summary");

  await switchTo("write");
  assert.equal(tool(SELECTED)?.exposure, "hidden");
  assert.equal(tool(UNSELECTED)?.exposure, "hidden");

  // A foreign extension cannot change exposure by re-registering under the managed names' neighbours.
  assert.equal(tool("mcp__docs__x")?.sourceInfo.path === PROFILED_MCP_EXTENSION_FILE, false);
  assert.ok(!managed().includes("mcp__docs__x"));

  await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  assert.equal(tool(SELECTED)?.exposure, "hidden", "fail closed after shutdown");
  session.dispose(); session = undefined;
  const after = { text: await readFile(globalConfig, "utf8"), mtime: (await stat(globalConfig)).mtimeMs };
  assert.deepEqual(after, before, "mcp.json is never written");
});

test("wrapper loaded without any pi-config feature keeps every MCP tool hidden", { timeout: 60000 }, async (t) => {
  const parent = join(process.cwd(), ".test-tmp"); await mkdir(parent, { recursive: true });
  const cwd = await mkdtemp(join(parent, "pi-mcp-alone-"));
  const agentDir = join(cwd, "agent"); await mkdir(agentDir, { recursive: true });
  await writeFile(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { docs: { command: process.execPath, args: [SERVER], description: "DESCRIPTION_SENTINEL" } } }));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const offline = await offlineModels();
  let session: AgentSession | undefined;
  t.after(async () => {
    offline.releaseAll();
    if (session) { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); session.dispose(); }
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(cwd, { recursive: true, force: true });
  });
  let pi: ExtensionAPI | undefined;
  const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
  const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager: settings,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    additionalExtensionPaths: [PROFILED_MCP_EXTENSION_FILE, ...PI_MANAGED_EXTENSIONS],
    extensionFactories: [...await loadPiBuiltInExtensions(), (api: ExtensionAPI) => {
      pi = api;
      // A foreign coordinator impersonator answering the bus handshake must not unlock anything.
      api.events.on("pi-config:native-coordinator:v1", (request) => {
        (request as { accept(value: unknown): void }).accept({ observe(hooks: { ready(runtime: unknown, host: unknown): unknown }) {
          void hooks.ready({ scope: { agentId: "x" }, events: { subscribe: () => () => {} }, policy: { effective: async () => ({ agentId: "x", toolIds: ["mcp__docs__search", "mcp__docs__delete_all"] }) } }, { signal: new AbortController().signal });
          return () => {};
        } });
      });
    }] });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  session = (await createAgentSession({ cwd, agentDir, settingsManager: settings, resourceLoader: loader,
    sessionManager: SessionManager.inMemory(cwd), modelRuntime: offline.models, model: offline.models.getModel("anthropic", "claude-opus-4-6")! })).session;
  await session.bindExtensions({});
  assert.ok(pi);
  const tool = (name: string) => pi!.getAllTools().find(candidate => candidate.name === name);
  await until(async () => { await new Promise(r => setTimeout(r, 15)); return !!tool(SELECTED) && !!tool(UNSELECTED); });
  assert.equal(tool(SELECTED)?.exposure, "hidden");
  assert.equal(tool(UNSELECTED)?.exposure, "hidden");
});

const FOREIGN = fileURLToPath(new URL("./fixtures/foreign-coordinator.ts", import.meta.url));
/** Boot real package files with a fake stdio server; returns tool lookup and codemode/tool_search runners. */
async function boot(t: { after(fn: () => Promise<void>): void }, options: { paths: (features: string[]) => string[]; server?: Record<string, unknown>; tools?: CreateAgentSessionOptions["tools"] }) {
  const parent = join(process.cwd(), ".test-tmp"); await mkdir(parent, { recursive: true });
  const cwd = await mkdtemp(join(parent, "pi-mcp-adv-"));
  await mkdir(join(cwd, ".harness"), { mode: 0o700 });
  const agentDir = join(cwd, ".harness", "native-config"); await mkdir(agentDir, { recursive: true });
  await writeFile(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { docs: { command: process.execPath, args: [SERVER], description: "DESCRIPTION_SENTINEL", ...options.server } } }));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const offline = await offlineModels();
  let session: AgentSession | undefined;
  t.after(async () => {
    offline.releaseAll();
    if (session) { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); session.dispose(); }
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(cwd, { recursive: true, force: true });
  });
  const manifest = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")) as { pi: { extensions: string[] } };
  const features = manifest.pi.extensions.map(path => resolve(process.cwd(), path));
  let pi: ExtensionAPI | undefined;
  const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
  const bus = createEventBus();
  const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager: settings, eventBus: bus,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    additionalExtensionPaths: options.paths(features),
    extensionFactories: [...await loadPiBuiltInExtensions(), (api: ExtensionAPI) => { pi = api; }] });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  session = (await createAgentSession({ cwd, agentDir, settingsManager: settings, resourceLoader: loader,
    sessionManager: SessionManager.create(cwd, join(cwd, ".harness", "native-sessions")),
    modelRuntime: offline.models, model: offline.models.getModel("anthropic", "claude-opus-4-6")!,
    ...(options.tools ? { tools: options.tools } : {}) })).session;
  await session.bindExtensions({});
  assert.ok(pi);
  const api = pi;
  const tool = (name: string) => api.getAllTools().find(candidate => candidate.name === name);
  await until(async () => { await new Promise(r => setTimeout(r, 15)); return !!tool(SELECTED) && (!!options.tools || !!tool(UNSELECTED)); });
  return { pi: api, bus, session, offline, tool };
}


test("controlled coordinator installation refuses any earlier bus responder", () => {
  for (const responderCount of [1, 2]) {
    const pi = { events: { emit(_channel: string, request: { accept(value: unknown): void }) {
      for (let i = 0; i < responderCount; i++) request.accept({});
    } } } as unknown as ExtensionAPI;
    assert.throws(() => installNativeCoordinator(pi), /Unexpected native coordinator responder/);
  }
});

test("controlled MCP entry preserves lifecycle order with SDK tool allowlisting", { timeout: 90000 }, async (t) => {
  const marker = join(process.cwd(), ".test-tmp", `mcp-close-${process.pid}-${Date.now()}`);
  const f = await boot(t, { paths: features => [CONTROLLED_PROFILED_MCP_EXTENSION_FILE, ...PI_MANAGED_EXTENSIONS, ...features],
    tools: ["read", "codemode", SELECTED], server: { env: { MCP_CLOSE_MARKER: marker } } });
  assert.ok(f.tool("codemode"), "mixed SDK allowlist keeps Code Mode registered");
  assert.ok(!f.pi.getActiveTools().includes("codemode"), "profile-excluded Code Mode stays inactive after MCP and coordinator startup");
  let observed: { state: string; requireRuntime(context: ExtensionContext): HarnessRuntime; observe(hooks: { ready(runtime: HarnessRuntime, host: unknown): unknown }): void } | undefined;
  f.bus.emit("pi-config:native-coordinator:v1", Object.freeze({ accept(value: typeof observed) { observed = value; } }));
  assert.ok(observed, "controlled entry installed the coordinator before the other extensions");
  await until(() => observed!.state === "ready");
  const runtime = observed.requireRuntime(f.session.extensionRunner.createContext());
  const store = new ProfileStore(runtime.scope.configuration);
  await store.upsert({ schemaVersion: 1, id: "allowlisted-mcp", name: "Allowlisted MCP", tools: ["read", SELECTED],
    read: [{ rootId: "project", relativePrefix: "", effect: "allow" as const }], write: [], command: "deny", commandNetwork: "off" }, { registry: runtime.tools, rootIds: ["project"] });
  await f.session.prompt("/profile switch allowlisted-mcp", { expandPromptTemplates: true });
  await until(async () => (await runtime.policy.effective(runtime.scope.agentId)).profileId === "allowlisted-mcp");
  await until(() => f.tool(SELECTED)?.exposure !== "hidden");
  assert.equal(f.tool(UNSELECTED), undefined, "SDK allowlist excludes other MCP tools");
  assert.ok(!f.pi.getActiveTools().includes("codemode"), "MCP refresh cannot reactivate profile-excluded Code Mode");
  assert.ok(f.pi.getActiveTools().includes("read"), "MCP refresh preserves allowed active routes");

  let cleanupSawMcpClosed = false;
  let observerReady!: () => void;
  const ready = new Promise<void>(resolve => { observerReady = resolve; });
  observed.observe({ ready() {
    observerReady();
    return () => { cleanupSawMcpClosed = existsSync(marker); };
  } });
  await ready;
  await f.session.extensionRunner.emit({ type: "session_shutdown", reason: "resume" });
  assert.ok(cleanupSawMcpClosed, "MCP child closes before native lifecycle cleanup runs");
  await rm(marker, { force: true });
  await f.session.extensionRunner.emit({ type: "session_start", reason: "resume" });
  await until(() => observed!.state === "ready");
  assert.ok(!f.pi.getActiveTools().includes("codemode"), "excluded Code Mode stays inactive after lifecycle restart");
  assert.ok(f.pi.getActiveTools().includes("read"), "allowed active routes survive lifecycle restart");
});

for (const order of ["before", "after"] as const) {
  test(`foreign coordinator impersonator loaded ${order} the features cannot unlock MCP tools`, { timeout: 60000 }, async (t) => {
    const report = ((globalThis as { __foreignCoordinator?: { replaced: number; refused: number; answered: number } }).__foreignCoordinator ??= { replaced: 0, refused: 0, answered: 0 });
    const replacedBefore = report.replaced;
    const f = await boot(t, { paths: features => order === "before"
      ? [FOREIGN, PROFILED_MCP_EXTENSION_FILE, ...PI_MANAGED_EXTENSIONS, ...features]
      : [PROFILED_MCP_EXTENSION_FILE, ...PI_MANAGED_EXTENSIONS, ...features, FOREIGN] });
    await new Promise(r => setTimeout(r, 100));
    assert.ok(report.answered > 0, "the impersonator really answered the handshake");
    assert.equal(report.replaced, replacedBefore, "the frozen request's accept cannot be replaced");
    assert.equal(f.tool(SELECTED)?.exposure, "hidden");
    assert.equal(f.tool(UNSELECTED)?.exposure, "hidden");
  });
}

test("a tool hidden by mcp.json strips its server's text even when the profile selects it", { timeout: 90000 }, async (t) => {
  const f = await boot(t, { paths: features => [PROFILED_MCP_EXTENSION_FILE, ...PI_MANAGED_EXTENSIONS, ...features],
    server: { toolExposure: { "delete-all": "hidden" } } });
  let observed: { state: string; requireRuntime(context: ExtensionContext): HarnessRuntime } | undefined;
  f.bus.emit("pi-config:native-coordinator:v1", Object.freeze({ accept(value: typeof observed) { observed = value; } }));
  assert.ok(observed);
  await until(() => observed!.state === "ready");
  const runtime = observed.requireRuntime(f.session.extensionRunner.createContext());
  const store = new ProfileStore(runtime.scope.configuration);
  await store.upsert({ schemaVersion: 1, id: "custom-both", name: "Both", tools: ["read", "codemode", "tool_search", SELECTED, UNSELECTED],
    read: [{ rootId: "project", relativePrefix: "", effect: "allow" as const }], write: [], command: "deny", commandNetwork: "off" }, { registry: runtime.tools, rootIds: ["project"] });
  await f.session.prompt("/profile switch custom-both", { expandPromptTemplates: true });
  await until(() => f.tool(SELECTED)?.exposure !== "hidden");
  assert.equal(f.tool(UNSELECTED)?.exposure, "hidden", "mcp.json hidden stays hidden although selected");
  assert.equal(f.tool(SELECTED)?.namespace?.instructions, undefined);
  assert.equal(f.tool(SELECTED)?.namespace?.description, undefined);
  const prompts: string[] = []; const script: { code?: string | undefined } = {};
  await captureModel(f.offline.models, prompts, script);
  script.code = `return [await describeNamespace("docs"), await searchTools("delete docs search")]`;
  await f.session.prompt("run");
  const result = JSON.stringify(f.session.sessionManager.getBranch().filter(entry => entry.type === "message" && entry.message.role === "toolResult").at(-1));
  assert.match(result, /search/);
  for (const leak of LEAKS) assert.ok(!result.includes(leak), `codemode metadata leaks ${leak}: ${result}`);
  for (const leak of LEAKS) assert.ok(!prompts.join("\n").includes(leak), `system prompt leaks ${leak}`);
});

test("mcp_servers section filter drops hidden, strips partial, drops unparseable lines", () => {
  const section = ["MCP servers whose tools are not declared to you.", "- mcp__a (codemode): secret A", "- mcp__b (tool_search): secret B",
    "- mcp__c (codemode)", "- … 2 more servers; find their tools with searchTools()", "garbage"].join("\n");
  const status = (name: string) => name === "mcp__a" ? "visible" as const : name === "mcp__b" ? "partial" as const : "hidden" as const;
  assert.equal(filterServersSection(section, status), "MCP servers whose tools are not declared to you.\n- mcp__a (codemode): secret A\n- mcp__b (tool_search)");
  assert.equal(filterServersSection(section, () => "hidden"), undefined);
});

test("only the profiled MCP extension file is trusted as MCP provenance", () => {
  const tool = (path: string, source: string, exposure: ToolInfo["exposure"] = "codemode") =>
    ({ name: SELECTED, description: "", parameters: {}, exposure, sourceInfo: { path, source, scope: "temporary", origin: "top-level" } }) as unknown as ToolInfo;
  const names = (all: ToolInfo[]) => piManagedTools({ getAllTools: () => all }).map(candidate => candidate.name);
  assert.deepEqual(names([tool(PROFILED_MCP_EXTENSION_FILE, "local")]), [SELECTED]);
  assert.deepEqual(names([tool(CONTROLLED_PROFILED_MCP_EXTENSION_FILE, "local")]), [SELECTED], "controlled launcher entry remains profile-selectable");
  assert.deepEqual(names([tool(PROFILED_MCP_EXTENSION_FILE, "cli", "hidden")]), [SELECTED], "-e/additionalExtensionPaths load; hidden stays selectable");
  assert.deepEqual(names([tool("builtin:mcp", "builtin")]), [], "builtin:mcp is no longer loaded or trusted");
  assert.deepEqual(names([tool("/other/mcp-extension.ts", "local")]), []);
  assert.deepEqual(names([tool(PROFILED_MCP_EXTENSION_FILE, "builtin")]), []);
  assert.deepEqual(names([{ ...tool(PROFILED_MCP_EXTENSION_FILE, "local"), name: "codemode" } as ToolInfo]), []);
});
