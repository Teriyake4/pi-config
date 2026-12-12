import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionCommandContext, ToolDefinition } from "../../core/pi/index.ts";
import { defineManagedExtension, EXTENSION_IDS, getNativeCoordinator } from "../../core/pi/index.ts";
import { configureNativeServices } from "../../core/pi/native-coordinator.ts";
import { createNativeCompositionFactory, refreshNativeProfile } from "../../core/runtime/native-composition.ts";
import type { HarnessRuntime } from "../../core/runtime/index.ts";
import { createWorkspaceServices } from "../../core/workspace/service.ts";
import { partialService } from "../extensions/tool-profiles/fixture.ts";

type Context = ExtensionCommandContext & NonNullable<Parameters<ToolDefinition["execute"]>[4]>;

/** Drives the real native composition through a workspaceFactory seam that counts full-copy scans and
 * metadata-only lookups. The scan wrapper throws, so any restore path that reads the whole staged
 * project fails loudly. Once the workspace service rejects replaced/non-regular stages on scan, this
 * seam is the standing proof that startup and profile refresh never reach that scan. */
async function fixture(t: TestContext) {
  const directory = await mkdtemp(fileURLToPath(new URL("./.test-native-profile-metadata-", import.meta.url)));
  await mkdir(join(directory, ".harness"), { mode: 0o700 });
  await writeFile(join(directory, "source.txt"), "native permitted source\n");
  let providerCalls = 0, scans = 0, metadata = 0;
  const denyProvider = (): never => { providerCalls++; throw new Error("Profile metadata restore must not call provider services"); };
  const modelRegistry = partialService<Context["modelRegistry"]>("native models", {
    getModelsOfType: denyProvider, getModelOfType: denyProvider, getAvailableOfType: denyProvider,
    classify: denyProvider, generateImages: denyProvider, streamSimple: denyProvider, stream: denyProvider,
  });
  let runtime: HarnessRuntime | undefined;
  const factory = createNativeCompositionFactory({
    async workspaceFactory(options) {
      const backend = await createWorkspaceServices(options);
      return { ...backend, workspace: { ...backend.workspace,
        async currentWorkingCopy(id) { scans++; throw new Error("Native restore must not scan the full working copy"); },
        async currentWorkingCopyMetadata(id) { metadata++; return backend.workspace.currentWorkingCopyMetadata!(id); },
      } };
    },
  });
  const make = (manager: SessionManager) => {
    const bus = new EventEmitter();
    const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
    const tools = new Map<string, Pick<ToolDefinition<any, any, any>, "parameters" | "execute" | "description">>();
    const notices: string[] = [];
    let idle = true;
    const handlers = new Map<string, Set<unknown>>();
    const context = partialService<Context>("native context", {
      cwd: directory, sessionManager: manager, model: undefined, modelRegistry, signal: new AbortController().signal,
      hasUI: true, mode: "rpc", isIdle: () => idle, isProjectTrusted: () => false,
      ui: partialService<Context["ui"]>("native UI", {
        setStatus() {}, notify(message) { notices.push(message); },
        select: async (_title, choices) => choices[0],
        async confirm(_title, message) { notices.push(`confirm: ${message}`); return true; },
      }),
    });
    const pi = partialService<ExtensionAPI>("native Pi", {
      events: { emit(name, data) { bus.emit(name, data); }, on(name, listener) { bus.on(name, listener); return () => { bus.off(name, listener); }; } },
      on(name: string, handler: unknown) {
        let bucket = handlers.get(name);
        if (!bucket) { bucket = new Set(); handlers.set(name, bucket); }
        bucket.add(handler); return () => { bucket.delete(handler); };
      },
      registerCommand(name, command) { commands.set(name, command); },
      registerTool(tool) { tools.set(tool.name, tool); },
      getAllTools() { return [...tools].map(([name, tool]) => ({ name, description: tool.description } as ReturnType<ExtensionAPI["getAllTools"]>[number])); },
      setActiveTools() {}, getActiveTools() { return []; },
    });
    configureNativeServices(pi, factory);
    for (const id of EXTENSION_IDS) {
      defineManagedExtension(id, () => { throw new Error("Managed callback must not run for a native root"); },
        (_pi, native) => { native.onLifecycle({ ready(value) { runtime = value; } }) })(pi);
    }
    return { manager, context, pi, notices, coordinator: getNativeCoordinator(pi), setIdle(value: boolean) { idle = value; } };
  };
  let current: ReturnType<typeof make> | undefined;
  const manager = () => SessionManager.create(directory, join(directory, ".harness", "native-sessions"));
  t.after(async () => { try { await current?.coordinator.dispose(); } finally { await rm(directory, { recursive: true, force: true }); } });
  return { directory, manager,
    get runtime() { if (!runtime) throw new Error("Native runtime not prepared"); return runtime; },
    get providerCalls() { return providerCalls; }, get scans() { return scans; }, get metadata() { return metadata; },
    async start(session = manager(), reason: "startup" | "resume" = "startup") {
      await current?.coordinator.dispose();
      current = make(session);
      await current.coordinator.start(current.pi, current.context, reason);
      assert.equal(current.coordinator.state, "ready", String(current.coordinator.error));
      return current;
    } };
}

test("native startup, resume and profile refresh bind the working copy through metadata only, never a full scan", { timeout: 20000 }, async (t) => {
  const f = await fixture(t);
  const session = f.manager();
  await f.start(session, "startup");
  const rootId = f.runtime.scope.agentId;
  assert.equal(f.scans, 0, "fresh startup must not scan the staged project");

  await f.start(session, "resume");
  assert.equal(f.runtime.scope.agentId, rootId, "resume rebinds the same saved root");
  assert.equal(f.scans, 0, "saved-root restore and startup policy refresh must not scan the staged project");
  assert.ok(f.metadata >= 2, "saved-root binding and startup refresh use the metadata-only copy API");

  await refreshNativeProfile(f.runtime);
  assert.equal(f.scans, 0, "late profile refresh must not scan the staged project");
  assert.ok(f.metadata >= 3, "late refresh rebinds through the metadata-only copy API");
  assert.equal(f.providerCalls, 0, "profile metadata restore must not reach model services");
});