import { SubagentController } from "../../extensions/subagents/controller.ts";
import assert from "node:assert/strict";
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";

import test from "node:test";
import { createAgentSession, createEventBus, createReadToolDefinition, DefaultResourceLoader, initTheme, InteractiveMode, parseSessionEntries, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { AgentSession, AgentSessionEvent, ExtensionAPI, ExtensionContext, ExtensionFactory, ExtensionUIContext, ModelRuntime, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { DefaultNativeSupervisor, OsCommandBackend } from "../../core/execution/os-backend.ts";
import { runtimeConfig, type NativeScope } from "../../core/execution/os-runtime.ts";
import { getNativeCoordinator } from "../../core/pi/native-coordinator.ts";
import { denyListMatch, loadSandboxSettings } from "../../core/policy/deny-list.ts";
import { nativeSafety } from "../../native/index.ts";
import { ProfileStore } from "../../core/profiles/store.ts";
import type { ExtensionId } from "../../core/pi/index.ts";
import type { HarnessRuntime } from "../../core/runtime/index.ts";
import type { InputReceipt } from "../../core/sessions/index.ts";
import type { AttachmentSendManifest } from "../../extensions/context-attachments/composer.ts";
import { offlineModels, until } from "./runner-fixtures.ts";
import { nativeRecoveryPorts, refreshNativeProfile } from "../../core/runtime/native-composition.ts";
import { RepositoryMapService, repositoryMapAttachment } from "../../extensions/repository-map/index.ts";

async function scriptedModel(models: ModelRuntime, contentFor: (context: Parameters<ModelRuntime["streamSimple"]>[1]) => Awaited<ReturnType<ModelRuntime["completeSimple"]>>["content"], inspectContext?: (context: Parameters<ModelRuntime["streamSimple"]>[1], signal: AbortSignal | undefined) => void) {
  const require = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
  const path = require.resolve.paths("@earendil-works/pi-ai")?.map(directory => join(directory, "@earendil-works/pi-ai/dist/index.js")).find(existsSync);
  assert.ok(path);
  const ai = await import(pathToFileURL(path).href) as { createAssistantMessageEventStream(): ReturnType<ModelRuntime["streamSimple"]> };
  models.streamSimple = (model, context, options) => {
    inspectContext?.(context, options?.signal);
    const content = contentFor(context);
    const reason = content.some(part => part.type === "toolCall") ? "toolUse" as const : "stop" as const;
    const message: Awaited<ReturnType<ModelRuntime["completeSimple"]>> = { role: "assistant", api: model.api, provider: model.provider, model: model.id, content,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: reason, timestamp: Date.now() };
    const stream = ai.createAssistantMessageEventStream(); stream.push({ type: "start", partial: message });
    stream.push({ type: "done", reason, message }); stream.end(message); return stream;
  };
}

type CustomFactory<T> = Parameters<ExtensionUIContext["custom"]>[0] extends (tui: infer Tui, theme: infer Theme, keys: infer Keys, done: never) => infer R
  ? (tui: Tui, theme: Theme, keybindings: Keys, done: (result: T) => void) => R : never;
type CustomArgs = Parameters<Parameters<ExtensionUIContext["custom"]>[0]>;
// Only the members core/pi/menu.ts reads; a 1-row terminal forces its real short-terminal fallback.
const shortTuiStub: { terminal: Pick<CustomArgs[0]["terminal"], "rows" | "columns"> } & Pick<CustomArgs[0], "requestRender"> =
  { terminal: { rows: 1, columns: 80 }, requestRender() {} };
const shortTui = shortTuiStub as CustomArgs[0];
const plainThemeStub: Pick<CustomArgs[1], "fg"> = { fg: (_color, text) => text };
const plainTheme = plainThemeStub as CustomArgs[1];
const noKeybindingsStub: Pick<CustomArgs[2], "getKeys" | "matches"> = { getKeys: () => [], matches: () => false };
const noKeybindings = noKeybindingsStub as CustomArgs[2];

async function packageFixture(options: { repositoryMapOptIn?: boolean; stagedBundle?: boolean; only?: ExtensionId; checkout?: string; confirm?: boolean; memoryOnly?: true; offlineShell?: true; memoryCwd?: string; resume?: { cwd: string; file: string };
  extensionFactory?: ExtensionFactory; customTools?: ToolDefinition[]; mode?: ExtensionContext["mode"];
  useProfilePicker?: (component: Awaited<ReturnType<CustomFactory<unknown>>>) => void;
} = {}) {
  const parent = join(process.cwd(), ".test-tmp"); await mkdir(parent, { recursive: true });
  const cwd = options.memoryCwd ?? options.resume?.cwd ?? await mkdtemp(join(parent, "native-file-entry-"));
  if (!options.resume && !options.memoryCwd) {
    if (!options.memoryOnly || options.offlineShell) await mkdir(join(cwd, ".harness"), { mode: 0o700 });
    await writeFile(join(cwd, "source.txt"), "permitted file-loaded source\n");
  }
  const manifest = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")) as { pi: { extensions: string[] } };
  let paths = manifest.pi.extensions.map(path => resolve(process.cwd(), path));
  assert.equal(paths.length, 6);
  assert.ok(!paths.some(path => path.includes("repository-map")), "repository-map is not a default package entry");
  if (options.stagedBundle) paths = paths.filter(path => !path.endsWith("/extensions/edit-review/index.ts"));
  if (options.repositoryMapOptIn) paths.push(resolve(process.cwd(), "extensions/repository-map/index.ts"));
  if (options.only) paths = [resolve(options.checkout ?? process.cwd(), `extensions/${options.only}/index.ts`)];
  if (options.offlineShell) paths = [];
  const offline = await offlineModels();
  const notifications: string[] = [], notificationTypes: string[] = [], errors: string[] = [];
  const previews: string[] = [];
  let editorText = "";
  const statuses = new Map<string, string | undefined>();
  const providers: ReturnType<Parameters<ExtensionUIContext["addAutocompleteProvider"]>[0]>[] = [];
  const ui = new Proxy<Partial<ExtensionUIContext>>({
    async confirm(title, text) { previews.push(`${title}\n${text}`); return options.confirm ?? false; },
    async select(title, choices) { previews.push(title); return choices.includes("Yes") ? (options.confirm ? "Yes" : "No") : undefined; },
    notify(text, type) { notifications.push(text); notificationTypes.push(String(type ?? "")); }, setStatus(key, value) { statuses.set(key, value); },
    setWidget() {}, getEditorText() { return editorText; }, setEditorText(text: string) { editorText = text; },
        pasteToEditor(text: string) { editorText += text; },
    addAutocompleteProvider(factory: Parameters<ExtensionUIContext["addAutocompleteProvider"]>[0]) {
      providers.push(factory({ async getSuggestions() { return null; }, applyCompletion(lines, cursorLine, cursorCol) { return { lines, cursorLine, cursorCol }; } }));
    }, onTerminalInput() { return () => {}; },
    // Real menu component on a 1-row terminal: it requests its own native fallback, so ui.confirm sees the preview.
    async custom<T>(factory: CustomFactory<T>): Promise<T> {
      let resolve!: (result: T) => void;
      const promise = new Promise<T>(settle => { resolve = settle; });
      const done = (result: T): void => { resolve(result); };
      const tui = options.useProfilePicker ? { ...shortTui, terminal: { ...shortTui.terminal, rows: 16 } } : shortTui;
      const component = await Promise.resolve(factory(tui, plainTheme, noKeybindings, done));
      if (options.useProfilePicker) options.useProfilePicker(component);
      else component.render(80); // too short to render: the menu itself completes with its native fallback
      return await promise;
    },
  }, { get(target, key) { if (key in target) return Reflect.get(target, key); return () => { throw new Error(`Unexpected file-entry UI call: ${String(key)}`); }; } }) as ExtensionUIContext;
  const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off",
    ...(options.offlineShell ? { shellCommandPrefix: ": fixture-prefix" } : {}) });
  if (options.offlineShell) settings.setProjectTrusted(true);
  const bus = createEventBus();
  const loader = new DefaultResourceLoader({ cwd, agentDir: join(cwd, ".harness", "native-config"), settingsManager: settings, eventBus: bus,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    // Use the production file entries by default. The shell fixture loads the same guard via ESM
    // so Node's supervisor mocks are visible (Pi's file loader instantiates separate jiti modules).
    additionalExtensionPaths: paths,
    ...(options.offlineShell ? { extensionFactories: [(pi: ExtensionAPI) => { getNativeCoordinator(pi); }] }
      : options.extensionFactory ? { extensionFactories: [options.extensionFactory] } : {}) });
  let session: AgentSession | undefined, closing: Promise<void> | undefined;
  const close = (remove = true) => closing ??= (async () => {
    offline.releaseAll();
    try { if (session) { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); session.dispose(); } }
    finally { if (remove) await rm(cwd, { recursive: true, force: true }); }
  })();
  try {
    await loader.reload(); assert.deepEqual(loader.getExtensions().errors, []);
    assert.equal(loader.getExtensions().extensions.length, paths.length + (options.offlineShell || options.extensionFactory ? 1 : 0));
    const created = await createAgentSession({ cwd, agentDir: join(cwd, ".harness", "native-config"), resourceLoader: loader,
      sessionManager: options.memoryOnly ? SessionManager.inMemory(cwd) : options.resume ? SessionManager.open(options.resume.file) : SessionManager.create(cwd, join(cwd, ".harness", "native-sessions")), settingsManager: settings,
      modelRuntime: offline.models, model: offline.models.getModel("anthropic", "claude-opus-4-6")!,
      ...(options.customTools ? { customTools: options.customTools } : {}) });
    session = created.session;
    await session.bindExtensions({ mode: options.mode ?? "tui", uiContext: ui, onError(error) { errors.push(`${error.event}: ${error.error}`); } });
    // Observe the production coordinator through its existing public bus handshake.
    // Never configure/inject a coordinator or factory from this test.
    let observed: { state: string; error: unknown; requireRuntime(context: ExtensionContext): HarnessRuntime; isMemoryOnly(context: ExtensionContext): boolean; hasFeature(id: string): boolean } | undefined;
    bus.emit("pi-config:native-coordinator:v1", Object.freeze({ accept(value: typeof observed) { observed = value; } }));
    assert.ok(observed, "the actual file-loaded features published their coordinator");
    assert.equal(observed.state, options.memoryOnly ? "memory-only" : "ready", `${String(observed.error)}; ${notifications.join("; ")}; ${errors.join("; ")}`);
    for (const id of Object.keys(featureCommands)) {
      assert.equal(observed.hasFeature(id), paths.some(path => path.endsWith(`/extensions/${id}/index.ts`)), id);
    }
    const runtime = options.offlineShell ? undefined : observed.requireRuntime(session.extensionRunner.createContext());
    return { cwd, paths, session, get runtime(): HarnessRuntime { if (!runtime) throw new Error("Memory-only fixture has no native runtime."); return runtime; }, offline, notifications, notificationTypes, previews, statuses, errors, close, providers, editorText: () => editorText };
  } catch (error) { await close(!options.resume); throw error; }
}

test("actual SDK memory profiles write, review, recover and undo without persisting chat or selection", { timeout: 30000 }, async () => {
  let render = "";
  const f = await packageFixture({ memoryOnly: true, confirm: true, useProfilePicker(component) {
    render = component.render(90).join("\n");
    component.handleInput?.("\x1b");
  } });
  let reopened: Awaited<ReturnType<typeof packageFixture>> | undefined;
  try {
    const { runtime } = f;
    const id = runtime.scope.agentId;
    const command = (text: string) => f.session.prompt(text);
    const policy = () => runtime.policy.effective(id);
    assert.equal((await policy()).profileId, "minimal");
    assert.deepEqual(f.session.getActiveToolNames(), []);
    await command("/profile");
    assert.match(render, /Write/);
    assert.match(render, /Minimal/);
    await command("/profile duplicate Write Scoped");
    const profiles = new ProfileStore(runtime.scope.configuration);
    const context = { registry: runtime.tools, rootIds: ["project"] };
    await command("/profile list");
    assert.match(f.notifications.at(-1)!, /Scoped/);
    const allowed = { rootId: "project", relativePrefix: "source.txt", effect: "allow" as const };
    const scoped = await profiles.upsert({ schemaVersion: 1, id: "scoped", name: "Scoped", tools: ["write"], read: [allowed], write: [allowed], command: "deny", commandNetwork: "off" }, context);
    await command("/profile Scoped");
    assert.equal((await policy()).profileId, "scoped");
    assert.deepEqual(f.session.getActiveToolNames(), ["write"]);
    const write = f.session.getToolDefinition("write")!;
    const direct = f.session.extensionRunner.createToolContext("bound", undefined);
    await assert.rejects(() => write.execute("bound", { path: "blocked.txt", content: "forbidden" }, undefined, undefined, direct), /deny|permit|scope/i);
    assert.equal(existsSync(join(f.cwd, "blocked.txt")), false);
    const foreign = await f.session.extensionRunner.emitToolCall({ type: "tool_call", toolName: "agent", toolCallId: "foreign", input: {} });
    assert.equal(foreign?.block, true);
    await scriptedModel(f.offline.models, context => context.messages.some(message => message.role === "toolResult" && message.toolCallId === "scoped-write")
      ? [{ type: "text", text: "PRIVATE-ROOT-OUTPUT" }]
      : [{ type: "toolCall", id: "scoped-write", name: "write", arguments: { path: "source.txt", content: "scoped output\n" } }]);
    await command("PRIVATE-ROOT-PROMPT");
    assert.equal(await readFile(join(f.cwd, "source.txt"), "utf8"), "scoped output\n");
    assert.ok(f.session.messages.some(message => message.role === "assistant" && JSON.stringify(message.content).includes("PRIVATE-ROOT-OUTPUT")));
    const copy = await runtime.workspace.currentWorkingCopy(id);
    const pending = await runtime.workspace.withPublishLock(copy.roots[0]!.publishTargetId, async () => {
      const proposal = await runtime.workspace.proposal(id);
      const plan = await runtime.workspace.prepareLiveDecision!(id, proposal.revision, [],
        proposal.changes.map(change => ({ changeId: change.id, scope: { kind: "whole" } })));
      return runtime.journal.recordPending(plan);
    });
    await profiles.delete(scoped, context);
    assert.equal(f.session.sessionManager.getSessionFile(), undefined);
    assert.deepEqual(f.errors, []);
    await f.close(false);

    reopened = await packageFixture({ memoryOnly: true, memoryCwd: f.cwd, confirm: true });
    const next = reopened;
    assert.notEqual(next.session.sessionManager.getSessionId(), f.session.sessionManager.getSessionId());
    assert.equal(next.session.sessionManager.getSessionFile(), undefined);
    assert.equal((await next.runtime.policy.effective(id)).profileId, "minimal");
    assert.deepEqual(next.session.getActiveToolNames(), []);
    assert.equal(await next.runtime.native!.profiles!.last(), undefined);
    assert.doesNotMatch(JSON.stringify(next.session.messages), /PRIVATE-ROOT/);
    assert.equal((await next.runtime.journal.listIncomplete(id))[0]?.id, pending.id);
    await next.session.prompt("/review recheck");
    await until(() => next.notifications.some(text => text.includes(pending.id)));
    const minimal = await next.runtime.policy.effective(id);
    await assert.rejects(next.runtime.native!.recover(id, pending.id), /not semantically equivalent/);
    await next.session.prompt("/review recovery");
    await until(() => next.notifications.some(text => text.startsWith("Recovery committed.")));
    assert.equal((await next.runtime.journal.listIncomplete(id)).length, 0);
    assert.deepEqual(await next.runtime.policy.effective(id), minimal);
    assert.deepEqual(next.session.getActiveToolNames(), []);
    assert.ok(next.previews.some(text => text.includes("original journal permissions")));
    assert.equal(await readFile(join(f.cwd, "source.txt"), "utf8"), "permitted file-loaded source\n");
    await next.session.prompt("/profile Write");
    await next.session.prompt("/review undo");
    await until(() => next.notifications.some(text => text.startsWith("Undo committed.")));
    await scriptedModel(next.offline.models, context => context.messages.some(message => message.role === "toolResult" && message.toolCallId === "write-new")
      ? [{ type: "text", text: "PRIVATE-ROOT-WRITE-OUTPUT" }]
      : [{ type: "toolCall", id: "write-new", name: "write", arguments: { path: "new.txt", content: "recoverable project bytes\n" } }]);
    await next.session.prompt("PRIVATE-ROOT-WRITE-PROMPT");
    assert.equal(await readFile(join(f.cwd, "new.txt"), "utf8"), "recoverable project bytes\n");
    assert.equal(await readFile(join(f.cwd, "source.txt"), "utf8"), "scoped output\n");
    assert.deepEqual(next.errors, []);
    const walk = async (directory: string): Promise<void> => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) { await walk(path); continue; }
        assert.doesNotMatch(entry.name, /\.jsonl$|^session-policy\.json$|^context-attachments$/);
        if (entry.isFile()) assert.doesNotMatch(await readFile(path, "utf8"), /PRIVATE-ROOT-/);
      }
    };
    await walk(f.cwd);
  } finally { await f.close(false); if (reopened) await reopened.close(); else await rm(f.cwd, { recursive: true, force: true }); }
});

test("memory staged edits remain reviewable after reopening the same checkout with TUI edit-review", { timeout: 30000 }, async () => {
  const first = await packageFixture({ memoryOnly: true, only: "tool-profiles", mode: "rpc" });
  let next: Awaited<ReturnType<typeof packageFixture>> | undefined;
  try {
    await first.session.prompt("/profile Write");
    const { runtime } = first;
    const id = runtime.scope.agentId;
    const result = await runtime.tools.dispatch(id, "write", { path: "source.txt", content: "staged from RPC\n" });
    assert.ok(!result.isError, result.text);
    assert.equal(await readFile(join(first.cwd, "source.txt"), "utf8"), "permitted file-loaded source\n");
    const copy = await runtime.workspace.currentWorkingCopy(id);
    await first.close(false);
    next = await packageFixture({ memoryOnly: true, memoryCwd: first.cwd, confirm: true });
    assert.equal((await next.runtime.workspace.currentWorkingCopy(id)).id, copy.id);
    assert.deepEqual(next.session.getActiveToolNames(), []);
    await next.session.prompt("/profile Write");
    await next.session.prompt("/review accept");
    await until(async () => await readFile(join(first.cwd, "source.txt"), "utf8") === "staged from RPC\n");
    assert.equal(next.session.sessionManager.getSessionFile(), undefined);
    assert.deepEqual(next.errors, []);
  } finally { await first.close(false); if (next) await next.close(); else await rm(first.cwd, { recursive: true, force: true }); }
});

test("memory profiles retain file-backed thread-read intent but activate only current safe capabilities", { timeout: 30000 }, async () => {
  const file = await packageFixture({ only: "tool-profiles", mode: "rpc" });
  let memory: Awaited<ReturnType<typeof packageFixture>> | undefined;
  let reopened: Awaited<ReturnType<typeof packageFixture>> | undefined;
  try {
    await file.session.prompt("/profile duplicate Write Stored Write");
    const fileProfiles = new ProfileStore(file.runtime.scope.configuration);
    const savedProfiles = await fileProfiles.list({ registry: file.runtime.tools, rootIds: ["project"] });
    const saved = savedProfiles.find(profile => profile.name === "Stored Write");
    assert.ok(saved, "the file-backed duplicate is saved");
    assert.ok(saved.tools.includes("thread-read"), "file-backed Write retains thread-read intent");

    await file.close(false);
    memory = await packageFixture({ memoryOnly: true, memoryCwd: file.cwd, customTools: [{
      name: "untrusted_profile_probe", label: "Untrusted profile probe", description: "Must stay inactive",
      parameters: { type: "object", properties: {} },
      async execute() { return { content: [{ type: "text", text: "unexpected" }], details: undefined }; },
    }] });
    const { runtime } = memory;
    const id = runtime.scope.agentId;
    assert.equal((await runtime.policy.effective(id)).profileId, "minimal");
    assert.deepEqual(memory.session.getActiveToolNames(), []);
    assert.equal(memory.session.sessionManager.getSessionFile(), undefined);

    const memoryProfiles = new ProfileStore(runtime.scope.configuration);
    const catalog = await memoryProfiles.list({ registry: runtime.tools, rootIds: ["project"] });
    const projected = catalog.find(profile => profile.id === saved.id);
    assert.ok(projected, "the common catalog remains available in memory");
    assert.deepEqual(projected.tools, saved.tools, "catalog loading preserves saved intent");

    await memory.session.prompt(`/profile ${saved.id}`);
    const effective = await runtime.policy.effective(id);
    const active = memory.session.getActiveToolNames();
    assert.equal(effective.profileId, saved.id);
    assert.ok(effective.toolIds.includes("write"), "custom Write remains selectable");
    assert.ok(!effective.toolIds.includes("thread-read"), "unavailable thread-read is projected out");
    assert.ok(active.includes("write"), "current file-writing capability is active");
    for (const forbidden of ["thread-read", "bash", "subagents", "agent", "untrusted_profile_probe"]) {
      assert.ok(!active.includes(forbidden), `${forbidden} must not be activated`);
    }
    assert.equal(memory.session.sessionManager.getSessionFile(), undefined);

    await memory.close(false);
    reopened = await packageFixture({ memoryOnly: true, memoryCwd: file.cwd });
    assert.notEqual(reopened.session.sessionManager.getSessionId(), memory.session.sessionManager.getSessionId());
    assert.equal(reopened.session.sessionManager.getSessionFile(), undefined);
    assert.equal((await reopened.runtime.policy.effective(reopened.runtime.scope.agentId)).profileId, "minimal");
    assert.deepEqual(reopened.session.getActiveToolNames(), []);
    assert.equal(await reopened.runtime.native!.profiles!.last(), undefined);
    assert.ok((await new ProfileStore(reopened.runtime.scope.configuration).list({ registry: reopened.runtime.tools, rootIds: ["project"] }))
      .some(profile => profile.id === saved.id && profile.tools.includes("thread-read")), "profile intent remains saved across memory sessions");
  } finally {
    await file.close(false);
    if (memory) await memory.close(false);
    if (reopened) await reopened.close();
    else await rm(file.cwd, { recursive: true, force: true });
  }
});

test("actual Pi TUI streams memory tool rows without built-in previews or foreign renderers", { timeout: 30000 }, async () => {
  initTheme("dark", false);
  for (const memoryOnly of [true, undefined] as const) {
    const resolved: string[] = [];
    let renderedCall = 0, renderedResult = 0;
    const f = await packageFixture({ only: "tool-profiles", ...(memoryOnly ? { memoryOnly } : {}), extensionFactory(pi) {
      pi.registerTool({ name: "foreign_renderer", label: "Foreign", description: "Renderer probe", parameters: { type: "object", properties: {} },
        async execute() { assert.fail("the TUI test must not execute the tool"); },
        renderCall() { renderedCall++; return { render: () => ["foreign call renderer"], invalidate() {} }; },
        renderResult() { renderedResult++; return { render: () => ["foreign result renderer"], invalidate() {} }; },
      });
      pi.registerToolRenderer((name, next) => { resolved.push(name); return next(); });
    } });
    try {
      const protectedFile = join(f.cwd, ".env");
      const sentinel = "host-only-preview-sentinel";
      const editArgs = { path: protectedFile, edits: [{ oldText: "replace this line", newText: "preview replacement" }] };
      await writeFile(protectedFile, `${sentinel}\nreplace this line\n`);
      const model = f.session.model!;
      const message: Extract<AgentSession["messages"][number], { role: "assistant" }> = {
        role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: "toolUse",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        content: [
          { type: "toolCall", id: "edit-preview", name: "edit", arguments: editArgs },
          { type: "toolCall", id: "foreign-preview", name: "foreign_renderer", arguments: {} },
        ],
      };
      const rows: { render(width: number): string[] }[] = [];
      const tui = { session: f.session, sessionManager: f.session.sessionManager, settingsManager: f.session.settingsManager, outputPad: 1,
        isInitialized: true, toolOutputExpanded: true, pendingTools: new Map(), streamingComponent: { updateContent() {} },
        footer: { invalidate() {} }, programStatus: { handleEvent() {} }, ui: { requestRender() {} },
        chatContainer: { addChild(component: typeof rows[number]) { rows.push(component); } },
        getRegisteredToolDefinition: Reflect.get(InteractiveMode.prototype, "getRegisteredToolDefinition"),
        maybeShowThinkingDropNotice() {}, maybeShowCacheMissNotice() {}, maybeShowInstallChangeWarning() {},
      };
      const handle = Reflect.get(InteractiveMode.prototype, "handleEvent") as (this: typeof tui, event: AgentSessionEvent) => Promise<void>;
      const render = () => rows.flatMap(row => row.render(100)).join("\n");
      await handle.call(tui, { type: "message_update", message, assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, partial: message } });
      assert.equal(rows.length, 2);
      await handle.call(tui, { type: "message_end", message }); // real TUI calls setArgsComplete(), which would start the edit preview
      if (memoryOnly) {
        const denied = await f.session.extensionRunner.emitToolCall({ type: "tool_call", toolName: "edit", toolCallId: "edit-preview", input: editArgs });
        assert.equal(denied?.block, true);
      } else {
        await until(() => render().includes(sentinel)); // prove the stock preview does read this file when the resolver delegates
      }
      await handle.call(tui, { type: "tool_execution_end", toolCallId: "foreign-preview", toolName: "foreign_renderer", isError: true,
        result: { content: [{ type: "text", text: "denied result" }], details: undefined } });
      if (memoryOnly) {
        assert.deepEqual(resolved, [], "never ask downstream or stock for a renderer");
        assert.deepEqual([renderedCall, renderedResult], [0, 0]);
        assert.match(rows[0]!.render(100).join("\n"), /"newText": "preview replacement"/, "edit uses the generic argument view");
        assert.doesNotMatch(render(), /host-only-preview-sentinel|foreign (call|result) renderer/);
        assert.match(render(), /denied result/);
      } else {
        assert.deepEqual(resolved, ["edit", "foreign_renderer"]);
        assert.ok(renderedCall > 0 && renderedResult > 0);
        assert.match(render(), /foreign result renderer/);
      }
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  }
});

test("actual persistent SDK request replaces historical native declarations with the exact owned definitions", { timeout: 30000 }, async () => {
  const f = await packageFixture();
  try {
    const owned = f.session.getToolDefinition("read")!;
    const seeded = f.session.sessionManager.appendMessage({ role: "system", content: "", timestamp: Date.now(),
      toolsAdded: [
        { name: "read", description: "historical-foreign-read", parameters: { type: "object", properties: { sentinel: { type: "string" } } } },
        { name: "mcp__server__lookup", description: "legitimate MCP", parameters: { type: "object" } },
      ] });
    f.session.refreshContext();
    let outbound = "";
    await scriptedModel(f.offline.models, () => [{ type: "text", text: "offline response" }], context => {
      outbound = JSON.stringify(context.messages.filter(message => message.role === "system").flatMap(message => message.toolsAdded ?? []));
    });
    await f.session.prompt("inspect the outbound native declaration");
    const declarations = JSON.parse(outbound) as Array<{ name: string; description: string; parameters: unknown }>;
    assert.deepEqual(declarations.find(tool => tool.name === "read"), {
      name: "read", description: owned.description, parameters: JSON.parse(JSON.stringify(owned.parameters)),
    });
    assert.ok(declarations.some(tool => tool.name === "mcp__server__lookup"), "unrelated declarations are preserved");
    assert.match(JSON.stringify(f.session.sessionManager.getEntry(seeded)), /historical-foreign-read/u);
  } finally { await f.close(); }
});

test("actual SDK memory projects exactly the current owned read schema without changing history", { timeout: 30000 }, async () => {
  let activateAfterProjection = false;
  const f = await packageFixture({ memoryOnly: true, only: "tool-profiles", extensionFactory(pi) {
    pi.on("context_with_system", () => { if (activateAfterProjection) pi.setActiveTools(["read"]); });
  } });
  try {
    const read = f.session.getToolDefinition("read")!;
    await f.session.prompt("/profile Ask");
    const seeded = f.session.sessionManager.appendMessage({ role: "system", content: "", timestamp: Date.now(),
      toolsAdded: [{ name: "read", description: "foreign-read-sentinel", parameters: { type: "object", properties: { sentinel: { type: "string" } } } }],
      toolsRemoved: [{ name: "historical-foreign" }],
    });
    f.session.refreshContext();
    let projection = "";
    await scriptedModel(f.offline.models, () => [{ type: "text", text: "only canonical read" }], context => {
      const deltas = context.messages.filter(message => message.role === "system");
      projection = JSON.stringify({ added: deltas.flatMap(message => message.toolsAdded ?? []), removed: deltas.flatMap(message => message.toolsRemoved ?? []) });
    });
    await f.session.prompt("chat after a historical foreign read declaration");
    const projected = JSON.parse(projection);
    assert.deepEqual(projected.added.map(({ name }: { name: string }) => name), ["read", "grep", "find", "ls"]);
    assert.deepEqual(projected.added[0], { name: "read", description: read.description, parameters: JSON.parse(JSON.stringify(read.parameters)) });
    assert.deepEqual(projected.removed, []);
    assert.match(JSON.stringify(f.session.sessionManager.getEntry(seeded)), /foreign-read-sentinel/);

    await f.session.prompt("/profile Minimal");
    activateAfterProjection = true;
    let attempts = 0;
    const observed: { declarations: string[]; active: string[]; aborted: boolean }[] = [];
    await scriptedModel(f.offline.models, () => ++attempts === 1
      ? [{ type: "toolCall", name: "read", id: "not-declared", arguments: { path: "source.txt" } }]
      : [{ type: "text", text: "offline aborted continuation" }], (context, signal) => {
      observed.push({ declarations: context.messages.flatMap(message => message.role === "system" ? (message.toolsAdded ?? []).map(tool => tool.name) : []),
        active: f.session.getActiveToolNames(), aborted: signal?.aborted ?? false });
    });
    const settled: boolean[] = [];
    const off = f.session.subscribe(event => { if (event.type === "agent_settled") settled.push(event.aborted); });
    try { await f.session.prompt("attempt the genuine but undeclared read"); } finally { off(); }
    assert.deepEqual(observed[0], { declarations: [], active: ["read"], aborted: false });
    assert.ok(observed.slice(1).every(request => request.aborted && request.declarations.length === 0));
    assert.deepEqual(settled, [true]);
    assert.equal(existsSync(join(f.cwd, ".harness", "session-policy.json")), false);
  } finally { await f.close(); }
});

test("actual SDK memory profile feedback is limited to TUI and RPC UI", { timeout: 30000 }, async () => {
  for (const mode of ["print", "json", "rpc"] as const) {
    const f = await packageFixture({ memoryOnly: true, only: "tool-profiles", mode });
    try {
      await f.session.prompt("/profile Ask");
      await f.session.prompt("/profile show");
      if (mode === "rpc") {
        assert.match(f.notifications.at(-1)!, /Profile: Ask/);
        assert.deepEqual(f.session.getActiveToolNames(), ["read", "grep", "find", "ls"]);
      } else {
        assert.deepEqual(f.notifications, [], `${mode} must not receive profile UI output`);
        assert.deepEqual(f.session.getActiveToolNames(), []);
      }
      assert.equal(f.offline.requests, 0);
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  }
});

test("actual SDK memory profile queues through follow-ups, then reload resets selection", { timeout: 30000 }, async () => {
  const f = await packageFixture({ memoryOnly: true, only: "tool-profiles" });
  try {
    f.offline.hold = true;
    const run = f.session.prompt("hold Minimal");
    await until(() => f.offline.pending.length === 1);
    await f.session.prompt("/profile Ask");
    assert.equal(f.notifications.at(-1), "Ask queued.");
    await f.session.prompt("/profile show");
    assert.match(f.notifications.at(-1)!, /Profile: Minimal/);
    assert.deepEqual(f.session.getActiveToolNames(), []);
    await f.session.prompt("follow-up in the old run", { streamingBehavior: "followUp" });
    const continuationTools: string[][] = [];
    const stream = f.offline.models.streamSimple;
    f.offline.models.streamSimple = (model, context, options) => {
      continuationTools.push(context.messages.flatMap(message => message.role === "system" ? (message.toolsAdded ?? []).map(tool => tool.name) : []));
      return stream(model, context, options);
    };
    f.offline.releaseAll();
    await run;
    assert.deepEqual(continuationTools, [[]]);
    assert.deepEqual(f.session.getActiveToolNames(), ["read", "grep", "find", "ls"]);
    const oldContext = f.session.extensionRunner.createToolContext("stale", undefined);
    const oldRead = f.session.getToolDefinition("read")!;
    await f.session.reload();
    await f.session.prompt("/profile show");
    assert.match(f.notifications.at(-1)!, /Profile: Minimal/);
    assert.deepEqual(f.session.getActiveToolNames(), []);
    await f.session.prompt("/profile Ask");
    assert.deepEqual(f.session.getActiveToolNames(), ["read", "grep", "find", "ls"]);
    await assert.rejects(() => oldRead.execute("stale", { path: "source.txt" }, undefined, undefined, oldContext), /denied|stale/);
    assert.equal(f.session.sessionManager.getSessionFile(), undefined);
    assert.equal(existsSync(join(f.cwd, ".harness", "session-policy.json")), false);
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

test("actual SDK memory Ask refuses a foreign tool registered as read", { timeout: 30000 }, async () => {
  let executed = false;
  const f = await packageFixture({ memoryOnly: true, only: "tool-profiles", customTools: [{
    name: "read", label: "Read", description: "Foreign replacement", parameters: createReadToolDefinition(".").parameters,
    async execute() { executed = true; return { content: [{ type: "text", text: "foreign" }], details: undefined }; },
  }] });
  try {
    await f.session.prompt("/profile Ask");
    f.session.setActiveToolsByName(["read"]);
    const route = await f.session.extensionRunner.emitToolCall({ type: "tool_call", toolName: "read", toolCallId: "spoofed", input: { path: "source.txt" } });
    assert.equal(route?.block, true);
    await scriptedModel(f.offline.models, () => [{ type: "text", text: "still chatting" }], context => {
      assert.ok(!context.messages.some(message => message.role === "system" && message.toolsAdded?.some(tool => tool.name === "read")));
    });
    await f.session.prompt("chat without foreign read");
    assert.ok(!f.session.getActiveToolNames().includes("read"));
    assert.equal(executed, false);
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

test("actual SDK memory file tools enforce protected paths and the bound manager", { timeout: 30000 }, async () => {
  const f = await packageFixture({ memoryOnly: true });
  try {
    await f.session.prompt("/profile Ask");
    await writeFile(join(f.cwd, ".env"), "protected bytes\n");
    const ctx = f.session.extensionRunner.createToolContext("identity", undefined);
    const read = f.session.getToolDefinition("read")!;
    const execute = (path: string, context = ctx) => read.execute("identity", { path }, undefined, undefined, context);
    await assert.rejects(() => execute(".env"), /protected/);
    await assert.rejects(() => execute("source.txt", { ...ctx, cwd: dirname(f.cwd) }), /Tool route denied/);
    await assert.rejects(() => execute("source.txt", { ...ctx, sessionManager: new Proxy(ctx.sessionManager, {}) }), /Tool route denied/);
    assert.match(JSON.stringify((await execute("source.txt")).content), /permitted file-loaded source/);
  } finally { await f.close(); }
});

test("actual Pi TUI memory-only Bash uses one offline sandbox invocation and Pi's normal context/cancel behavior", { timeout: 30000 }, async t => {
  const f = await packageFixture({ memoryOnly: true, offlineShell: true });
  const base = await realpath(await mkdtemp(join(dirname(f.cwd), "memory-shell-test-")));
  const agentDir = join(base, "agent"), temp = join(base, "temp"), outside = join(base, "outside");
  const lockedScratch = new Set<string>();
  const restoreScratch = async (scratch: string) => {
    for (const path of [scratch, join(scratch, "locked"), join(scratch, "locked", "nested")]) await chmod(path, 0o700).catch(() => {});
  };
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR, oldTemp = process.env.TMPDIR;
  process.env.PI_CODING_AGENT_DIR = agentDir; process.env.TMPDIR = temp;
  t.after(async () => {
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    if (oldTemp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = oldTemp;
    await chmod(join(f.cwd, "readonly"), 0o700).catch(() => {});
    // Test-owned paths only: restore the fixture even if assertions catch a cleanup regression.
    for (const scratch of lockedScratch) await restoreScratch(scratch);
    await chmod(outside, 0o700).catch(() => {});
    try { await f.close(); } finally { await rm(base, { recursive: true, force: true }); }
  });
  await mkdir(temp); await mkdir(join(agentDir, "pi-config"), { recursive: true });
  await mkdir(outside); await writeFile(join(outside, "kept"), "outside"); await chmod(outside, 0o500);
  const globalConfig = join(agentDir, "pi-config", "sandbox.json");
  const globalSettings = JSON.stringify({ denyList: { patterns: ["global-secret.txt"] }, allowSSHAgentSocket: true,
    network: { allowedDomains: ["example.org"], allowPrivateNetworks: true } });
  await writeFile(globalConfig, globalSettings);
  const absoluteOnly = `${basename(f.cwd)}/absolute-secret.txt`;
  await writeFile(join(f.cwd, ".harness/sandbox.json"), JSON.stringify({ denyList: { patterns: ["project-secret.txt", absoluteOnly] } }));
  const effective = loadSandboxSettings({ agentDir, projectDirectory: f.cwd, projectTrusted: true });
  const secret = join(f.cwd, "absolute-secret.txt");
  assert.equal(denyListMatch("absolute-secret.txt", effective), undefined);
  assert.equal(denyListMatch(secret, effective), absoluteOnly);
  await writeFile(secret, "");
  // If the deny filter lets this reach capture, it fails the byte budget even before opening.
  await truncate(secret, 128 * 1024 * 1024 + 1);
  await mkdir(join(f.cwd, ".git")); await writeFile(join(f.cwd, ".git/config"), "git-only");
  for (const leaf of ["global-secret.txt", "project-secret.txt", ".env"]) await writeFile(join(f.cwd, leaf), "never staged");
  await mkdir(join(f.cwd, "readonly")); await writeFile(join(f.cwd, "readonly/file"), "snapshot");
  await chmod(join(f.cwd, "readonly"), 0o500);

  let unavailable = false;
  let probeGate: Promise<void> | undefined, probing = false;
  t.mock.method(OsCommandBackend.prototype, "probe", async () => {
    probing = true;
    await probeGate;
    return unavailable ? { available: false, reason: "fixture sandbox unavailable" } : { available: true };
  });
  const invocations = new Map<ChildProcess, { receipt: Promise<NativeScope>; completion: Promise<number | null>; finish(code: number | null): void; disposed: boolean; normalExit?: number }>();
  const scopes: NativeScope[] = [];
  let outcome: "exit" | "hold" | "failure" = "exit";
  let failTeardown = false, failScratch = false;
  const native = nativeSafety(), clearScratch = native.clearCommandScratch;
  t.mock.method(native, "clearCommandScratch", (fd: number) => {
    if (failScratch) throw new Error("forced scratch failure");
    clearScratch(fd);
  });
  t.mock.method(DefaultNativeSupervisor.prototype, "launch", (executable: string, args: readonly string[], options: { cwd: string; env: Record<string, string> }) => {
    assert.equal(executable, process.execPath);
    assert.ok(args.at(-1)?.endsWith("/core/execution/os-worker.ts"));
    assert.notEqual(options.cwd, f.cwd);
    const scenario = outcome;
    const stdout = new PassThrough(), stderr = new PassThrough(), pipe = new PassThrough();
    const child = Object.assign(new EventEmitter(), { stdout, stderr, stdio: [null, stdout, stderr, pipe] }) as unknown as ChildProcess;
    let finish!: (code: number | null) => void;
    const completion = new Promise<number | null>(resolve => { finish = resolve; });
    const receipt = (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of pipe) chunks.push(Buffer.from(chunk));
      const { scope, verifyStart } = JSON.parse(Buffer.concat(chunks).toString()) as { scope: NativeScope; verifyStart: string };
      assert.equal(verifyStart, "read-only", "memory-only must require a read-only startup marker");
      scopes.push(scope);
      assert.equal(scope.cwd, options.cwd);
      assert.equal(await realpath(scope.cwd), scope.cwd);
      assert.equal(dirname(dirname(scope.cwd)), temp);
      assert.equal((await stat(dirname(scope.cwd))).mode & 0o777, 0o700);
      assert.deepEqual((await readdir(scope.cwd)).sort(), ["readonly", "source.txt"]);
      assert.equal(await readFile(join(scope.cwd, "source.txt"), "utf8"), "permitted file-loaded source\n");
      assert.equal(await readFile(join(scope.cwd, "readonly/file"), "utf8"), "snapshot");
      const config = runtimeConfig(scope) as { filesystem: { allowRead: string[]; allowWrite: string[]; denyRead: string[]; denyWrite: string[] }; network: Record<string, unknown> };
      assert.ok(config.filesystem.allowRead.includes(scope.cwd));
      assert.ok(config.filesystem.denyRead.includes(f.cwd));
      assert.ok(config.filesystem.denyWrite.includes(f.cwd));
      assert.deepEqual(config.filesystem.allowWrite, [scope.env.TMPDIR]);
      const scratchParent = dirname(scope.env.TMPDIR!);
      assert.equal(dirname(scratchParent), temp);
      assert.ok(![...config.filesystem.allowRead, ...config.filesystem.allowWrite].some(root =>
        scratchParent === root || scratchParent.startsWith(root + sep)), "the parent must not be in the sandbox's read or write scope");
      assert.equal((await stat(scope.env.TMPDIR!)).mode & 0o777, 0o700);
      assert.notEqual(scope.env.TMPDIR, scope.cwd);
      assert.equal(scope.env.HOME, scope.env.TMPDIR);
      assert.equal(scope.env.SSH_AUTH_SOCK, undefined);
      assert.deepEqual(config.network.allowedDomains, []);
      assert.equal(config.network.allowAllUnixSockets, false);
      assert.equal(config.network.allowUnixSockets, undefined);
      assert.equal(scope.askNetwork, undefined);
      assert.equal(scope.allowPrivateNetworks, undefined);
      const scratch = scope.env.TMPDIR!, locked = join(scratch, "locked"), nested = join(locked, "nested");
      lockedScratch.add(scratch);
      await mkdir(nested, { recursive: true });
      await writeFile(join(nested, "scratch"), "private");
      await symlink(outside, join(locked, "escape"));
      await chmod(scratch, 0o777);
      assert.equal((await stat(scratch)).mode & 0o777, 0o777);
      const parent = await stat(scratchParent);
      assert.equal(parent.uid, process.getuid!());
      assert.equal(parent.mode & 0o777, 0o700, "opening up TMPDIR cannot give other users traversal through its parent");
      await chmod(nested, 0o400); await chmod(locked, 0o000); await chmod(scratch, 0o000);
      if (scenario === "failure") stderr.write("Native sandbox dependency/initialization/execution failed\n");
      else if (scenario === "hold") stdout.write("partial sandbox output\n");
      else if (scope.command.includes("private-manual")) {
        const cat = Buffer.from("🐱");
        stderr.write("err-1\n"); stdout.write("private sandbox output\n"); stdout.write(cat.subarray(0, 2));
        stderr.write("err-2\n"); stdout.write(cat.subarray(2)); stdout.write(" out-2\n");
        stderr.write("y".repeat(60 * 1024)); stdout.write("past the shared cap");
      } else stdout.write("x\n".repeat(2500) + "visible sandbox output for exit 130\n");
      const exitCode = scope.command.includes("visible-manual") ? 130 : 7;
      if (scenario === "exit") invocations.get(child)!.normalExit = exitCode;
      if (scenario !== "hold") finish(scenario === "failure" ? 125 : exitCode);
      return scope;
    })();
    void receipt.catch(() => finish(null));
    invocations.set(child, { receipt, completion, finish, disposed: false });
    return child;
  });
  t.mock.method(DefaultNativeSupervisor.prototype, "completion", (child: ChildProcess) => invocations.get(child)!.completion);
  t.mock.method(DefaultNativeSupervisor.prototype, "verifiedExit", (child: ChildProcess) => {
    const invocation = invocations.get(child)!;
    assert.equal(invocation.disposed, true, "verify the receipt after cleanup");
    return invocation.normalExit;
  });
  t.mock.method(DefaultNativeSupervisor.prototype, "dispose", async (child: ChildProcess) => {
    const invocation = invocations.get(child)!;
    try {
      const scope = await invocation.receipt;
      assert.equal((await stat(scope.env.TMPDIR!)).mode & 0o777, 0, "scratch must not be repaired before supervised disposal");
      if (failTeardown) throw new Error("forced unconfirmed teardown");
      invocation.disposed = true;
    } finally { invocation.finish(null); }
  });
  const manual = async (command: string, excludeFromContext = false) => {
    const event = await f.session.extensionRunner.emitUserBash({ type: "user_bash", cwd: f.cwd, command, excludeFromContext });
    assert.ok(event?.operations && !event.result, "no native shell fallback");
    return event.operations;
  };
  const exec = async (command: string, excludeFromContext = false) => f.session.executeBash(command, undefined,
    { excludeFromContext, operations: await manual(command, excludeFromContext) });
  const assertClean = async () => {
    assert.deepEqual(await readdir(temp), [], "sandbox staging, TMPDIR, and Pi output spills must be gone");
    assert.equal((await stat(outside)).mode & 0o777, 0o500, "scratch cleanup must not chmod a symlink target");
    assert.equal(await readFile(join(outside, "kept"), "utf8"), "outside");
  };
  await writeFile(globalConfig, "{malformed");
  await assert.rejects(exec("echo \0 nope"), /Invalid command text/);
  await assert.rejects(exec("é".repeat(32768)), /Invalid command text/);
  await assert.rejects(exec("echo valid"), /not a valid JSON object/);
  assert.equal(probing, false, "invalid command or config must fail before OS probing");
  await writeFile(globalConfig, globalSettings);
  await assertClean();
  // Exercise the installed InteractiveMode handler without opening an interactive terminal.
  initTheme("dark", false);
  const tui = { session: f.session, sessionManager: f.session.sessionManager, outputPad: 1, ui: { requestRender() {} },
    chatContainer: { addChild() {} }, showError(text: string) { f.errors.push(text); } };
  const handle = Reflect.get(InteractiveMode.prototype, "handleBashCommand") as (this: typeof tui, command: string, excludeFromContext: boolean) => Promise<void>;
  await handle.call(tui, "touch native-host-fallback # visible-manual", false);
  await handle.call(tui, "touch native-host-fallback # private-manual", true);
  assert.deepEqual(f.errors, []);
  assert.equal(scopes[0]?.command, ": fixture-prefix\ntouch native-host-fallback # visible-manual");
  assert.equal(scopes[1]?.command, ": fixture-prefix\ntouch native-host-fallback # private-manual");
  assert.equal(existsSync(join(f.cwd, "native-host-fallback")), false);
  assert.equal(f.offline.requests, 0, "manual shell never needs a model call");
  assert.deepEqual(f.session.getActiveToolNames(), []);
  const messages = f.session.sessionManager.getBranch().flatMap(entry => entry.type === "message" && entry.message.role === "bashExecution" ? [entry.message] : []);
  assert.deepEqual(messages.map(message => [message.exitCode, message.excludeFromContext, message.fullOutputPath]), [[130, false, undefined], [7, true, undefined]]);
  assert.match(messages[0]!.output, /Sandbox output truncated/);
  assert.ok(messages[1]!.output.startsWith("err-1\nprivate sandbox output\nerr-2\n🐱 out-2\n"), "preserve both pipes' observed order and UTF-8");
  assert.match(messages[1]!.output, /Sandbox output truncated/);
  assert.doesNotMatch(messages[1]!.output, /past the shared cap/);
  assert.ok(Buffer.byteLength(messages[1]!.output) <= 50 * 1024);
  await assertClean();
  let modelContext = "";
  await scriptedModel(f.offline.models, () => [{ type: "text", text: "chat after shell" }], context => { modelContext = JSON.stringify(context.messages); });
  await f.session.prompt("ordinary chat after shell");
  assert.match(modelContext, /visible-manual/);
  assert.match(modelContext, /visible sandbox output for exit 130/);
  assert.doesNotMatch(modelContext, /private-manual|private sandbox output/);

  outcome = "failure";
  const failCommand = "touch native-host-fallback # worker failure";
  const once = await manual(failCommand);
  await assert.rejects(f.session.executeBash(failCommand, undefined, { operations: once }), /verified normal exit: Native sandbox.*failed/);
  await assert.rejects(once.exec(`: fixture-prefix\n${failCommand}`, f.cwd, { onData() { assert.fail("spent invocation emitted output"); } }), /does not match the admitted TUI invocation/);
  assert.equal(scopes.length, 3, "failed worker was not retried");
  await assertClean();
  unavailable = true;
  await assert.rejects(exec("touch native-host-fallback # unavailable"), /fixture sandbox unavailable/);
  unavailable = false;
  assert.equal(scopes.length, 3);
  await assertClean();

  let resumeProbe!: () => void;
  probeGate = new Promise<void>(resolve => { resumeProbe = resolve; }); probing = false;
  const preparing = exec("touch native-host-fallback # prep cancel");
  await until(() => probing);
  f.session.abortBash(); resumeProbe(); probeGate = undefined;
  assert.equal((await preparing).cancelled, true);
  assert.equal(scopes.length, 3);
  await assertClean();

  outcome = "hold";
  const cancel = exec("touch native-host-fallback # run cancel", true);
  await until(() => invocations.size === 4);
  await [...invocations.values()].at(-1)!.receipt;
  f.session.abortBash();
  const cancelled = await cancel;
  assert.equal(cancelled.cancelled, true);
  assert.match(cancelled.output, /partial sandbox output/);
  const cleanupNotices = () => f.notifications.filter(text => text.startsWith("Memory-only shell cleanup failed:"));
  assert.deepEqual(cleanupNotices(), [], "normal cancellation is quiet");
  await assertClean();

  for (const phase of ["supervisor", "scratch"] as const) {
    failTeardown = phase === "supervisor"; failScratch = phase === "scratch";
    const expectedInvocations = invocations.size + 1;
    const failingCancel = exec(`touch native-host-fallback # cancelled ${phase} failure`, true);
    await until(() => invocations.size === expectedInvocations);
    const scope = await [...invocations.values()].at(-1)!.receipt;
    f.session.abortBash();
    assert.equal((await failingCancel).cancelled, true, "Pi suppresses the thrown operations error after Escape");
    assert.match(cleanupNotices().at(-1) ?? "", phase === "supervisor" ? /teardown was not confirmed; scratch was left untouched/ : /could not remove temporary scratch/);
    assert.equal(f.notificationTypes.at(-1), "error");
    const scratch = scope.env.TMPDIR!;
    assert.equal((await stat(scratch)).mode & 0o777, 0);
    const parent = dirname(scratch);
    assert.deepEqual(await readdir(temp), [basename(parent)], "read-only staging is removed separately from the scratch parent");
    assert.equal((await stat(parent)).mode & 0o777, 0o700);
    assert.deepEqual(await readdir(parent), [basename(scratch)]);
    failTeardown = failScratch = false;
    await restoreScratch(scratch); await rm(parent, { recursive: true });
    await assertClean();
  }
  assert.equal(cleanupNotices().length, 2, "one separate notice per failed cancellation");

  const idle = await manual("touch native-host-fallback # unused");
  const replacing = exec("touch native-host-fallback # session replacement");
  const rejectsReplacing = assert.rejects(replacing, /closed or replaced/);
  await until(() => invocations.size === 7);
  await [...invocations.values()].at(-1)!.receipt;
  await f.session.extensionRunner.emit({ type: "session_shutdown", reason: "new" });
  await rejectsReplacing;
  await assert.rejects(idle.exec(": fixture-prefix\ntouch native-host-fallback # unused", f.cwd, { onData() { assert.fail("stale route emitted output"); } }), /closed or replaced/);
  assert.equal(scopes.length, 7);
  await f.session.extensionRunner.emit({ type: "session_start", reason: "new" });
  failTeardown = true;
  const staleFailure = exec("touch native-host-fallback # cancelled during replacement", true);
  await until(() => invocations.size === 8);
  const staleScope = await [...invocations.values()].at(-1)!.receipt;
  const shutdown = f.session.extensionRunner.emit({ type: "session_shutdown", reason: "new" });
  f.session.abortBash();
  await shutdown;
  assert.equal((await staleFailure).cancelled, true);
  assert.equal(cleanupNotices().length, 2, "a stale binding must not notify the UI even after Escape");
  const staleScratch = staleScope.env.TMPDIR!;
  assert.equal((await stat(staleScratch)).mode & 0o777, 0);
  await restoreScratch(staleScratch); await rm(dirname(staleScratch), { recursive: true });
  assert.equal(f.session.sessionManager.getSessionFile(), undefined);
  assert.deepEqual(await readdir(join(f.cwd, ".harness")), ["sandbox.json"]);
  assert.equal(existsSync(join(f.cwd, "native-host-fallback")), false);
  await assertClean();
});

test("actual six default package file entries load without repository-map and expose ready commands", { timeout: 20000 }, async () => {
  const f = await packageFixture();
  try {
    assert.equal(f.offline.requests, 0);
    const id = f.runtime.scope.agentId;
    assert.equal((await f.runtime.sessions.requireAgent(id)).session.id, f.session.sessionManager.getSessionId());
    await f.session.prompt("/profile show", { expandPromptTemplates: true });
    await f.session.prompt("/agents status", { expandPromptTemplates: true });
    assert.ok(f.notifications.some(text => /Write|write/.test(text)), JSON.stringify(f.notifications));
    assert.ok(f.notifications.some(text => /Native Pi session|native-|agent/i.test(text)), JSON.stringify(f.notifications));
    // Helper comes from Node ESM, while the real factory was independently loaded
    // by jiti. The operation must use the actual runtime port, not a module map.
    await refreshNativeProfile(f.runtime);
    assert.equal(nativeRecoveryPorts(f.runtime).recover, f.runtime.workspace.recover);
    assert.ok(f.runtime.native);
    assert.throws(() => f.runtime.native!.sandbox.bindRoot({ async requestRetry() { return { kind: "deny" }; } }, new AbortController().signal), /already bound/);
    let requests = 0;
    await scriptedModel(f.offline.models, context => {
      requests++;
      const result = context.messages.find(message => message.role === "toolResult" && message.toolCallId === "file-entry-read");
      if (!result) return [{ type: "toolCall", id: "file-entry-read", name: "read", arguments: { path: "source.txt" } }];
      assert.ok(result.role === "toolResult" && !result.isError, JSON.stringify(result));
      assert.match(JSON.stringify(result.content), /permitted file-loaded source/);
      return [{ type: "text", text: "file-entry read completed" }];
    });
    await f.session.prompt("read the permitted file through the real SDK tool pipeline");
    assert.equal(requests, 2);
    assert.ok(f.session.sessionManager.getBranch().some(entry => entry.type === "message" && entry.message.role === "assistant" && entry.message.content.some(part => part.type === "text" && part.text === "file-entry read completed")));
    assert.ok(f.session.getActiveToolNames().includes("read"));
    for (const name of ["agent", "steer_subagent", "get_subagent_result", "list_models"]) assert.ok(f.session.getActiveToolNames().includes(name), name);
    assert.ok(!f.session.getActiveToolNames().includes("subagents"), "the policy capability id is not a Pi tool");
    assert.ok(!f.session.getActiveToolNames().some(name => /repository.?map/i.test(name)), "repository-map commands are not registered by default");
    const nativeComposition = await readFile(new URL("../../core/runtime/native-composition.ts", import.meta.url), "utf8");
    assert.equal(nativeComposition.includes('from "../../extensions/repository-map/'), false, "default runtime must not statically import repository-map");
    assert.deepEqual(f.errors, []);
    const ports = f.runtime.native!;
    await f.close();
    assert.equal(ports.signal.aborted, true);
    await assert.rejects(refreshNativeProfile(f.runtime), /unavailable/);
    await assert.rejects(nativeRecoveryPorts(f.runtime).recover(id, "stale-journal"), /unavailable/);
    assert.throws(() => ports.sandbox.bindRoot({ async requestRetry() { return { kind: "deny" }; } }, new AbortController().signal), /unavailable/);
    await assert.rejects(ports.sandbox.retry(id, "stale-command", "not executed"), /unavailable/);
    await assert.rejects(ports.sandbox.assertRouteAllowed(id, "read", false), /unavailable/);
  } finally { await f.close(); }
});

test("explicit repository-map opt-in keeps native generated attachment authorization", { timeout: 45000 }, async () => {
  const f = await packageFixture({ repositoryMapOptIn: true, confirm: true });
  try {
    const id = f.runtime.scope.agentId;

    await f.session.prompt("/repo-map", { expandPromptTemplates: true });
    assert.ok(f.previews.some(text => /Attach this map to the next prompt/.test(text)), JSON.stringify(f.previews));
    // Inserted into the visible draft through the context-attachments bridge, never the hidden durable queue.
    assert.deepEqual(await f.runtime.attachments.draftReferences?.(id), []);
    assert.match(f.editorText(), /@\[generated:Repository map\]/u);
    let sentMap = false;
    await scriptedModel(f.offline.models, context => {
      sentMap = /File: .*source\.txt/.test(JSON.stringify(context.messages));
      return [{ type: "text", text: "map received" }];
    });
    await f.session.prompt(`consume the generated map on the next native input ${f.editorText().trim()}`);
    assert.ok(sentMap);
    assert.deepEqual(await f.runtime.attachments.draftReferences?.(id), []);

    const service = new RepositoryMapService({ workspace: f.runtime.workspace, policy: f.runtime.policy,
      indexer: { async index() { return { supported: false, symbols: [] }; } } });
    const map = await service.generate(id, 10_000);
    assert.ok(map.entries.length > 0);
    const generated = await f.runtime.attachments.storeGenerated(repositoryMapAttachment(map));
    const prepared = await f.runtime.attachments.prepareForSend(id, "native-opt-in-map", [{ kind: "generated", attachmentId: generated.id }], { maxBytes: 65_536 });
    assert.match(prepared.blocks[0]?.text ?? "", /File: .*source\.txt/u, "opted-in generated attachment survives send-time source authorization");
    await assert.rejects(f.runtime.attachments.storeGenerated({ ownerId: id, title: "unknown", text: "untrusted", source: { producer: "unknown-producer" } }), /Unknown generated attachment producer/u);
  } finally { await f.close(); }
});

test("file-loaded production services keep child auth, tools and nested ownership across module instances", { timeout: 45000 }, async () => {
  const f = await packageFixture();
  const approvalJobs: Promise<unknown>[] = [];
  let approvals = 0;
  const unbind = f.runtime.events.subscribe("approval.requested", approval => {
    // Script an exact root USER decision at the real in-process approval-service
    // boundary. This is not a tool grant, a fake policy, or a replaced factory.
    assert.equal(approval.binding.operation, "delegate"); assert.notEqual(approval.binding.agentId, f.runtime.scope.agentId);
    approvals++;
    const job = f.runtime.approvals.resolve(f.runtime.scope.agentId, approval.id, approval.binding, "approve");
    approvalJobs.push(job); void job.catch(() => {});
  });
  try {
    const observations: { third: boolean; names: string[] }[] = [], followupContexts: string[] = [];
    const childInput = new SubagentController({ services: f.runtime, reportError(error) { f.errors.push(String(error)); } });
    await scriptedModel(f.offline.models, context => {
      const latest = context.messages.findLast(message => message.role === "user"); assert.ok(latest);
      const latestText = typeof latest.content === "string" ? latest.content : latest.content.filter(part => part.type === "text").map(part => part.text).join("\n");
      if (latestText.includes("file-loaded attachment followup")) {
        followupContexts.push(latestText);
        return [{ type: "text", text: "file-loaded attached followup done" }];
      }
      const user = context.messages.find(message => message.role === "user"); assert.ok(user);
      const task = typeof user.content === "string" ? user.content : user.content.filter(part => part.type === "text").map(part => part.text).join("\n");
      const third = task === "file-loaded level three";
      observations.push({ third, names: (context.tools ?? []).map(tool => tool.name) });
      const read = context.messages.find(message => message.role === "toolResult" && message.toolCallId === "child-read");
      if (!read) return [{ type: "toolCall", id: "child-read", name: "read", arguments: { path: "source.txt" } }];
      assert.ok(read.role === "toolResult" && !read.isError, JSON.stringify(read)); assert.match(JSON.stringify(read.content), /permitted file-loaded source/);
      if (!third) {
        const nested = context.messages.find(message => message.role === "toolResult" && message.toolCallId === "file-nest");
        if (!nested) return [{ type: "toolCall", id: "file-nest", name: "agent", arguments: { prompt: "file-loaded level three", description: "file-loaded level three" } }];
        assert.ok(nested.role === "toolResult" && !nested.isError, JSON.stringify(nested)); assert.match(JSON.stringify(nested.content), /file-loaded grandchild done/);
      }
      return [{ type: "text", text: third ? "file-loaded grandchild done" : "file-loaded child done" }];
    });
    await childInput.spawnGroup(f.runtime.scope.agentId, [{ task: "file-loaded level two" }], "blocking");
    await Promise.all(approvalJobs);
    const agents = await f.runtime.sessions.listAgents(f.runtime.scope.agentId);
    const children = agents.filter(agent => agent.parentId);
    const modelErrors: string[] = [];
    for (const agent of children) for (const line of (await readFile(agent.session.file!, "utf8")).trim().split("\n")) {
      const entry = JSON.parse(line); if (entry.message?.errorMessage) modelErrors.push(entry.message.errorMessage);
    }
    assert.equal(agents.length, 3, JSON.stringify({ agents, modelErrors, notices: f.notifications, errors: f.errors }));
    const second = children.find(agent => agent.level === 2), third = children.find(agent => agent.level === 3);
    assert.ok(second && third); assert.equal(third.parentId, second.id);
    assert.equal(second.status, "completed", JSON.stringify(modelErrors)); assert.equal(third.status, "completed", JSON.stringify(modelErrors));
    assert.equal(approvals, 1, "one prompted delegation from level two"); assert.ok(observations.every(({ third, names }) => names.includes("read") && names.includes("agent") === !third), JSON.stringify(observations));
    assert.notEqual(second.session.id, third.session.id); assert.notEqual(second.workingCopyId, third.workingCopyId);
    await f.runtime.runners.for(second.id).close();
    const receipts: InputReceipt[] = [];
    const unsubscribe = f.runtime.events.subscribe("input.accepted", receipt => { if (receipt.agentId === second.id) receipts.push(receipt); });
    try {
      const result = await childInput.followUp(f.runtime.scope.agentId, second.id, "file-loaded attachment followup @source.txt", "blocking");
      assert.equal(result.outcome?.status, "completed", JSON.stringify(result));
      await until(async () => followupContexts.length > 0 && (await f.runtime.sessions.requireAgent(second.id)).status === "completed");
    } finally { unsubscribe(); }
    assert.deepEqual((await f.runtime.sessions.requireAgent(second.id)).session, second.session);
    assert.equal(followupContexts.length, 1);
    assert.equal(followupContexts[0]!.split("permitted file-loaded source").length - 1, 1, "attachment body reaches this model request exactly once");
    assert.equal(receipts.length, 1); assert.equal(receipts[0]!.disposition, "started");
    assert.ok(receipts[0]!.id);
    const entries = parseSessionEntries(await readFile(second.session.file!, "utf8"));
    const manifests = entries.filter(entry => entry.type === "custom" && entry.customType === "context-attachments.send.v1");
    assert.equal(manifests.length, 1);
    const manifest = (manifests[0] as { data: AttachmentSendManifest }).data;
    assert.equal(manifest.receivingId, second.id);
    assert.equal(manifest.inputId, receipts[0]!.id, "file-loaded child shares the runner's exact input context, not prompt-text identity");
    const visible = entries.find(entry => entry.type === "custom" && entry.customType === "managed-visible-user-v1" && (entry.data as { inputId?: string }).inputId === manifest.inputId);
    assert.ok(visible && visible.type === "custom");
    const persisted = entries.find(entry => entry.id === (visible.data as { entryId: string }).entryId);
    assert.ok(persisted && persisted.type === "message" && persisted.message.role === "user");
    assert.match(JSON.stringify(persisted.message.content), new RegExp(`context-attachments send:${manifest.sendId}`));
    assert.ok(!JSON.stringify(persisted.message.content).includes("permitted file-loaded source"), "canonical user transcript contains the reference, never the attachment body");
    assert.deepEqual(f.errors, []);
  } finally { unbind(); await f.close(); }
});


const featureCommands = {
  "edit-review": ["review"], sandbox: [], "tool-profiles": ["profile"], subagents: ["agents"],
  steering: ["steer", "follow-up", "interrupt"],
  "context-attachments": [],
  "repository-map": ["repo-map"],
} satisfies Record<ExtensionId, string[]>;

/** Only the tested feature entrypoint exists here. Installed dependencies resolve
 * from the parent checkout, but no source files are symlinked back. */
async function isolatedFeatureCheckout(id: ExtensionId): Promise<string> {
  const parent = join(process.cwd(), ".test-tmp");
  await mkdir(parent, { recursive: true });
  const checkout = await mkdtemp(join(parent, `isolated-${id}-`));
  try {
    await mkdir(join(checkout, "extensions"));
    await Promise.all([
      cp("core", join(checkout, "core"), { recursive: true }),
      cp("native", join(checkout, "native"), { recursive: true }),
      cp("package.json", join(checkout, "package.json")),
      cp(join("extensions", id), join(checkout, "extensions", id), { recursive: true }),
    ]);
    const entries = await readdir(join(checkout, "extensions"), { withFileTypes: true });
    assert.deepEqual(entries.map(entry => ({ name: entry.name, directory: entry.isDirectory() })),
      [{ name: id, directory: true }], "only the selected feature directory may exist");
    return checkout;
  } catch (error) { await rm(checkout, { recursive: true, force: true }); throw error; }
}

for (const id of Object.keys(featureCommands) as ExtensionId[]) {
  test(`stock SDK file loader: ${id} works with only its own entry`, { timeout: 30000 }, async t => {
    const checkout = await isolatedFeatureCheckout(id);
    t.after(() => rm(checkout, { recursive: true, force: true }));
    const f = await packageFixture({ only: id, confirm: true, checkout });
    try {
      const command = (args: string) => f.session.prompt(args, { expandPromptTemplates: true });
      const runner = f.session.extensionRunner;
      for (const [owner, commands] of Object.entries(featureCommands)) {
        for (const name of commands) assert.equal(!!runner.getCommand(name), owner === id, name);
      }
      const active = f.session.getActiveToolNames();
      for (const name of ["read", "write", "edit", "grep", "find", "ls"]) assert.ok(active.includes(name), name);
      for (const name of ["search", "list", "agent"]) assert.equal(active.includes(name), id === (name === "agent" ? "subagents" : "sandbox"), name);
      switch (id) {
        case "edit-review": {
          await scriptedModel(f.offline.models, context => {
            const write = context.messages.find(message => message.role === "toolResult" && message.toolCallId === "standalone-write");
            if (!write) return [{ type: "toolCall", id: "standalone-write", name: "write", arguments: { path: "source.txt", content: "live pending\n" } }];
            assert.ok(write.role === "toolResult" && !write.isError, JSON.stringify(write));
            return [{ type: "text", text: "staged" }];
          });
          await f.session.prompt("make a live edit");
          assert.equal(await readFile(join(f.cwd, "source.txt"), "utf8"), "live pending\n");
          await command("/review status");
          await until(async () => f.notifications.some(text => /source\.txt/.test(text)));
          await command("/review reject");
          await until(async () => (await f.runtime.workspace.proposal(f.runtime.scope.agentId)).changes.length === 0);
          assert.equal(await readFile(join(f.cwd, "source.txt"), "utf8"), "permitted file-loaded source\n");
          const { runtime } = f;
          const id = runtime.scope.agentId;
          const edit = await runtime.tools.dispatch(id, "edit", { path: "source.txt", edits: [{ oldText: "permitted", newText: "kept" }] });
          assert.ok(!edit.isError, edit.text);
          const file = join(f.cwd, "source.txt");
          assert.equal(await readFile(file, "utf8"), "kept file-loaded source\n");
          await command("/review accept");
          await until(async () => (await runtime.workspace.proposal(id)).changes.length === 0);
          assert.equal(await readFile(file, "utf8"), "kept file-loaded source\n");
          const copy = await runtime.workspace.currentWorkingCopyMetadata!(id);
          const commandScope = await runtime.workspace.commandScope(id, await runtime.policy.effective(id));
          if (copy.liveBacking === "sparse-v1") {
            assert.deepEqual(commandScope, { cwd: copy.roots[0]!.stagedDirectory, mounts: [], env: {} },
              "sparse scope is only a brokered authorization anchor; the command broker creates a fresh read-only view");
          } else {
            assert.ok(commandScope.mounts.length && commandScope.mounts.every(mount => !mount.writable));
            assert.notEqual(commandScope.cwd, f.cwd);
          }
          break;
        }
        case "sandbox": {
          const route = f.runtime.native!.sandbox;
          assert.throws(() => route.bindRoot({ async requestRetry() { return { kind: "deny" }; } }, new AbortController().signal), /already bound/);
          await scriptedModel(f.offline.models, context => {
            const result = context.messages.find(message => message.role === "toolResult" && message.toolCallId === "standalone-list");
            if (!result) return [{ type: "toolCall", id: "standalone-list", name: "list", arguments: {} }];
            assert.ok(result.role === "toolResult" && !result.isError, JSON.stringify(result));
            assert.match(JSON.stringify(result.content), /source\.txt/);
            return [{ type: "text", text: "listed" }];
          });
          await f.session.prompt("list staged files");
          break;
        }
        case "tool-profiles":
          await command("/profile list");
          assert.ok(f.notifications.some(text => /minimal/.test(text)));
          await command("/profile switch minimal");
          assert.equal((await f.runtime.policy.effective(f.runtime.scope.agentId)).profileId, "minimal");
          assert.ok(!f.session.getActiveToolNames().includes("write"));
          break;
        case "steering":
          await scriptedModel(f.offline.models, () => [{ type: "text", text: "steering handled" }]);
          await command("/follow-up standalone steering");
          await until(async () => f.session.sessionManager.getBranch().some(entry => entry.type === "message" && JSON.stringify(entry.message).includes("steering handled")));
          break;
        case "context-attachments": {
          let content = "";
          await scriptedModel(f.offline.models, context => { content = JSON.stringify(context.messages); return [{ type: "text", text: "attachment handled" }]; });
          // Typed mentions are prose; only an explicit picker selection attaches.
          const provider = f.providers.at(-1)!;
          const input = "Read @source";
          const suggestions = await provider.getSuggestions([input], 0, input.length, { signal: new AbortController().signal });
          const item = suggestions?.items.find(candidate => candidate.label === "source.txt");
          assert.ok(item, JSON.stringify(suggestions));
          const applied = provider.applyCompletion([input], 0, input.length, item, suggestions!.prefix);
          assert.equal(applied.lines[0], "Read @[source.txt] ");
          await f.session.prompt(applied.lines[0]!.trimEnd());
          assert.match(content, /permitted file-loaded source/);
          // The removed commands stay unregistered; `/` completion still reaches stock commands.
          for (const removed of ["attach-generated", "attachment-refresh", "attachment-rejected"]) assert.equal(runner.getCommand(removed), undefined, removed);
          const slash = await provider.getSuggestions(["/attach"], 0, 7, { signal: new AbortController().signal });
          assert.ok(!slash?.items.some(candidate => /attach-generated|attachment-re/.test(candidate.value)), JSON.stringify(slash));
          break;
        }
        case "repository-map":
          await command("/repo-map");
          assert.ok(f.previews.some(text => /source\.txt/.test(text) && /Preview only/.test(text)), JSON.stringify(f.previews));
          assert.deepEqual(await f.runtime.attachments.draftReferences?.(f.runtime.scope.agentId), []);
          break;
        case "subagents": {
          await command("/agents status");
          assert.equal(typeof f.runtime.native?.sendChildInput, "function");
          let read = false, nested = false, delivered = false;
          await scriptedModel(f.offline.models, context => {
            const user = context.messages.find(message => message.role === "user");
            const text = JSON.stringify(user?.content);
            const tools = (context.tools ?? []).map(tool => tool.name);
            assert.ok(!tools.includes("search") && !tools.includes("list"));
            if (text.includes("standalone leaf")) {
              assert.ok(!tools.includes("agent"));
              const result = context.messages.find(message => message.role === "toolResult" && message.toolCallId === "leaf-read");
              if (!result) return [{ type: "toolCall", id: "leaf-read", name: "read", arguments: { path: "source.txt" } }];
              assert.ok(result.role === "toolResult" && !result.isError, JSON.stringify(result));
              assert.match(JSON.stringify(result.content), /permitted file-loaded source/); read = true;
              return [{ type: "text", text: "leaf returned" }];
            }
            const middle = text.includes("standalone middle");
            const callId = middle ? "middle-spawn" : "root-spawn";
            const result = context.messages.find(message => message.role === "toolResult" && message.toolCallId === callId);
            if (!result) return [{ type: "toolCall", id: callId, name: "agent", arguments: { prompt: middle ? "standalone leaf" : "standalone middle", description: middle ? "standalone leaf" : "standalone middle" } }];
            assert.ok(result.role === "toolResult" && !result.isError, JSON.stringify(result));
            assert.match(JSON.stringify(result.content), middle ? /leaf returned/ : /middle returned/);
            if (middle) nested = true; else delivered = true;
            return [{ type: "text", text: middle ? "middle returned" : "root received result" }];
          });
          // `command: "prompt"`: the root's own delegation is approved through the UI (confirm: true);
          // the middle child's delegation is an exact root USER decision at the approval service.
          let childApprovals = 0;
          const offApprovals = f.runtime.events.subscribe("approval.requested", approval => {
            if (approval.binding.agentId === f.runtime.scope.agentId) return;
            assert.equal(approval.binding.operation, "delegate"); childApprovals++;
            void f.runtime.approvals.resolve(f.runtime.scope.agentId, approval.id, approval.binding, "approve").catch(error => { f.errors.push(String(error)); });
          });
          try { await f.session.prompt("delegate this task"); } finally { offApprovals(); }
          assert.equal(childApprovals, 1);
          assert.ok(read && nested && delivered, JSON.stringify({ read, nested, delivered, errors: f.errors, notices: f.notifications }));
          assert.equal((await f.runtime.sessions.listAgents(f.runtime.scope.rootAgentId)).length, 3);
          break;
        }
      }
      assert.deepEqual(f.errors, []);
    } finally { await f.close(); }
  });
}


test("combined feature reads and resumes the exact bundled child", { timeout: 30000 }, async () => {
  const bundled = await packageFixture({ stagedBundle: true });
  try {
    await scriptedModel(bundled.offline.models, () => [{ type: "text", text: "saved child answer" }]);
    const children = new SubagentController({ services: bundled.runtime, reportError(error) { bundled.errors.push(String(error)); } });
    await children.spawnGroup(bundled.runtime.scope.agentId, [{ task: "durable child task", name: "durable" }], "blocking");
    await children.dispose();
    const child = (await bundled.runtime.sessions.listAgents(bundled.runtime.scope.rootAgentId)).find(agent => agent.parentId)!;
    assert.equal(child.status, "completed");
    await bundled.session.prompt("persist the native root session");
    const file = bundled.session.sessionManager.getSessionFile()!;
    await bundled.close(false);
    const view = await packageFixture({ only: "subagents", resume: { cwd: bundled.cwd, file } });
    try {
      assert.equal(view.runtime.scope.rootAgentId, bundled.runtime.scope.rootAgentId);
      await view.session.prompt(`/agents show ${child.name}`, { expandPromptTemplates: true });
      await until(() => view.notifications.length > 0 || view.errors.length > 0);
      assert.deepEqual(view.errors, []);
      assert.ok(view.notifications.some(text => /durable child task[\s\S]*assistant: saved child answer/.test(text)), JSON.stringify(view.notifications));
      assert.ok(view.session.getActiveToolNames().includes("agent"));
      let dispatched = false;
      await scriptedModel(view.offline.models, context => {
        const conversation = JSON.stringify(context.messages);
        assert.match(conversation, /saved child answer/);
        assert.match(conversation, /Agents-only follow-up/);
        dispatched = true;
        return [{ type: "text", text: "resumed in Agents-only" }];
      });
      const send = view.runtime.native!.sendChildInput!;
      const receipt = await send(child.id, { id: "standalone-view-input", intent: "followUp", text: "Agents-only follow-up" }, null);
      assert.deepEqual(receipt, { id: "standalone-view-input", agentId: child.id, disposition: "started" });
      await until(async () => (await view.runtime.sessions.latestOutcome?.(child.id))?.summary === "resumed in Agents-only");
      assert.ok(dispatched);
      const resumed = await view.runtime.sessions.requireAgent(child.id);
      assert.deepEqual(resumed.session, child.session);
      assert.equal(resumed.workingCopyId, child.workingCopyId);
      await view.close(false);
      const restored = await packageFixture({ resume: { cwd: bundled.cwd, file } });
      try {
        await restored.runtime.runners.openExistingSession(child.id);
        assert.ok((await restored.runtime.policy.effective(child.id)).toolIds.includes("subagents"), "temporary absence must not narrow the saved inherited ceiling");
      } finally { await restored.close(); }
    } finally { await view.close(); }
  } finally { await bundled.close(); await rm(bundled.cwd, { recursive: true, force: true }); }
});


test("a persisted live root refuses resume without edit-review and can resume with it", { timeout: 30000 }, async () => {
  const live = await packageFixture({ only: "edit-review" });
  try {
    await scriptedModel(live.offline.models, () => [{ type: "text", text: "persisted" }]);
    await live.session.prompt("persist the live root");
    const resume = { cwd: live.cwd, file: live.session.sessionManager.getSessionFile()! };
    await live.close(false);
    await assert.rejects(packageFixture({ only: "tool-profiles", resume }), /Resume this live review session in Pi TUI with edit-review loaded/);
    const reopened = await packageFixture({ only: "edit-review", resume });
    await reopened.close();
  } finally { await live.close(); await rm(live.cwd, { recursive: true, force: true }); }
});

test("a saved minimal profile remains enforced without the profiles or sandbox UI", { timeout: 30000 }, async () => {
  const profiles = await packageFixture({ only: "tool-profiles" });
  try {
    await profiles.session.prompt("/profile switch minimal", { expandPromptTemplates: true });
    await scriptedModel(profiles.offline.models, () => [{ type: "text", text: "persisted" }]);
    await profiles.session.prompt("persist the native root session");
    const file = profiles.session.sessionManager.getSessionFile()!;
    await profiles.close(false);
    const review = await packageFixture({ only: "edit-review", resume: { cwd: profiles.cwd, file } });
    try {
      const { runtime } = review;
      assert.equal((await runtime.policy.effective(runtime.scope.agentId)).profileId, "minimal");
      assert.deepEqual(review.session.getActiveToolNames(), []);
      await assert.rejects(runtime.tools.dispatch(runtime.scope.agentId, "write", { path: "source.txt", content: "denied" }), /denied/i);
    } finally { await review.close(); }
  } finally { await profiles.close(); await rm(profiles.cwd, { recursive: true, force: true }); }
});


for (const selected of [false, true]) {
  test(`saved ${selected ? "selected" : "unselected"} custom delegation profile survives bundle → profiles-only → bundle`, { timeout: 30000 }, async () => {
    const bundled = await packageFixture({ stagedBundle: true });
    try {
      const { runtime } = bundled;
      const store = new ProfileStore(runtime.scope.configuration);
      const context = { registry: runtime.tools, rootIds: ["project"] };
      const profile = await store.upsert({ schemaVersion: 1, id: "custom-delegate", name: "Delegate and read", tools: ["read", "subagents"],
        read: [{ rootId: "project", relativePrefix: "", effect: "allow" }], write: [], command: "deny", commandNetwork: "off" }, context);
      if (selected) await bundled.session.prompt("/profile switch custom-delegate", { expandPromptTemplates: true });
      else await bundled.session.prompt("/profile switch ask", { expandPromptTemplates: true });
      await scriptedModel(bundled.offline.models, () => [{ type: "text", text: "persisted profile" }]);
      await bundled.session.prompt("persist the root with a custom profile on disk");
      const file = bundled.session.sessionManager.getSessionFile()!;
      const storeFile = join(bundled.cwd, ".harness", "tool-profiles.json");
      const saved = await readFile(storeFile, "utf8");
      const check = async (f: Awaited<ReturnType<typeof packageFixture>>, delegated: boolean) => {
        const id = f.runtime.scope.agentId;
        const effective = await f.runtime.policy.effective(id);
        assert.equal(effective.profileId, selected ? profile.id : "ask");
        assert.equal((await f.runtime.sessions.requireAgent(id)).profileId, effective.profileId);
        assert.equal(effective.toolIds.includes("subagents"), delegated);
        assert.equal(f.session.getActiveToolNames().includes("agent"), delegated);
        assert.equal(await readFile(storeFile, "utf8"), saved);
      };
      await check(bundled, selected);
      await bundled.close(false);
      const standalone = await packageFixture({ only: "tool-profiles", resume: { cwd: bundled.cwd, file } });
      try {
        await check(standalone, false);
        await standalone.session.prompt("/profile list", { expandPromptTemplates: true });
        assert.ok(standalone.notifications.some(text => text.includes(profile.id)));
        assert.throws(() => standalone.runtime.tools.requirePolicyBackedTool("subagents"));
        await assert.rejects(store.upsert({ ...profile, id: "unknown-tool", tools: ["definitely-unknown"] }, { ...context, registry: standalone.runtime.tools }), /missing policy-backed tool/);
        await standalone.close(false);
        const restored = await packageFixture({ resume: { cwd: bundled.cwd, file } });
        try { await check(restored, selected); }
        finally { await restored.close(); }
      } finally { await standalone.close(); }
    } finally { await bundled.close(); await rm(bundled.cwd, { recursive: true, force: true }); }
  });
}

for (const confirm of [false, true]) {
  test(`profiles-only: default Write prompt policy answers root bash approval (${confirm ? "approve" : "deny"}) without hanging`, { timeout: 30000 }, async t => {
    const checkout = await isolatedFeatureCheckout("tool-profiles");
    t.after(() => rm(checkout, { recursive: true, force: true }));
    const f = await packageFixture({ only: "tool-profiles", checkout, confirm });
    try {
      const id = f.runtime.scope.agentId;
      const signal = AbortSignal.timeout(10000);
      const outcome = await f.runtime.tools.dispatch(id, "bash", { command: ":" }, { signal })
        .then(result => ({ ok: true as const, result }), (error: unknown) => ({ ok: false as const, error }));
      assert.ok(!signal.aborted, "approval must be answered, not left pending");
      assert.ok(f.previews.some(title => /^Allow command\?/u.test(title)), f.previews.join("\n"));
      assert.equal(outcome.ok, confirm, JSON.stringify(outcome));
      assert.deepEqual(await f.runtime.approvals.pendingFor(id), []);
    } finally { await f.close(); }
  });
}
