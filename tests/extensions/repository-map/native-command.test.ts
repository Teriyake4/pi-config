import assert from "node:assert/strict";
import { assertSdkVersion } from "../../../core/pi/sdk.ts";
import test from "node:test";

import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createEventBus, createExtensionRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import type { Extension, ExtensionAPI, ExtensionCommandContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { defineManagedExtension, EXTENSION_IDS, getNativeCoordinator, configureNativeServices } from "../../../core/pi/index.ts";
import type { HarnessRuntime } from "../../../core/runtime/index.ts";
import type { GeneratedAttachment, AttachmentService } from "../../../core/attachments/index.ts";
import extension from "../../../extensions/repository-map/index.ts";
import { fixture, chars } from "./fixtures.ts";
import { unavailableService } from "../../helpers/runtime.ts";
import { registerGeneratedDraftEditor } from "../../../core/pi/attachment-draft.ts";

const sdkEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
const sdkDirectory = dirname(dirname(sdkEntry));
type FactoryLoader = (factory: ExtensionFactory, cwd: string, bus: ExtensionAPI["events"], runtime: ReturnType<typeof createExtensionRuntime>, path: string) => Promise<Extension>;

async function nativeFixture(options: { editor?: boolean; consumer?: boolean; editorFirst?: boolean } = {}) {
  const { loadExtensionFromFactory } = await import(pathToFileURL(join(sdkDirectory, "dist/core/extensions/loader.js")).href) as { loadExtensionFromFactory: FactoryLoader };
  await assertSdkVersion();
  const manager = SessionManager.inMemory(process.cwd());
  const context = (): ExtensionCommandContext => ({
    mode: "tui", hasUI: true, cwd: process.cwd(), sessionManager: manager,
    ui: {
      async confirm(_title: string, message: string) { previews.push(message); return await confirmGate(); },
      async custom<T>(factory: (...args: any[]) => any) {
        return await new Promise<T>((resolve, reject) => {
          try {
            let component: { title?: string; render(width: number): string[]; handleInput?(data: string): void; dispose?(): void };
            component = factory(
              { terminal: { rows: 24, columns: 90 }, requestRender() {} },
              { fg(_token: string, text: string) { return text; } },
              { getKeys() { return []; }, matches() { return false; } },
              (value: T) => {
                if ((value as unknown) !== "Yes") { resolve(value); return; }
                const title = component.title ?? "";
                previews.push(title.slice(title.indexOf("\n") + 1));
                Promise.resolve(confirmGate()).then((accepted) => resolve((accepted ? "Yes" : "No") as T), reject);
              },
            );
            const initial = component.render(90);
            if (!initial.length) {
              queueMicrotask(() => component.dispose?.());
              return;
            }
            component.handleInput?.("\r");
            component.dispose?.();
          } catch (error) { reject(error); }
        });
      },
      notify(message: string, type?: "info" | "warning" | "error") { notices.push({ message, ...(type === undefined ? {} : { type }) }); },
    },
    abort() {}, isIdle: () => true,
  } as unknown as ExtensionCommandContext);
  let previews: string[] = [];
  let draft = "Explain";
  let confirmGate: () => boolean | Promise<boolean> = () => true;
  const notices: { message: string; type?: string }[] = [];
  const order: string[] = [];
  const stored: Omit<GeneratedAttachment, "id">[] = [];
  const queued: { receivingId: string; attachmentId: string }[] = [];
  const files = fixture();
  files.put("native.ts", "Native source");
  const generated = new Map<string, GeneratedAttachment>();
  const attachments: AttachmentService = {
    ...unavailableService<AttachmentService>("attachments"),
    async storeGenerated(input) {
      order.push("store"); stored.push(input);
      const result = { ...structuredClone(input), id: "native-generated-id" };
      generated.set(result.id, result);
      return structuredClone(result);
    },
    // Compat internal queue: repository-map must never use it for new references.
    async queueDraftReference() { throw new Error("repository-map must not use the hidden draft queue"); },
  };
  const base = files.runtime;
  let runtime!: HarnessRuntime;
  let api!: ExtensionAPI;
  const nativeExtensions: Extension[] = [];
  const bus = createEventBus();
  const sdkRuntime = createExtensionRuntime();
  for (const id of EXTENSION_IDS) {
    assert.notEqual(id, "repository-map", "repository-map stays out of default discovery");
    const factory = defineManagedExtension(id, () => {
      throw new Error("Native discovery must not invoke managed registration");
    }, (pi, native) => {
      if (id === "sandbox") {
        api = pi;
        configureNativeServices(pi, async (host) => {
          runtime = { ...base, attachments, scope: { ...base.scope, agentId: host.binding.rootAgentId, rootAgentId: host.binding.rootAgentId } };
          return { runtime, async dispose() {} };
        });
      }
      if (id === "context-attachments" && options.consumer !== false) pi.on("input", () => undefined);
      if (id === "context-attachments" && options.editor !== false) {
        // Consumer bridge bound to the exact native runtime for the requesting context; fenced synchronous insert.
        registerGeneratedDraftEditor(pi, (requested, requestContext) => {
          let current: HarnessRuntime;
          try { current = native.requireRuntime(requestContext); } catch { return undefined; }
          if (requested !== current) return undefined;
          const fence = draft;
          return (reference, label) => {
            if (draft !== fence || native.requireRuntime(requestContext) !== requested) return false;
            assert(generated.has(reference.attachmentId), "must insert the exact stored attachment ID");
            order.push("queue"); queued.push({ receivingId: requested.scope.agentId, attachmentId: reference.attachmentId });
            draft = `${draft} @[generated:${label}]`; return true;
          };
        });
      }
      native.onLifecycle({ ready() {} });
    });
    nativeExtensions.push(await loadExtensionFromFactory(factory, process.cwd(), bus, sdkRuntime, `<repository-map-native-default:${id}>`));
  }
  const mapExtension = await loadExtensionFromFactory(extension, process.cwd(), bus, sdkRuntime, "<repository-map-native-opt-in>");
  nativeExtensions.push(mapExtension);
  const coordinator = getNativeCoordinator(api);
  const start = async () => {
    await coordinator.start(api, context(), "startup");
    assert.equal(coordinator.state, "ready", String(coordinator.error));
  };
  const command = async () => { await mapExtension.commands.get("repo-map")!.handler("10000", context()); };
  return {
    get draft() { return draft; }, setDraft(text: string) { draft = text; },
    api, context, manager, runtime: () => runtime, coordinator, start, command, order, stored, queued, previews, notices, files,
    setConfirm(fn: () => boolean | Promise<boolean>) { confirmGate = fn; },
    async replace() {
      const replacement = SessionManager.inMemory(process.cwd());
      // Native session replacement invalidates the old bound lifetime before ready hooks run again.
      await coordinator.start(api, { ...context(), sessionManager: replacement } as ExtensionCommandContext, "new");
      assert.equal(coordinator.state, "ready", String(coordinator.error));
    },
    async close() { await coordinator.dispose(); bus.clear(); },
  };
}

test("ordinary pinned-SDK discovery registers /repo-map and confirmed preview stores then inserts the service-issued ID once", async () => {
  const n = await nativeFixture();
  try {
    await n.start();
    assert.equal(n.previews.length, 0);
    await n.command();
    assert.equal(n.previews.length, 1);
    assert.match(n.previews[0]!, /native\.ts/u);
    assert.deepEqual(n.order, ["store", "queue"]);
    assert.equal(n.stored.length, 1);
    assert.deepEqual(n.queued, [{ receivingId: n.runtime().scope.agentId, attachmentId: "native-generated-id" }]);
    assert.equal(n.draft, "Explain @[generated:Repository map]");
    assert.equal(n.notices.at(-1)?.type, "info");
  } finally { await n.close(); }
});

test("native preview confirmation cannot store after session replacement", async () => {
  const n = await nativeFixture();
  let release!: (accepted: boolean) => void;
  try {
    await n.start();
    n.setConfirm(() => new Promise<boolean>((resolve) => { release = resolve; }));
    const pending = n.command();
    while (!release) await new Promise((resolve) => setImmediate(resolve));
    await n.replace();
    const listingsAfterReplacement = n.files.listings;
    await n.command();
    assert.equal(n.files.listings, listingsAfterReplacement, "a stale native command must reject before workspace access");
    release(true);
    await pending;
    assert.deepEqual(n.order, []);
    assert.equal(n.stored.length, 0);
    assert.equal(n.queued.length, 0);
  } finally { await n.close(); }
});

test("native storage completing after replacement cannot queue its late attachment", async () => {
  const n = await nativeFixture();
  let release!: () => void;
  let entered!: () => void;
  const storing = new Promise<void>((resolve) => { entered = resolve; });
  try {
    await n.start();
    const attachments = n.runtime().attachments;
    const original = attachments.storeGenerated;
    attachments.storeGenerated = async (input) => {
      entered(); await new Promise<void>((resolve) => { release = resolve; });
      return original(input);
    };
    const pending = n.command();
    await storing;
    await n.replace();
    release();
    await pending;
    assert.equal(n.stored.length, 1, "the in-flight service operation may finish, but the late result cannot queue");
    assert.deepEqual(n.queued, []);
    assert.equal(n.order.includes("queue"), false);
  } finally { await n.close(); }
});

test("native session without a draft editor shows preview only and stores nothing", async () => {
  const n = await nativeFixture({ editor: false });
  try {
    await n.start(); await n.command();
    assert.equal(n.previews.length, 1);
    assert.match(n.previews[0]!, /no context-attachments draft editor is active for this session; nothing will be attached/u);
    assert.deepEqual(n.order, []);
    assert.equal(n.stored.length, 0);
    assert.equal(n.queued.length, 0);
  } finally { await n.close(); }
});


test("native editor without the registered input consumer is preview only", async () => {
  const n = await nativeFixture({ consumer: false });
  try {
    await n.start(); await n.command();
    assert.match(n.previews[0]!, /Preview only: no context-attachments draft editor/);
    assert.deepEqual(n.order, []);
  } finally { await n.close(); }
});

test("native draft edited during preview stores but refuses insertion", async () => {
  const n = await nativeFixture();
  try {
    await n.start();
    n.setConfirm(() => { n.setDraft("changed"); return true; });
    await n.command();
    assert.deepEqual(n.order, ["store"]); assert.equal(n.draft, "changed");
    assert.equal(n.notices.at(-1)?.type, "warning");
  } finally { await n.close(); }
});
