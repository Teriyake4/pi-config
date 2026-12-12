import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices,
  DefaultResourceLoader, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { CreateAgentSessionRuntimeFactory, ExtensionContext, SessionStartEvent } from "@earendil-works/pi-coding-agent";
import { defineManagedExtension, EXTENSION_IDS } from "../../core/pi/index.ts";
import { getNativeCoordinator, nativeSessionBinding } from "../../core/pi/native-coordinator.ts";
import type { NativeCoordinator } from "../../core/pi/native-coordinator.ts";
import type { HarnessRuntime } from "../../core/runtime/index.ts";
import { offlineModels } from "./runner-fixtures.ts";

test("actual SDK AgentSessionRuntime reuses loaded factories across new/resume/fork, then reload replaces generation", { timeout: 20000 }, async () => {
  const parent = join(process.cwd(), ".test-tmp");
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "native-session-lifecycle-"));
  const offline = await offlineModels();
  let authCalls = 0;
  offline.models.getAuth = async () => { authCalls++; throw new Error("Lifecycle regression must not request auth"); };
  let registrations = 0, creates = 0, disposals = 0, cleanups = 0;
  let coordinator!: NativeCoordinator, context!: ExtensionContext;
  const featureCount = EXTENSION_IDS.length;
  const reasons: SessionStartEvent["reason"][] = [];
  const signals: AbortSignal[] = [];
  const errors: string[] = [];
  const agentDir = join(directory, "config");
  const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
  const services = await createAgentSessionServices({ cwd: directory, agentDir, settingsManager: settings, modelRuntime: offline.models,
    resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: EXTENSION_IDS.map(id => defineManagedExtension(id, () => { throw new Error("Not a managed launch"); }, (pi, native) => {
        registrations++;
        if (id === "sandbox") {
          coordinator = getNativeCoordinator(pi);
          coordinator.configure(async host => {
            creates++; reasons.push(host.reason); signals.push(host.signal);
            const root = host.binding.rootAgentId;
            const workingCopyId = `copy-${host.binding.id}`;
            return { runtime: { scope: { agentId: root, rootAgentId: root, workingCopyId },
              sessions: { async requireAgent(id: string) { return { id, workingCopyId, session: { id: host.binding.id, file: host.binding.file } }; } },
              tools: { dispatch: async () => ({ text: "policy gateway" }) } } as unknown as HarnessRuntime,
              async dispose() { disposals++; } };
          });
        }
        native.onLifecycle({ ready(_runtime, host) { context = host.context; return () => { cleanups++; }; } });
      })),
    },
  });
  assert.ok(services.resourceLoader instanceof DefaultResourceLoader);
  const loader = services.resourceLoader;
  const loaded = loader.getExtensions();
  const model = offline.models.getModel("anthropic", "claude-opus-4-6")!;
  const manager = SessionManager.create(directory, join(directory, "sessions"));
  const user = manager.appendMessage({ role: "user", content: [{ type: "text", text: "persisted fixture" }], timestamp: Date.now() });
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "offline fixture; no provider call" }],
    api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: "stop",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  const originalFile = manager.getSessionFile()!;
  const originalId = manager.getSessionId();
  const factory: CreateAgentSessionRuntimeFactory = async options => ({
    ...await createAgentSessionFromServices({ services, model, sessionManager: options.sessionManager,
      ...(options.sessionStartEvent ? { sessionStartEvent: options.sessionStartEvent } : {}) }),
    services, diagnostics: [],
  });
  const host = await createAgentSessionRuntime(factory, { cwd: directory, agentDir, sessionManager: manager });
  const bind = async () => {
    await host.session.bindExtensions({ mode: "rpc", onError(error) { errors.push(`${error.event}: ${error.error}`); } });
    assert.equal(coordinator.state, "ready", String(coordinator.error));
    assert.equal(coordinator.requireRuntime(context).scope.agentId, nativeSessionBinding(context).rootAgentId);
  };
  host.setRebindSession(bind);
  try {
    await bind();
    const retained = coordinator;
    const originalRuntime = retained.requireRuntime(context);
    const originalContext = context;
    const originalSignal = signals[0]!;
    assert.equal(registrations, featureCount); assert.equal(creates, 1);
    assert.deepEqual(await host.newSession(), { cancelled: false });
    assert.equal(coordinator, retained);
    assert.notEqual(host.session.sessionManager.getSessionId(), originalId);
    assert.equal(originalSignal.aborted, true);
    assert.throws(() => retained.requireRuntime(originalContext), /stale|unavailable/);
    assert.notEqual(retained.requireRuntime(context), originalRuntime);
    assert.equal(registrations, featureCount); assert.equal(disposals, 1); assert.equal(cleanups, featureCount);
    assert.equal(loader.getExtensions(), loaded, "replacement must reuse actual loaded extension objects");
    assert.deepEqual(await host.switchSession(originalFile), { cancelled: false });
    assert.equal(host.session.sessionManager.getSessionId(), originalId);
    assert.equal(coordinator, retained);
    assert.equal(retained.requireRuntime(context).scope.agentId, originalRuntime.scope.agentId);
    assert.equal((await host.fork(user)).cancelled, false);
    assert.notEqual(host.session.sessionManager.getSessionId(), originalId);
    assert.equal(coordinator, retained);
    assert.equal(registrations, featureCount); assert.equal(creates, 4); assert.equal(disposals, 3); assert.equal(cleanups, 3 * featureCount);
    assert.deepEqual(reasons, ["startup", "new", "resume", "fork"]);
    assert.ok(signals.slice(0, -1).every(signal => signal.aborted));
    // Real reload on the SAME loader/bus must not join the retained feature registration set.
    await host.session.reload();
    assert.equal(retained.state, "disposed");
    assert.notEqual(coordinator, retained);
    assert.equal(coordinator.state, "ready", String(coordinator.error));
    assert.equal(registrations, 2 * featureCount); assert.equal(creates, 5); assert.equal(disposals, 4); assert.equal(cleanups, 4 * featureCount);
    assert.equal(coordinator.requireRuntime(context).scope.agentId, nativeSessionBinding(context).rootAgentId);
    assert.deepEqual(errors, []); assert.equal(authCalls, 0); assert.equal(offline.requests, 0);
  } finally {
    await host.dispose();
    offline.releaseAll();
    await rm(directory, { recursive: true, force: true });
  }
  assert.equal(coordinator.state, "disposed");
  assert.equal(disposals, creates); assert.equal(cleanups, creates * featureCount);
});
