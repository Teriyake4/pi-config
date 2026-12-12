import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { TestContext } from "node:test";
import { createAgentSession, createEventBus, DefaultResourceLoader, parseArgs, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { AgentSession, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { loadPiBuiltInExtensions } from "../../core/pi/builtins.ts";
import { PROFILED_MCP_EXTENSION_FILE as MCP } from "../../core/pi/mcp-extension-path.ts";
import { findNativeCoordinator } from "../../core/pi/native-coordinator.ts";
import type { NativeCoordinator } from "../../core/pi/native-coordinator.ts";
import { piManagedTools } from "../../core/pi/native-tools.ts";

import { offlineModels, until } from "./runner-fixtures.ts";

const PROJECT = fileURLToPath(new URL("../..", import.meta.url));
const SERVER = fileURLToPath(new URL("./fixtures/fake-mcp-server.mjs", import.meta.url));
const PROFILE = fileURLToPath(new URL("../../extensions/tool-profiles/index.ts", import.meta.url));
const SEARCH = "mcp__docs__search", REMOVE = "mcp__docs__delete_all";

type Custom = Parameters<ExtensionUIContext["custom"]>[0];
type Screen = Awaited<ReturnType<Custom>>;
const requirePi = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
const { KeybindingsManager } = requirePi("./core/keybindings.js") as {
  KeybindingsManager: new () => Parameters<Custom>[2];
};

function pickerUI() {
  const screens: Screen[] = [];
  const tui = { terminal: { columns: 120, rows: 30 }, requestRender() {} } as Parameters<Custom>[0];
  const theme = { fg: (_style: string, text: string) => text } as Parameters<Custom>[1];
  const keys = new KeybindingsManager();
  const custom = ((factory: Custom) => new Promise<unknown>((resolve, reject) => {
    void Promise.resolve(factory(tui, theme, keys, value => {
      const screen = screens.pop();
      screen?.dispose?.();
      resolve(value);
    })).then(screen => screens.push(screen), reject);
  })) as ExtensionUIContext["custom"];
  return { custom, top: () => screens.at(-1) };
}

const render = (screen: Screen) => screen.render(120).join("\n");
function focus(screen: Screen, label: RegExp) {
  for (let step = 0; step < 10; step++) {
    if (label.test(render(screen))) return;
    screen.handleInput!("\x1b[B");
  }
  assert.match(render(screen), label);
}

async function openToolEditor({ session, picker }: Awaited<ReturnType<typeof start>>) {
  const command = session.prompt("/profile", { expandPromptTemplates: true });
  await until(() => !!picker.top());
  const main = picker.top()!;
  focus(main, /^→.*\bEdit\b/mu);
  main.handleInput!("\r");
  await until(() => picker.top() !== main && !!picker.top());
  const chooser = picker.top()!;
  assert.match(render(chooser), /Edit which profile\?/u);
  focus(chooser, /^→.*\bAsk\b/mu);
  chooser.handleInput!("\r");
  await until(() => picker.top() !== main && !!picker.top());
  const tools = picker.top()!;
  assert.match(render(tools), /Enabled tools/u);
  for (const key of SEARCH) tools.handleInput!(key);
  return { command, main, tools };
}

async function start(t: TestContext, argv: string[], options: { exposure?: "hidden"; persistentWrapper?: boolean } = {}) {
  const parsed = parseArgs(argv);
  assert.deepEqual(parsed.diagnostics, []);
  const parent = join(PROJECT, ".test-tmp");
  await mkdir(parent, { recursive: true });
  const cwd = await realpath(await mkdtemp(join(parent, "installed-mcp-")));
  const agentDir = join(cwd, ".harness", "pi-config");
  const started = join(agentDir, "mcp-started"), closed = join(agentDir, "mcp-closed");
  const projectStart = join(agentDir, "project-mcp-started");
  const offline = await offlineModels();
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  let session: AgentSession | undefined;
  t.after(async () => {
    offline.releaseAll();
    try {
      if (session) {
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
        session.dispose();
      }
    } finally {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      await rm(cwd, { recursive: true, force: true });
    }
  });
  await mkdir(agentDir, { recursive: true });
  await mkdir(join(cwd, ".pi"));
  const config = (startMarker: string) => ({ command: process.execPath, args: [SERVER], exposure: options.exposure ?? "direct",
    description: "DESCRIPTION_SENTINEL", env: { MCP_START_MARKER: startMarker, MCP_CLOSE_MARKER: closed } });
  const files = [
    [join(agentDir, "settings.json"), { packages: [PROJECT], cacheWarming: "off", ...(options.persistentWrapper ? { extensions: [MCP] } : {}) }],
    [join(cwd, ".pi", "settings.json"), {}],
    [join(agentDir, "mcp.json"), { mcpServers: { docs: config(started) } }],
    [join(cwd, ".pi", "mcp.json"), { mcpServers: { untrusted: config(projectStart) } }],
  ] as const;
  const snapshot = () => Promise.all(files.map(async ([file]) => [await readFile(file, "utf8"), (await stat(file)).mtimeMs]));
  for (const [file, value] of files) await writeFile(file, JSON.stringify(value), { mode: 0o444 });
  const before = await snapshot();
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const settings = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
  const bus = createEventBus();
  const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager: settings, eventBus: bus,
    additionalExtensionPaths: parsed.extensions ?? [],
    ...(parsed.noMcp ? { disabledBuiltinExtensions: ["mcp"] } : {}),
    noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    extensionFactories: await loadPiBuiltInExtensions() });
  await loader.reload({ resolveProjectTrust: async ({ extensionsResult }) => {
    assert.ok(!extensionsResult.extensions.some(extension => extension.path === "builtin:mcp"), "builtins wait until trust is resolved");
    return false;
  } });
  const loaded = loader.getExtensions();
  assert.deepEqual(loaded.errors, []);
  const paths = loaded.extensions.map(extension => extension.path);
  assert.ok(paths.includes(PROFILE), "profile discovered through the installed package, not passed with -e");
  const created = await createAgentSession({ cwd, agentDir, settingsManager: settings, resourceLoader: loader,
    sessionManager: parsed.noSession ? SessionManager.inMemory(cwd) : SessionManager.create(cwd, join(agentDir, "sessions")),
    modelRuntime: offline.models, model: offline.models.getModel("anthropic", "claude-opus-4-6")! });
  session = created.session;
  const errors: string[] = [];
  const picker = pickerUI();
  const ui: Partial<ExtensionUIContext> = { custom: picker.custom, notify() {}, setStatus() {}, setWidget() {}, addAutocompleteProvider() {}, onTerminalInput() { return () => {}; } };

  await session.bindExtensions({ mode: "tui", uiContext: ui as ExtensionUIContext, onError(error) { errors.push(`${error.event}: ${error.error}`); } });
  assert.deepEqual(errors, []);
  const coordinator = findNativeCoordinator({ events: bus }) as NativeCoordinator | undefined;
  assert.ok(coordinator);
  assert.equal(coordinator.state, parsed.noSession ? "memory-only" : "ready", String(coordinator.error));
  const runtime = coordinator.requireRuntime(session.extensionRunner.createContext());
  const commandPaths = loaded.extensions.filter(extension => extension.commands.has("mcp")).map(extension => extension.path);
  return { session, runtime, paths, commandPaths, started, closed, projectStart, picker,
    assertUnchanged: async () => assert.deepEqual(await snapshot(), before, "MCP and Pi settings stay unchanged"),
    async stop() {
      await session!.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session!.dispose(); session = undefined;
      assert.deepEqual(errors, []);
    },
  };
}

const tool = (session: AgentSession, name: string) => session.getAllTools().find(candidate => candidate.name === name);
function callable(session: AgentSession): string[] {
  // Same inventory used by Code Mode and tool search, not the unfiltered UI inventory.
  return (session as unknown as { _getCallableTools(): readonly { name: string }[] })._getCallableTools().map(tool => tool.name);
}

async function selectSearch(f: Awaited<ReturnType<typeof start>>, configuredHidden = false) {
  const { command, main, tools } = await openToolEditor(f);
  const before = render(tools);
  assert.match(before, /^→ +mcp__docs__search\b/mu);
  const hiddenLabel = /^→ .*mcp__docs__search.*hidden by mcp\.json/mu;
  if (configuredHidden) assert.match(before, hiddenLabel);
  else assert.doesNotMatch(before, hiddenLabel);
  tools.handleInput!("\r");
  assert.match(render(tools), /^→ ✓ mcp__docs__search\b/mu);
  if (configuredHidden) assert.match(render(tools), hiddenLabel);
  assert.equal(tool(f.session, SEARCH)?.exposure, "hidden", "marking alone does not activate the tool");
  tools.handleInput!("\x13");
  await until(() => render(main).includes("Saved Ask."));
  for (const key of "Ask") main.handleInput!(key);
  assert.match(render(main), /^→.*\bAsk\b/mu);
  main.handleInput!("\r");
  await command;
  const effective = await f.runtime.policy.effective(f.runtime.scope.agentId);
  assert.equal(effective.profileId, "ask");
  assert.ok(effective.toolIds.includes(SEARCH));
}

test("installed package plus -e profiles exactly one MCP backend under Pi's TUI binding", { timeout: 30000 }, async t => {
  const f = await start(t, ["-e", MCP]);
  assert.deepEqual(f.commandPaths, [MCP]);
  assert.ok(!f.paths.includes("builtin:mcp"));
  assert.equal(f.paths[0], MCP, "the explicit wrapper's hooks run before installed features");
  await until(() => !!tool(f.session, SEARCH) && !!tool(f.session, REMOVE));
  assert.deepEqual(piManagedTools(f.session).filter(t => t.name.startsWith("mcp__")).map(t => t.name).sort(), [REMOVE, SEARCH]);
  assert.equal(tool(f.session, SEARCH)?.namespace?.aliases?.[0], "docs");
  assert.equal(tool(f.session, SEARCH)?.exposure, "hidden");
  assert.equal(tool(f.session, REMOVE)?.exposure, "hidden");
  assert.ok(!callable(f.session).some(name => name.startsWith("mcp__")));

  await selectSearch(f);
  assert.equal(tool(f.session, SEARCH)?.exposure, "direct");
  assert.equal(tool(f.session, SEARCH)?.namespace?.description, undefined);
  assert.equal(tool(f.session, SEARCH)?.namespace?.instructions, undefined);
  assert.equal(tool(f.session, REMOVE)?.exposure, "hidden");
  assert.ok(f.session.getActiveToolNames().includes(SEARCH));
  assert.ok(!f.session.getActiveToolNames().includes(REMOVE));
  assert.deepEqual(callable(f.session).filter(name => name.startsWith("mcp__")), [SEARCH]);
  const registry = f.runtime.tools, root = f.runtime.scope.agentId;
  assert.ok(registry.assertRouteAllowed);
  for (const nested of [false, true]) {
    await registry.assertRouteAllowed(root, SEARCH, nested);
    await assert.rejects(registry.assertRouteAllowed(root, REMOVE, nested), /Tool route denied/);
  }

  await f.session.prompt("/profile Write", { expandPromptTemplates: true });
  assert.equal(tool(f.session, SEARCH)?.exposure, "hidden");
  assert.ok(!f.session.getActiveToolNames().includes(SEARCH));
  await f.stop();
  assert.equal(await readFile(f.started, "utf8"), "started\n", "Pi did not also connect the stock builtin or reconnect on profile switches");
  assert.equal(await readFile(f.closed, "utf8"), "closed", "shutdown closed the one connection");
  assert.ok(!existsSync(f.projectStart), "the wrapper respects Pi's untrusted-project MCP decision");
  await f.assertUnchanged();
});

async function assertDisplayOnly(f: Awaited<ReturnType<typeof start>>, reason: RegExp) {
  const { command, main, tools } = await openToolEditor(f);
  const before = render(tools);
  assert.match(before, reason);
  tools.handleInput!("\r");
  assert.equal(render(tools), before, "Enter cannot mark a display-only row");
  tools.handleInput!("\x1b");
  await until(() => !render(main).includes("Working…"));
  main.handleInput!("\x1b");
  await command;
}

test("stock MCP without the wrapper is display-only in the installed profile picker", { timeout: 30000 }, async t => {
  const f = await start(t, []);
  assert.deepEqual(f.commandPaths, ["builtin:mcp"]);
  await until(() => !!tool(f.session, SEARCH));
  assert.equal(tool(f.session, SEARCH)?.sourceInfo?.path, "builtin:mcp");
  await assertDisplayOnly(f, /^→ .*mcp__docs__search.*load pi-config MCP wrapper/mu);
  await f.stop();
  await f.assertUnchanged();
});

test("the opt-in picker can save an MCP tool that mcp.json still hides", { timeout: 30000 }, async t => {
  const f = await start(t, [], { exposure: "hidden", persistentWrapper: true });
  assert.deepEqual(f.commandPaths, [MCP], "a settings extension replaces stock MCP without -e");
  assert.ok(!f.paths.includes("builtin:mcp"));
  await until(() => !!tool(f.session, SEARCH));
  await selectSearch(f, true);
  assert.equal(tool(f.session, SEARCH)?.exposure, "hidden");
  assert.ok(!f.session.getActiveToolNames().includes(SEARCH));
  assert.ok(!callable(f.session).includes(SEARCH));
  await f.stop();
  await f.assertUnchanged();
});

test("installed package does not override plain --no-mcp", { timeout: 30000 }, async t => {
  const f = await start(t, ["--no-mcp"]);
  assert.deepEqual(f.commandPaths, []);
  assert.ok(!f.paths.includes("builtin:mcp") && !f.paths.includes(MCP));
  assert.equal(tool(f.session, SEARCH), undefined);
  await f.stop();
  assert.ok(!existsSync(f.started) && !existsSync(f.projectStart));
  await f.assertUnchanged();
});

test("stock MCP in --no-session explains why the row is disabled before suggesting a wrapper", { timeout: 30000 }, async t => {
  const f = await start(t, ["--no-session"]);
  assert.deepEqual(f.commandPaths, ["builtin:mcp"]);
  await until(() => !!tool(f.session, SEARCH));
  assert.equal(tool(f.session, SEARCH)?.sourceInfo?.path, "builtin:mcp");
  await assertDisplayOnly(f, /^→ .*mcp__docs__search.*\[unavailable with --no-session\]/mu);
  await f.stop();
  await f.assertUnchanged();
});

test("the installed opt-in keeps MCP unavailable to the model with --no-session", { timeout: 30000 }, async t => {
  const f = await start(t, ["-e", MCP, "--no-session"]);
  assert.deepEqual(f.commandPaths, [MCP]);
  assert.equal((await f.runtime.policy.effective(f.runtime.scope.agentId)).profileId, "minimal");
  await until(() => !!tool(f.session, SEARCH));
  assert.equal(tool(f.session, SEARCH)?.sourceInfo?.path, MCP);
  await assertDisplayOnly(f, /^→ .*mcp__docs__search.*unavailable with --no-session/mu);
  assert.equal(tool(f.session, SEARCH)?.exposure, "hidden");
  assert.ok(!f.session.getActiveToolNames().includes(SEARCH));
  assert.ok(!callable(f.session).includes(SEARCH));
  await f.stop();
  await f.assertUnchanged();
});
