import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { AgentSession, ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import extension, { createAttachmentService } from "../../../extensions/context-attachments/index.ts";
import type { AttachmentAutocompleteProvider } from "../../../extensions/context-attachments/composer.ts";
import { configureNativeServices, defineManagedExtension, EXTENSION_IDS, getNativeCoordinator } from "../../../core/pi/index.ts";
import type { NativeHostPorts } from "../../../core/runtime/native-services.ts";
import type { HarnessRuntime } from "../../../core/runtime/index.ts";
import { createTranscriptIndex } from "../../../core/sessions/transcripts.ts";
import type { TranscriptEntry } from "../../../core/sessions/transcripts.ts";
import { testAgent, testPolicy, testRuntime, testScope } from "../../helpers/runtime.ts";
import { offlineModels } from "../../core/runner-fixtures.ts";
import { scopedAutocomplete, withScopedAutocomplete } from "../../../core/pi/scoped-autocomplete.ts";
import { fixture } from "./fixtures.ts";

type FeatureFixture = Awaited<ReturnType<typeof fixture>>;
export async function nativeFixture(t: TestContext, uiEnabled = false, durable = false, mode: "tui" | "rpc" = "tui", stock?: AttachmentAutocompleteProvider) {
  const directory = await mkdtemp(fileURLToPath(new URL("./.native-pi-", import.meta.url)));
  const offline = await offlineModels();
  const errors: string[] = [];
  const notifications: string[] = [];
  const contexts: string[] = [];
  const widgets = new Map<string, string[] | undefined>();
  const placements = new Map<string, string | undefined>();
  const stream = offline.models.streamSimple.bind(offline.models);
  offline.models.streamSimple = (model, context, options) => {
    contexts.push(context.messages.filter((message) => message.role === "user").map((message) => typeof message.content === "string" ? message.content : message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n")).join("\n"));
    return stream(model, context, options);
  };
  let feature!: FeatureFixture;
  let runtime!: HarnessRuntime;
  let host!: NativeHostPorts;
  let api!: ExtensionAPI;
  let editor = "";
  let provider: AttachmentAutocompleteProvider | undefined;
  let nativeFallbacks = 0;
  const baseCalls: { lines: string[]; col: number; force?: boolean | undefined; apply?: string }[] = [];
  const listeners = new Set<() => void>();
  const pastes: string[] = [];
  /** Optional real stock editor backing getEditorText/pasteToEditor (public CustomEditor API). */
  let attached: { getText(): string; insertTextAtCursor(text: string): void } | undefined;
  /** Optional observer for public `ui.setStatus` (e.g. modelling Pi's render request). */
  let statusHook: ((key: string, text: string | undefined) => void) | undefined;
  const dialogs = { inputs: [] as (string | undefined)[], selects: [] as ((title: string, options: string[]) => string | undefined)[], titles: [] as string[] };
  let wrapper: ((current: AttachmentAutocompleteProvider) => AttachmentAutocompleteProvider) | undefined;
  const recorded = (stock: AttachmentAutocompleteProvider): AttachmentAutocompleteProvider => {
    const wrapped: AttachmentAutocompleteProvider = {
    ...(stock.triggerCharacters ? { triggerCharacters: stock.triggerCharacters } : {}),
    async getSuggestions(lines, line, col, options) { baseCalls.push({ lines: [...lines], col, force: options.force }); return stock.getSuggestions(lines, line, col, options); },
    applyCompletion(lines, line, col, item, prefix) { baseCalls.push({ lines: [...lines], col, apply: item.value }); return stock.applyCompletion(lines, line, col, item, prefix); },
    ...(stock.shouldTriggerFileCompletion ? { shouldTriggerFileCompletion: stock.shouldTriggerFileCompletion.bind(stock) } : {}),
    };
    // Preserve an advertised local-only port (as an outer wrapper would expose its own).
    const port = scopedAutocomplete(stock);
    return port ? withScopedAutocomplete(wrapped, port) : wrapped;
  };
  const ui = {
    notify(text: string) { notifications.push(text); },
    setStatus(key: string, text: string | undefined) { statusHook?.(key, text); },
    async input(title: string) { dialogs.titles.push(title); return dialogs.inputs.shift(); },
    async select(title: string, options: string[]) { dialogs.titles.push(title); return dialogs.selects.shift()?.(title, options); },
    setWidget(key: string, content: string[] | undefined, options?: { placement?: string }) { widgets.set(key, content); placements.set(key, options?.placement); },
    getEditorText: () => attached ? attached.getText() : editor,
    setEditorText: (text: string) => { editor = text; },
    // String-backed draft: the caret is at the end (stock SDK tests use a real CustomEditor).
    pasteToEditor: (text: string) => { pastes.push(text); if (attached) attached.insertTextAtCursor(text); else editor += text; },
    onTerminalInput(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    addAutocompleteProvider(factory: (current: AttachmentAutocompleteProvider) => AttachmentAutocompleteProvider) {
      // Default base is a sentinel: any call is a native path/completion fallback. A real stock
      // provider may be supplied for slash-command tests; every call to it is recorded.
      wrapper = factory;
      provider = factory(stock ? recorded(stock) : { async getSuggestions() { nativeFallbacks++; throw new Error("Native path metadata fallback must never execute"); }, applyCompletion() { nativeFallbacks++; throw new Error("Native completion must never execute"); } });
    },
  } as unknown as ExtensionUIContext;
  const entries: TranscriptEntry[] = [
    { entryId: "u1", role: "user", visible: true, completed: true, blocks: [{ kind: "text", text: "visible source question" }, { kind: "attachment" }] },
    { entryId: "a1", role: "assistant", visible: true, completed: true, blocks: [{ kind: "text", text: "visible source answer" }, { kind: "tool-call" }] },
    { entryId: "tool", role: "tool", visible: true, completed: true, blocks: [{ kind: "text", text: "TOOL SECRET" }] },
    { entryId: "partial", role: "assistant", visible: true, completed: false, blocks: [{ kind: "text", text: "PARTIAL SECRET" }] },
  ];
  const factories = EXTENSION_IDS.map((id) => id === "context-attachments" ? extension : defineManagedExtension(id, () => { throw new Error("Legacy managed registration must not run"); }, (pi) => {
    if (id !== "sandbox") return;
    api = pi;
    configureNativeServices(pi, async (ports) => {
      host = ports;
      const id = ports.binding.rootAgentId;
      const baseScope = testScope();
      const scope = { ...baseScope, agentId: id, rootAgentId: id, configuration: { ...baseScope.configuration, privateStoreDirectory: join(directory, "attachment-store") } };
      const transcripts = createTranscriptIndex({
        async canRead(receiver, source) { return receiver === id && source === "source" && feature.flags.destinationAllowed && feature.flags.sourceAllowed; },
        source: { async listThreads() { return [{ agentId: "source", title: "Live permitted thread", workspaceId: "workspace", status: "running" }]; }, async readEntries() { return structuredClone(entries); } },
      });
      feature = await fixture({ scope, transcripts, id: randomUUID,
        policy: { async effective() { return { ...testPolicy(), agentId: id, revision: feature.flags.policy }; } },
        async requireDestination(receiver) { if (receiver !== id || !feature.flags.destinationAllowed) throw new Error("Native destination access revoked"); } });
      if (durable) {
        await feature.service.close();
        const { persistence: _persistence, blobs: _blobs, ...options } = feature.options;
        feature = { ...feature, service: await createAttachmentService(options) };
      }
      const { runtime: base } = testRuntime();
      runtime = { ...base, scope, workspace: { ...base.workspace, ...feature.workspace },
        policy: { ...base.policy, ...feature.options.policy },
        sessions: { ...base.sessions, async requireAgent(agentId) {
          if (agentId !== id) throw new Error("Foreign native root");
          return { ...testAgent(), id, session: { id: ports.binding.id, file: ports.binding.file! } };
        } },
        transcripts, attachments: feature.service };
      const captured = feature;
      return { runtime, dispose: () => captured.service.close() };
    });
  }));
  let session: AgentSession;
  let manager: SessionManager;
  async function start(selected?: SessionManager): Promise<void> {
    const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
    const loader = new DefaultResourceLoader({ cwd: directory, agentDir: join(directory, "config"), settingsManager: settings,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, extensionFactories: factories });
    await loader.reload();
    manager = selected ?? SessionManager.create(directory, join(directory, "sessions"));
    const result = await createAgentSession({ cwd: directory, agentDir: join(directory, "config"), modelRuntime: offline.models,
      model: offline.models.getModel("anthropic", "claude-opus-4-6")!, settingsManager: settings, sessionManager: manager, resourceLoader: loader, noTools: "all", tools: [],
      sessionStartEvent: { type: "session_start", reason: selected ? "resume" : "startup" } });
    session = result.session;
    await session.bindExtensions({ mode: uiEnabled ? mode : "rpc", ...(uiEnabled ? { uiContext: ui } : {}), onError(error) { errors.push(`${error.event}: ${error.error}`); } });
    assert.equal(getNativeCoordinator(api).state, "ready", String(getNativeCoordinator(api).error));
  }
  await start();
  t.after(async () => {
    offline.releaseAll();
    await session.abort();
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    get session() { return session; }, get manager() { return manager; }, offline, errors, notifications, contexts, entries, widgets, ui, dialogs,
    async restart() {
      if (!durable) throw new Error("Restart fixture requires durable attachment storage");
      const file = manager.getSessionFile()!;
      offline.releaseAll();
      await session.abort();
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
      await start(SessionManager.open(file));
    },
    get feature() { return feature; }, get runtime() { return runtime; }, get host() { return host; }, get api() { return api; },
    provider: () => provider, editor: () => editor, setEditor: (text: string) => { editor = text; }, attachEditor: (next: typeof attached) => { attached = next; }, onStatus: (next: typeof statusHook) => { statusHook = next; }, pastes, nativeFallbacks: () => nativeFallbacks, baseCalls, placements,
        /** Mimics Pi's `setupAutocompleteProvider`: re-run the registered wrapper over a fresh stock provider. */
        reapply(next: AttachmentAutocompleteProvider) { provider = wrapper!(recorded(next)); return provider; },
        listenerCount: () => listeners.size,
        /** Simulates one terminal keystroke reaching every live onTerminalInput listener. */
        fireInput: () => { for (const listener of [...listeners]) listener(); },
    async queueMap() {
      const id = runtime.scope.agentId;
      const map = await runtime.attachments.storeGenerated({ ownerId: id, title: "Native repository map", text: "NATIVE-MAP-BODY function safeNative()", source: { producer: "repository-map", copyId: "root-copy", revision: "copy-1" } });
      const queued = await runtime.attachments.queueDraftReference!(id, { kind: "generated", attachmentId: map.id });
      return { map, queued };
    },
  };
}
