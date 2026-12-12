import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { AgentSession, ExtensionAPI, ExtensionContext, ExtensionFactory, ExtensionUIContext, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { defineManagedExtension, EXTENSION_IDS } from "../../core/pi/index.ts";
import { configureNativeServices, getNativeCoordinator } from "../../core/pi/native-coordinator.ts";
import { createNativeCompositionFactory } from "../../core/runtime/native-composition.ts";
import type { HarnessRuntime } from "../../core/runtime/index.ts";
import { createWorkspaceServices } from "../../core/workspace/service.ts";
import type { GitProcess } from "../../core/workspace/git.ts";
import profileExtension from "../../extensions/tool-profiles/index.ts";
import { offlineModels } from "./runner-fixtures.ts";
import { nativeSafety } from "../../native/index.ts";


async function installOfflineTurn(models: ModelRuntime, path: string, content: string, onRequest?: () => void) {
  const require = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
  const aiPath = require.resolve.paths("@earendil-works/pi-ai")?.map(path => join(path, "@earendil-works/pi-ai/dist/index.js")).find(existsSync);
  assert.ok(aiPath, "installed Pi SDK must include its offline event-stream implementation");
  const ai = await import(pathToFileURL(aiPath).href) as { createAssistantMessageEventStream(): ReturnType<ModelRuntime["streamSimple"]> };
  const originalStream = models.streamSimple;
  let calls = 0;
  models.streamSimple = (model, _context) => {
    onRequest?.();
    const toolCall = ++calls === 1;
    const reason = toolCall ? "toolUse" as const : "stop" as const;
    const message: Awaited<ReturnType<ModelRuntime["completeSimple"]>> = {
      role: "assistant", api: model.api, provider: model.provider, model: model.id,
      content: toolCall ? [{ type: "toolCall", id: `sparse-write-${path}`, name: "write", arguments: { path, content } }] : [{ type: "text", text: "offline edit complete" }],
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: reason, timestamp: Date.now(),
    };
    const stream = ai.createAssistantMessageEventStream();
    stream.push({ type: "start", partial: message }); stream.push({ type: "done", reason, message }); stream.end(message);
    return stream;
  };
  return () => { models.streamSimple = originalStream; };
}

test("native stock-SDK TUI binds sparse persistent and memory roots without unrelated traversal", { timeout: 90000 }, async t => {
  const project = process.cwd();
  const tmp = join(project, ".test-tmp"); await mkdir(tmp, { recursive: true });
  async function checkout() {
    const cwd = await mkdtemp(join(tmp, "native-sparse-tui-integration-"));
    await mkdir(join(cwd, ".harness"), { mode: 0o700 });
    await writeFile(join(cwd, "source.txt"), "permitted exact source\n");
    for (let i = 0; i < 160; i++) await writeFile(join(cwd, `ordinary-${i}.txt`), `ordinary file ${i}\n`);
    await writeFile(join(cwd, "unrelated-oversized.bin"), Buffer.alloc(4 * 1024 * 1024, 0x5a));
    return cwd;
  }
  const directories = { persistent: await checkout(), memory: await checkout() };

  const offline = await offlineModels();
  let requests = 0, fullCopies = 0, metadataLookups = 0, gitInvocations = 0, unrelatedBodyReads = 0;
  const safety = nativeSafety();
  const originalInspect = safety.inspect;
  const originalInspectWithSizeDiagnostics = safety.inspectWithSizeDiagnostics;
  function observeBodyRead(original: typeof safety.inspect): typeof safety.inspect {
    return ((...args: Parameters<typeof safety.inspect>) => {
      const [_, leaf, body] = args;
      if (body && (leaf.startsWith("ordinary-") || leaf === "unrelated-oversized.bin")) unrelatedBodyReads++;
      return original(...args);
    }) as typeof safety.inspect;
  }
  safety.inspect = observeBodyRead(originalInspect);
  safety.inspectWithSizeDiagnostics = observeBodyRead(originalInspectWithSizeDiagnostics);

  const forbidGit: GitProcess = { async run() { gitInvocations++; throw new Error("Unexpected Git subprocess in sparse native-root path"); } };
  const composition = createNativeCompositionFactory({ workspaceFactory: async options => {
    const backend = await createWorkspaceServices({ ...options, sparseLiveRoots: true, maxFileBytes: 256, gitProcess: forbidGit });
    return { ...backend, workspace: { ...backend.workspace,
      async currentWorkingCopy(id) { fullCopies++; throw new Error(`Unexpected full working-copy traversal for ${id}`); },
      async currentWorkingCopyMetadata(id) { metadataLookups++; return backend.workspace.currentWorkingCopyMetadata!(id); },
    } };
  } });
  let api!: ExtensionAPI;
  let context!: ExtensionContext;
  let runtime!: HarnessRuntime;
  const extensions: ExtensionFactory[] = EXTENSION_IDS.map(id => id === "tool-profiles" ? profileExtension : defineManagedExtension(id,
    () => { throw new Error("Native integration must not invoke managed registration"); }, (pi, native) => {
      if (id === "sandbox") { api = pi; configureNativeServices(pi, composition); }
      native.onLifecycle({ ready(value, host) { runtime = value; context = host.context; } });
    }));
  const memoryManager = SessionManager.inMemory(directories.memory);
  const sessions: AgentSession[] = [];
  let persistentFile: string | undefined;
  const errors: string[] = [];
  const timing: Record<string, { startupToReadyMs: number; firstUsableCommandMs: number; firstEditMs: number }> = {};
  let startupToReadyMs = 0;


  async function start(kind: "persistent" | "memory", resumed: boolean) {
    const startupStart = performance.now();
    const cwd = directories[kind];
    const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
    const loader = new DefaultResourceLoader({ cwd, agentDir: join(cwd, ".harness", "config"), settingsManager: settings,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, extensionFactories: extensions });
    await loader.reload(); assert.deepEqual(loader.getExtensions().errors, []);
    const manager = kind === "memory" ? memoryManager
      : resumed ? SessionManager.open(persistentFile!) : SessionManager.create(cwd, join(cwd, ".harness", "sessions"));
    const created = await createAgentSession({ cwd, agentDir: join(cwd, ".harness", "config"), resourceLoader: loader,
      sessionManager: manager, settingsManager: settings, modelRuntime: offline.models,
      model: offline.models.getModel("anthropic", "claude-opus-4-6")!,
      sessionStartEvent: { type: "session_start", reason: resumed ? "resume" : "startup" } });
    sessions.push(created.session);
    const ui = new Proxy<Partial<ExtensionUIContext>>({ notify() {}, setStatus() {}, async confirm() { return true; }, async select(_title, choices) { return choices[0]; } }, {
      get(target, key) { if (key in target) return Reflect.get(target, key); return () => { throw new Error(`Unexpected native TUI operation: ${String(key)}`); }; },
    }) as ExtensionUIContext;
    await created.session.bindExtensions({ mode: "tui", uiContext: ui, onError(error) { errors.push(`${error.event}: ${error.error}`); } });
    const coordinator = getNativeCoordinator(api);
    assert.equal(coordinator.state, kind === "memory" ? "memory-only" : "ready", String(coordinator.error));
    startupToReadyMs = performance.now() - startupStart;
    return created.session;
  }
  async function close(session: AgentSession, reason: "quit" | "resume") {
    const coordinator = getNativeCoordinator(api);
    await session.extensionRunner.emit({ type: "session_shutdown", reason });
    await coordinator.dispose();
    session.dispose();
    const index = sessions.indexOf(session); if (index >= 0) sessions.splice(index, 1);
  }
  t.after(async () => {
    offline.releaseAll();
    for (const session of [...sessions]) { try { await close(session, "quit"); } catch {} }
    safety.inspect = originalInspect;
    safety.inspectWithSizeDiagnostics = originalInspectWithSizeDiagnostics;
    await Promise.all(Object.values(directories).map(directory => rm(directory, { recursive: true, force: true })));
  });

  for (const scenario of [
    { label: "persistent fresh", kind: "persistent" as const, resumed: false },
    { label: "persistent resumed", kind: "persistent" as const, resumed: true },
    { label: "memory fresh", kind: "memory" as const, resumed: false },
    { label: "memory resumed", kind: "memory" as const, resumed: true },
  ]) {
    const session = await start(scenario.kind, scenario.resumed);
    const root = runtime.scope.agentId;
    const effective = await runtime.policy.effective(root);
    if (scenario.kind === "memory") {
      assert.equal(effective.profileId, "minimal", `${scenario.label} starts Minimal`);
      assert.equal(await runtime.native?.profiles?.last(), undefined, `${scenario.label} has no restored profile preference`);
    }
    const binding = context;
    assert.equal(runtime.scope.agentId, root, `${scenario.label} binds root identity`);
    const rootMetadata = await runtime.workspace.currentWorkingCopyMetadata!(root);
    assert.equal(rootMetadata.liveBacking, "sparse-v1", `${scenario.label} uses injected sparse live workspace`);
    let usableInputMs = 0;
    const profileRequestsBefore = requests;
    const inputStart = performance.now();
    await session.prompt("/profile switch write");
    usableInputMs = performance.now() - inputStart;
    assert.equal((await runtime.policy.effective(root)).profileId, "write");
    assert.equal(requests, profileRequestsBefore, "profile command must not use the scripted model turn");
    assert.equal(fullCopies, 0, `${scenario.label}: binding/profile transition avoids whole-copy traversal`);
    assert.equal(gitInvocations, 0, `${scenario.label}: binding/profile transition does not invoke Git`);

    const editedPath = `${scenario.label.replaceAll(" ", "-")}.txt`;
    const editedContent = `SDK edited bytes: ${scenario.label}\n`;
    const restoreStream = await installOfflineTurn(offline.models, editedPath, editedContent, () => { requests++; });
    const beforeRequests = requests;
    let firstEditAt: number | undefined;
    const dispatch = runtime.tools.dispatch;
    runtime.tools.dispatch = async (agentId, toolId, parameters) => {
      const result = await dispatch(agentId, toolId, parameters);
      if (toolId === "write" && !(result.isError ?? false)) firstEditAt ??= performance.now();
      return result;
    };
    const turnStart = performance.now();
    const promptMarker = `CHAT_PROMPT__${scenario.label.replaceAll(" ", "_")}`;
    try { await session.prompt(promptMarker); }
    finally { runtime.tools.dispatch = dispatch; restoreStream(); }
    assert.ok(firstEditAt !== undefined, `${scenario.label}: SDK write tool returned successfully`);
    const firstEditMs = firstEditAt! - turnStart;
    assert.equal(requests - beforeRequests, 2, `${scenario.label}: one tool-call and one completion stream`);
    const exactRead = await runtime.tools.dispatch(root, "read", { path: editedPath });
    assert.equal(exactRead.isError ?? false, false, exactRead.text);
    assert.match(exactRead.text, new RegExp(`SDK edited bytes: ${scenario.label}`));
    assert.equal(await readFile(join(directories[scenario.kind], editedPath), "utf8"), editedContent);

    assert.equal(fullCopies, 0, `${scenario.label}: first actual turn/edit avoids full-copy traversal`);
    assert.equal(gitInvocations, 0, `${scenario.label}: exact read/write does not invoke Git`);
    assert.equal(unrelatedBodyReads, 0, `${scenario.label}: native inspect hooks saw no unrelated file body reads`);
    assert.ok(metadataLookups > 0);
    if (scenario.kind === "persistent") {
      const sourceRead = await runtime.tools.dispatch(root, "read", { path: "source.txt" });
      assert.equal(sourceRead.isError ?? false, false, sourceRead.text);
      assert.match(sourceRead.text, /permitted exact source/);
    }
    const scenarioDirectory = directories[scenario.kind];
    assert.equal(await readFile(join(scenarioDirectory, "source.txt"), "utf8"), "permitted exact source\n");

    assert.deepEqual((await readdir(scenarioDirectory)).filter(name => name.startsWith("ordinary-")).length, 160);
    assert.ok((await readFile(join(scenarioDirectory, "unrelated-oversized.bin"))).byteLength === 4 * 1024 * 1024);
    assert.equal(binding, context);
    timing[scenario.label] = { startupToReadyMs, firstUsableCommandMs: usableInputMs, firstEditMs };
    if (scenario.kind === "persistent") persistentFile = session.sessionManager.getSessionFile();
    else assert.equal(session.sessionManager.getSessionFile(), undefined);
    await close(session, scenario.resumed ? "quit" : "resume");
    if (scenario.kind === "memory") {
      const stateDirectory = join(scenarioDirectory, ".harness");
      const files: string[] = [];
      async function collect(directory: string): Promise<void> {
        for (const entry of await readdir(directory, { withFileTypes: true })) {
          const path = join(directory, entry.name);
          if (entry.isDirectory()) await collect(path);
          else if (entry.isFile()) files.push(path);
        }
      }
      await collect(stateDirectory);
      assert.equal(files.some(path => path.endsWith(".jsonl")), false, `${scenario.label}: no transcript artifact`);
      const contents = await Promise.all(files.map(path => readFile(path, "utf8")));
      assert.equal(contents.some(content => content.includes(promptMarker)), false, `${scenario.label}: prompt marker absent from persisted harness state`);
      const metadata = files.find(path => path.endsWith("session-policy.json"));
      assert.equal(metadata, undefined, `${scenario.label}: memory metadata store creates no persisted policy artifact (including atomic value.nativeProfiles)`);
    }
  }
  assert.equal(requests, 8);
  assert.equal(offline.requests, 0, "no provider/network requests");
  assert.equal(fullCopies, 0);
  assert.equal(gitInvocations, 0);
  assert.equal(metadataLookups > 0, true, "sparse workspace metadata path exercised; ordinary file bodies are not observed by this test");
  assert.deepEqual(errors, []);
  console.log("Native sparse TUI input/edit timings (informational):", JSON.stringify(timing));
});
