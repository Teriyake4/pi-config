import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire, registerHooks } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { createAgentSession, createEventBus, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { AgentSession, ExtensionContext, ExtensionUIContext, ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { HarnessRuntime } from "../../core/runtime/index.ts";
import type { NativeRetryProposal } from "../../core/runtime/native-services.ts";
import { offlineModels, until } from "./runner-fixtures.ts";

/** Substitute ONLY the trusted OS backend dependency. The actual entrypoint
 * files, their configuration callback, composition, authority and policy stay real. */
function installBackendFixture() {
  const sdkEntry = import.meta.resolve("@earendil-works/pi-coding-agent");
  const sdkLoader = new URL("./core/extensions/jiti-loader.js", sdkEntry).href;
  const require = createRequire(sdkEntry);
  const jiti = pathToFileURL(join(dirname(require.resolve("jiti")), "jiti.mjs")).href;
  const backend = fileURLToPath(new URL("../../core/execution/os-backend.ts", import.meta.url));
  const fixture = fileURLToPath(new URL("./native-retry-backend.fixture.ts", import.meta.url));
  const loaded: string[] = [];
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolved = nextResolve(specifier, context);
      return resolved.url === pathToFileURL(backend).href ? { ...resolved, url: pathToFileURL(fixture).href } : resolved;
    },
    load(url, context, nextLoad) {
      if (url.includes("jiti") || url.includes("os-backend")) loaded.push(url);
      if (url !== sdkLoader) return nextLoad(url, context);
      return { format: "module", shortCircuit: true, source: `
        import { createJiti as original } from ${JSON.stringify(jiti)};
        export function createJiti(id, options) {
          return original(id, { ...options, fsCache: false, alias: { ...options.alias,
                      ${JSON.stringify(backend)}: ${JSON.stringify(fixture)},
                      "../../core/execution/os-backend.ts": ${JSON.stringify(fixture)},
                      "../execution/os-backend.ts": ${JSON.stringify(fixture)}
                    } });
        }
      ` };
    },
  });
  return { loaded, deregister: () => { hook.deregister(); } };
}

async function script(models: ModelRuntime, contentFor: (context: Parameters<ModelRuntime["streamSimple"]>[1]) => Awaited<ReturnType<ModelRuntime["completeSimple"]>>["content"]) {
  const require = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
  const path = require.resolve.paths("@earendil-works/pi-ai")?.map(directory => join(directory, "@earendil-works/pi-ai/dist/index.js")).find(existsSync);
  assert.ok(path);
  const ai = await import(pathToFileURL(path).href) as { createAssistantMessageEventStream(): ReturnType<ModelRuntime["streamSimple"]> };
  models.streamSimple = (model, context) => {
    const content = contentFor(context), reason = content.some(part => part.type === "toolCall") ? "toolUse" as const : "stop" as const;
    const message: Awaited<ReturnType<ModelRuntime["completeSimple"]>> = { role: "assistant", api: model.api, provider: model.provider, model: model.id, content,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: reason, timestamp: Date.now() };
    const stream = ai.createAssistantMessageEventStream(); stream.push({ type: "start", partial: message });
    stream.push({ type: "done", reason, message }); stream.end(message); return stream;
  };
}

test("actual file-loaded native root and child proposed retries cannot launch when public Pi review is unavailable", { timeout: 45000 }, async () => {
  const hook = installBackendFixture();
  const parent = join(process.cwd(), ".test-tmp"); await mkdir(parent, { recursive: true });
  const cwd = await realpath(await mkdtemp(join(parent, "native-retry-files-")));
  const privateDirectory = join(cwd, ".harness"); await mkdir(privateDirectory, { mode: 0o700 });
  const read = join(cwd, "retry-read.txt"), write = join(cwd, "retry-output");
  await writeFile(read, "explicitly proposed read source\n"); await mkdir(write);
  const proposal = { paths: [{ path: read, access: "read" }, { path: write, access: "write" }], hosts: ["api.example.test"] } satisfies NativeRetryProposal;
  const manifest = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")) as { pi: { extensions: string[] } };
  // Exercise staged command retries. The live review root deliberately refuses Bash before launching it.
  const stagedExtensions = manifest.pi.extensions.filter(path => path !== "./extensions/edit-review/index.ts");
  assert.ok(stagedExtensions.includes("./extensions/sandbox/index.ts"));
  const offline = await offlineModels(), notices: string[] = [], errors: string[] = [];
  let prompts = 0, session: AgentSession | undefined;
  let unbind: (() => void) | undefined;
  const approvalJobs: Promise<unknown>[] = [];
  let delegations = 0;
  const ui = new Proxy<Partial<ExtensionUIContext>>({
    notify(text: string) { notices.push(text); }, setStatus() {}, setWidget() {},
    getEditorText() { return ""; }, setEditorText() {}, addAutocompleteProvider() {}, onTerminalInput() { return () => {}; },
    async custom() { prompts++; throw new Error("Unsafe Pi approval must not mount a prompt"); },
    // The root user's delegation decision (`command: "prompt"` profile) through the native root UI.
    async select(title: string) { assert.match(title, /^Allow delegate\?/); delegations++; return "Yes"; },
  }, { get(target, key) { if (key in target) return Reflect.get(target, key); return () => { throw new Error(`Unexpected retry UI call: ${String(key)}`); }; } }) as ExtensionUIContext;
  try {
    const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
    const bus = createEventBus();
    const loader = new DefaultResourceLoader({ cwd, agentDir: join(privateDirectory, "native-config"), settingsManager: settings, eventBus: bus,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      additionalExtensionPaths: stagedExtensions.map(path => resolve(process.cwd(), path)) });
    await loader.reload(); assert.deepEqual(loader.getExtensions().errors, []); assert.equal(loader.getExtensions().extensions.length, stagedExtensions.length);
    ({ session } = await createAgentSession({ cwd, agentDir: join(privateDirectory, "native-config"), resourceLoader: loader,
      sessionManager: SessionManager.create(cwd, join(privateDirectory, "native-sessions")), settingsManager: settings,
      modelRuntime: offline.models, model: offline.models.getModel("anthropic", "claude-opus-4-6")! }));
    await session.bindExtensions({ mode: "tui", uiContext: ui, onError(error) { errors.push(`${error.event}: ${error.error}`); } });
    let observed: { state: string; error: unknown; requireRuntime(context: ExtensionContext): HarnessRuntime } | undefined;
    bus.emit("pi-config:native-coordinator:v1", { accept(value: typeof observed) { observed = value; } });
    assert.ok(observed); assert.equal(observed.state, "ready", String(observed.error));
    const runtime = observed.requireRuntime(session.extensionRunner.createContext()), rootId = runtime.scope.agentId;
    assert.deepEqual(await runtime.commands.probe(), { available: true }, `only the explicitly injected OS fixture may execute this regression: ${JSON.stringify(hook.loaded)}`);
    unbind = runtime.events.subscribe("approval.requested", approval => {
      // Script the ordinary root USER command decision at the actual approval service;
      // escalation still requires its independent exact-scope selection.
      if (approval.binding.operation === "delegate" && approval.binding.agentId === rootId) return; // answered via ui.select
      assert.equal(approval.binding.operation, "command");
      const job = runtime.approvals.resolve(rootId, approval.id, approval.binding, "approve");
      approvalJobs.push(job); void job.catch(() => {});
    });
    const invocations = new Map<string, string>();
    let tag = "";
    await script(offline.models, context => {
      const failed = context.messages.find(message => message.role === "toolResult" && message.toolCallId === `fail-${tag}`);
      if (!failed) return [{ type: "toolCall", id: `fail-${tag}`, name: "bash", arguments: { command: "false" } }];
      assert.ok(failed.role === "toolResult" && failed.isError, JSON.stringify(failed));
      const blocked = (failed.details as { sandboxBlocked?: { blockedInvocationId: string; kind: string } } | undefined)?.sandboxBlocked;
      assert.equal(blocked?.kind, "verified-restriction", JSON.stringify(failed));
      const invocationId = blocked!.blockedInvocationId;
      invocations.set(tag, invocationId);
      const retry = context.messages.find(message => message.role === "toolResult" && message.toolCallId === `retry-${tag}`);
      if (!retry) {
        assert.equal(prompts, 0);
        return [{ type: "toolCall", id: `retry-${tag}`, name: "bash", arguments: { command: "false", sandboxApproval: { blockedInvocationId: invocationId, reason: `exact proposed scope ${tag}`, ...proposal } } }];
      }
      assert.ok(retry.role === "toolResult");
      assert.equal(retry.isError, true);
      assert.match(JSON.stringify(retry.content), /cannot verify unobscured review/);
      return [{ type: "text", text: `finished ${tag}` }];
    });
    for (const target of ["root", "child"] as const) {
      tag = target;
      if (target === "root") {
        await session.prompt(`retry fixture ${tag}`);
        assert.equal((await runtime.sessions.requireAgent(rootId)).status, "completed", JSON.stringify(session.sessionManager.getBranch().filter(entry => entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "error")));
      }
      else {
        const delegated = await runtime.tools.dispatch(rootId, "subagents", { tool: "agent", input: { prompt: `retry fixture ${tag}`, description: `retry fixture ${tag}` } });
        assert.equal(delegated.isError === true, false, delegated.text);
        assert.equal(delegations, 1);
        const child = (await runtime.sessions.listAgents(rootId)).find(agent => agent.task === `retry fixture ${tag}`);
        assert.ok(child, JSON.stringify({ notices, errors }));
        const modelErrors = (await readFile(child.session.file!, "utf8")).trim().split("\n").map(line => JSON.parse(line)).filter(entry => entry.message?.errorMessage).map(entry => entry.message.errorMessage);
        assert.equal(child.status, "completed", JSON.stringify({ child, errors, modelErrors }));
        assert.equal(child.parentId, rootId);
      }
      await Promise.all(approvalJobs);
      assert.equal(prompts, 0);
      const id = invocations.get(tag); assert.ok(id);
      if (target === "root") await assert.rejects(runtime.tools.dispatch(rootId, "bash", { command: "false", sandboxApproval: { blockedInvocationId: id, reason: "cannot replay" } }), /spent/);
    }
    const audit = (await readFile(join(privateDirectory, "workspace", "copies", "native-retry-audit.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    assert.equal(audit.filter(entry => entry.kind === "attempt").length, 2);
    assert.equal(audit.filter(entry => entry.kind === "scoped").length, 0);
    assert.deepEqual(errors, []);
  } finally {
    unbind?.(); offline.releaseAll();
    try { if (session) { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); session.dispose(); } }
    finally { hook.deregister(); await rm(cwd, { recursive: true, force: true }); }
  }
});

test("standalone TUI edit-review routes model Bash and user_bash without approval UI", { timeout: 30000 }, async () => {
  const hook = installBackendFixture();
  const cwd = await realpath(await mkdtemp(resolve(".test-tmp", "native-live-bash-")));
  const offline = await offlineModels();
  let session: AgentSession | undefined;
  try {
    await mkdir(join(cwd, ".harness"), { mode: 0o700 });
    const file = join(cwd, "source.txt");
    await writeFile(file, "original\n");
    const agentDir = join(cwd, ".harness", "config");
    const settingsManager = SettingsManager.inMemory({});
    const eventBus = createEventBus();
    const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, eventBus,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      additionalExtensionPaths: [resolve("extensions/edit-review/index.ts")] });
    await resourceLoader.reload();
    assert.deepEqual(resourceLoader.getExtensions().errors, []);
    const errors: unknown[] = [];
    const approvals: string[] = [];
    ({ session } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader,
      sessionManager: SessionManager.create(cwd, join(cwd, ".harness", "native-sessions")), modelRuntime: offline.models, model: offline.models.getModel("anthropic", "claude-opus-4-6")! }));
    const ui = new Proxy<Partial<ExtensionUIContext>>({ async select(title) { approvals.push(title); return "Yes"; },
          setStatus() {}, setWidget() {}, notify() {}, getEditorText() { return ""; } }, {
      get(target, key) { return Reflect.get(target, key) ?? (() => {}); },
    }) as ExtensionUIContext;
    await session.bindExtensions({ mode: "tui", uiContext: ui, onError(error) { errors.push(error); } });
    let runtime: HarnessRuntime | undefined;
    let failure: unknown;
    eventBus.emit("pi-config:native-coordinator:v1", { accept(coordinator: { error: unknown; requireRuntime(ctx: ExtensionContext): HarnessRuntime }) {
      failure = coordinator.error;
      runtime = coordinator.requireRuntime(session!.extensionRunner.createContext());
    } });
    assert.ok(runtime, String(failure));
    const id = runtime.scope.agentId;
    await runtime.tools.dispatch(id, "write", { path: "source.txt", content: "live\n" });
    assert.equal(await readFile(file, "utf8"), "live\n");
    const bash = await runtime.tools.dispatch(id, "bash", { command: "fixture-live-test" });
    assert.equal(bash.isError, false, bash.text);
    assert.match(bash.text, /^live\n/);

    const event = await session.extensionRunner.emitUserBash({ type: "user_bash", cwd, command: "fixture-live-test", excludeFromContext: false });
    assert.ok(event?.operations);
    const output = await session.executeBash("fixture-live-test", undefined, { operations: event.operations });
    assert.match(output.output, /^live\n/);
    assert.equal(approvals.length, 0);
    assert.deepEqual(errors, []);
    const pending = await runtime.workspace.proposal(id);
    assert.equal(pending.changes.length, 1);
    await session.prompt("/review reject", { expandPromptTemplates: true });
    await until(async () => (await readFile(file, "utf8")) === "original\n");
  } finally {
    offline.releaseAll();
    try { if (session) { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); session.dispose(); } }
    finally { hook.deregister(); await rm(cwd, { recursive: true, force: true }); }
  }
});
