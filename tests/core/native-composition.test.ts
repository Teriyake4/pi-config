import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { AgentSession, ExtensionAPI, ExtensionContext, ExtensionFactory, ExtensionUIContext, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { defineManagedExtension, EXTENSION_IDS } from "../../core/pi/index.ts";
import { configureNativeServices, getNativeCoordinator } from "../../core/pi/native-coordinator.ts";
import { createNativeCompositionFactory, nativeRecoveryPorts, refreshNativeProfile, type NativeCompositionOptions } from "../../core/runtime/native-composition.ts";
import type { HarnessRuntime } from "../../core/runtime/index.ts";
import { createWorkspaceServices } from "../../core/workspace/service.ts";
import { execFileGitProcess } from "../../core/workspace/git.ts";
import type { NativeSupervisor } from "../../core/execution/os-backend.ts";
import type { NativeScope } from "../../core/execution/os-runtime.ts";
import { nativeSafety } from "../../native/index.ts";
import { nativeChildModelRuntime } from "../../core/pi/native-children.ts";
import { NativeRootCapabilityError } from "../../core/pi/native-root.ts";
import { createSessionFile } from "../../core/pi/private.ts";
import { nativeRootIdFor } from "../../core/pi/native-history.ts";
import { isUnreadableThreadError } from "../../core/sessions/transcripts.ts";
import { stopChild, SubagentController } from "../../core/sessions/child-controls.ts";
import { currentManagedInput, registerManagedInputAbandon } from "../../core/pi/input-context.ts";
import { gate, offlineModels, until } from "./runner-fixtures.ts";

async function fixture(options: { interactive?: boolean; streamText?: boolean; onTextDelta?(push: (delta: string) => void): void; agentDir?: string; notices?: string[]; confirm?: boolean; featureIds?: readonly (typeof EXTENSION_IDS)[number][]; composition?: NativeCompositionOptions } = {}) {
  const parent = join(process.cwd(), ".test-tmp"); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "native-composition-"));
  await mkdir(join(directory, ".harness"), { mode: 0o700 });
  await writeFile(join(directory, "source.txt"), "native permitted source\n");
  const offline = await offlineModels(options);
  let authCalls = 0;
  const credential = "offline-native-oauth-secret-never-metadata";
  offline.models.getAuth = async () => { authCalls++; return { auth: { apiKey: credential } } as Awaited<ReturnType<typeof offline.models.getAuth>>; };
  offline.models.isUsingOAuth = () => true;
  const sessions: AgentSession[] = [];
  let runtime!: HarnessRuntime, api!: ExtensionAPI, context!: ExtensionContext;
  const errors: string[] = [];
  const factory = createNativeCompositionFactory({ ...options.composition, ...(options.agentDir ? { agentDir: options.agentDir } : {}) });
  // Lifecycle-only registrations isolate the concrete core adapters from feature
  // owners' concurrent native migrations. These are NOT an all-eight feature/UI smoke.
  const featureIds = options.featureIds ?? EXTENSION_IDS;
  const extensions: ExtensionFactory[] = featureIds.map((id, index) => defineManagedExtension(id, () => { throw new Error("Native test must not run managed root registration."); }, (pi, native) => {
    if (index === 0) { api = pi; configureNativeServices(pi, factory); }
    native.onLifecycle({ ready(value, host) { runtime = value; context = host.context; } });
  }));
  const start = async (manager?: SessionManager, reason: "startup" | "resume" | "fork" = "startup", factories = extensions) => {
    const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
    const loader = new DefaultResourceLoader({ cwd: directory, agentDir: join(directory, ".harness", "native-config"), settingsManager: settings,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, extensionFactories: factories });
    await loader.reload();
    const result = await createAgentSession({ cwd: directory, agentDir: join(directory, ".harness", "native-config"),
      modelRuntime: offline.models, model: offline.models.getModel("anthropic", "claude-opus-4-6")!,
      sessionManager: manager ?? SessionManager.create(directory, join(directory, ".harness", "native-sessions")), settingsManager: settings, resourceLoader: loader,
      sessionStartEvent: { type: "session_start", reason } });
    sessions.push(result.session);
    const ui = new Proxy<Partial<ExtensionUIContext>>({ notify(text: string) { options.notices?.push(text); }, setStatus() {}, ...(options.confirm ? { async select() { return "Yes"; } } : {}) }, { get(target, key) {
      if (key in target) return Reflect.get(target, key);
      return () => { throw new Error(`Unexpected scripted native UI operation: ${String(key)}`); };
    } }) as ExtensionUIContext;
    await result.session.bindExtensions({ mode: options.interactive ? "tui" : "rpc", ...(options.interactive ? { uiContext: ui } : {}), onError(error) { errors.push(`${error.event}: ${error.error}`); } });
    const coordinator = getNativeCoordinator(api);
    if (coordinator.state !== "ready" && coordinator.state !== "memory-only") throw new Error(`Native preparation failed: ${String(coordinator.error)}; SDK errors: ${errors.join("; ")}`);
    return result.session;
  };
  const shutdown = async (session: AgentSession, reason: "quit" | "reload" | "resume" | "fork" = "quit") => {
    await session.extensionRunner.emit({ type: "session_shutdown", reason }); session.dispose();
    const index = sessions.indexOf(session); if (index >= 0) sessions.splice(index, 1);
  };
  return { directory, offline, credential, errors, start, shutdown, get runtime() { return runtime; }, get api() { return api; }, get context() { return context; }, get authCalls() { return authCalls; },
    async close() { offline.releaseAll(); for (const session of [...sessions]) await shutdown(session); await rm(directory, { recursive: true, force: true }); } };
}

test("native composition denies prior-root discovery, capture and stored replay before opening a valid prior transcript", { timeout: 20000 }, async () => {
  let priorFile = "";
  const accesses: string[] = [];
  const originalOpen = fs.promises.open, originalLstat = fs.promises.lstat;
  fs.promises.open = new Proxy(originalOpen, { apply(target, thisArg, args) {
    if (String(args[0]) === priorFile) accesses.push("open");
    return Reflect.apply(target, thisArg, args);
  } });
  fs.promises.lstat = new Proxy(originalLstat, { apply(target, thisArg, args) {
    if (String(args[0]) === priorFile) accesses.push("lstat");
    return Reflect.apply(target, thisArg, args);
  } });
  const f = await fixture();
  try {
    const first = await f.start();
    const priorId = nativeRootIdFor(first.sessionManager.getSessionId());
    const firstRuntime = f.runtime;
    const priorReceipt = await firstRuntime.runners.for(priorId).submit({ id: "prior-history", text: "authorized prior history", intent: "followUp" });
    assert.equal(priorReceipt.disposition, "started");
    await until(async () => (await firstRuntime.sessions.requireAgent(priorId)).status === "completed");
    const prior = await firstRuntime.sessions.requireAgent(priorId);
    priorFile = prior.session.file!;
    await f.shutdown(first);
    const current = await f.start();
    const runtime = f.runtime, currentId = runtime.scope.agentId;
    const initialVisible = await runtime.transcripts.findVisibleThreads(currentId, "", 100);
    assert.ok(initialVisible.some(thread => thread.agentId === priorId));
    const snapshot = await runtime.attachments.captureThread(currentId, priorId, { maxBytes: 4096 });
    await runtime.attachments.readAuthorizedSnapshot(currentId, snapshot.id, { maxBytes: 4096 });
    assert.ok(accesses.includes("open"), "authorized discovery, capture and replay opened the bound prior file");
    accesses.length = 0;
    const before = await runtime.policy.effective(currentId);
    assert.ok(before.toolIds.includes("thread-read"));
    const denied = await runtime.policy.resolve({ agentId: currentId, workspace: await runtime.workspace.policyFor(currentId),
      selected: { schemaVersion: 1, id: before.profileId, name: "Revoke thread-read", tools: before.toolIds.filter(tool => tool !== "thread-read"), read: before.read, write: before.write, command: before.command, commandNetwork: before.commandNetwork } });
    await runtime.policy.install(currentId, denied);
    await runtime.sessions.setProfile(currentId, before.profileId, denied.revision);
    const visible = await runtime.transcripts.findVisibleThreads(currentId, "", 100);
    assert.ok(!visible.some(thread => thread.agentId === priorId));
    assert.deepEqual(accesses, [], "denied discovery does not stat or open the prior file");
    await assert.rejects(runtime.attachments.captureThread(currentId, priorId, { maxBytes: 4096 }), error => isUnreadableThreadError(error) && error instanceof Error && error.message === "Thread is not readable by the receiving agent.");
    assert.deepEqual(accesses, [], "denied capture does not stat or open the prior file");
    await assert.rejects(runtime.attachments.readAuthorizedSnapshot(currentId, snapshot.id, { maxBytes: 4096 }), error => isUnreadableThreadError(error) && error instanceof Error && error.message === "Thread is not readable by the receiving agent.");
    assert.deepEqual(accesses, [], "denied stored replay does not stat or open the prior file");
  } finally {
    fs.promises.open = originalOpen;
    fs.promises.lstat = originalLstat;
    await f.close();
  }
});

test("native composition fails closed on an invalid deny pattern or malformed sandbox.json",  { timeout: 20000 }, async () => {
  for (const content of [JSON.stringify({ denyList: { patterns: ["ok.txt", "a//b"] } }), "{not json"]) {
    await mkdir(join(process.cwd(), ".test-tmp"), { recursive: true });
    const agentDir = await mkdtemp(join(process.cwd(), ".test-tmp", "native-agentdir-"));
    await mkdir(join(agentDir, "pi-config")); await writeFile(join(agentDir, "pi-config", "sandbox.json"), content);
    const notices: string[] = [];
    const native = await fixture({ interactive: true, agentDir, notices });
    try {
      await assert.rejects(native.start(), /Native preparation failed: .*Sandbox deny-list configuration is invalid/s);
      assert.equal(native.runtime, undefined, "no runtime (file/bash access) is granted");
      const notice = notices.find(n => /Sandbox deny-list configuration is invalid/.test(n));
      assert.ok(notice, `error surfaced in the TUI: ${JSON.stringify(notices)}`);
      assert.match(notice!, content.startsWith("{not") ? /sandbox\.json is not a valid JSON object/ : /Invalid deny pattern "a\/\/b" in .*sandbox\.json/);
    } finally { await native.close(); await rm(agentDir, { recursive: true, force: true }); }
  }
});

test("native composition loads through ordinary pinned SDK factories; Pi keeps root identity/model/history, files work without command dependencies", { timeout: 20000 }, async () => {
  const f = await fixture();
  try {
    const native = await f.start(); const runtime = f.runtime;
    const root = await runtime.sessions.requireAgent(runtime.scope.agentId);
    assert.equal(root.session.id, native.sessionManager.getSessionId());
    assert.equal(root.session.file, native.sessionManager.getSessionFile());
    assert.equal(root.model.id, native.model!.id);
    assert.equal(f.authCalls, 0); assert.equal(f.offline.requests, 0);
    assert.deepEqual(runtime.scope.configuration.extensionIds, [...EXTENSION_IDS]);
    const result = await runtime.tools.dispatch(root.id, "read", { path: "source.txt" });
    assert.equal(result.isError ?? false, false); assert.match(result.text, /native permitted source/);
    const scope = await runtime.workspace.commandScope(root.id, await runtime.policy.effective(root.id));
    assert.equal(scope.cwd, scope.mounts[0]!.hostPath); assert.deepEqual(scope.env, {});
    assert.ok(scope.mounts.every(mount => mount.hostPath === mount.guestPath));
    const available = await runtime.commands.probe(); assert.equal(available.available, false);
    const recover = runtime.workspace.recover;
    assert.ok(recover, "native recovery is available through the backwards-compatible typed workspace port");
    assert.equal(nativeRecoveryPorts(runtime).recover, recover);
    await assert.rejects(recover("foreign-root", "foreign-journal"), /outside the current native tree/);
    const runner = runtime.runners.for(root.id);
    assert.equal((runner as { capabilities?: { clearQueuedInput: boolean } }).capabilities?.clearQueuedInput, false);
    await assert.rejects(runner.clearQueuedInput(), NativeRootCapabilityError);
    await assert.rejects(runner.promptUntilSettled({ id: "unsupported", agentId: root.id, startedAt: new Date().toISOString() }, { id: "input", text: "not dispatched", intent: "followUp" }), NativeRootCapabilityError);
    assert.equal(f.offline.requests, 0); assert.deepEqual(f.errors, []);
    const metadata = await readFile(join(f.directory, ".harness", "session-policy.json"), "utf8");
    assert.ok(!metadata.includes(f.credential)); assert.ok(!metadata.includes("apiKey"));
  } finally { await f.close(); }
});

test("macOS TUI live roots default to sparse without the sandbox feature", { timeout: 30000, skip: process.platform !== "darwin" }, async () => {
  await mkdir(join(process.cwd(), ".test-tmp"), { recursive: true });
  const agentDir = await mkdtemp(join(process.cwd(), ".test-tmp", "native-darwin-agent-"));
  let defaultOption: boolean | undefined;
  const automatic = await fixture({ interactive: true, agentDir, featureIds: ["edit-review", "tool-profiles", "context-attachments"], composition: { workspaceFactory: async options => {
    defaultOption = options.sparseLiveRoots;
    return createWorkspaceServices(options);
  } } });
  try {
    await automatic.start();
    assert.equal(defaultOption, true, "unforced macOS live TUI enables sparse backing");
    assert.equal((await automatic.runtime.workspace.currentWorkingCopyMetadata!(automatic.runtime.scope.agentId)).liveBacking, "sparse-v1");
    assert.deepEqual(automatic.runtime.scope.configuration.extensionIds, ["edit-review", "tool-profiles", "context-attachments"]);
  } finally { await automatic.close(); await rm(agentDir, { recursive: true, force: true }); }
});

test("custom supervisor and SSH-agent socket settings preserve dense roots", { timeout: 30000 }, async () => {
  await mkdir(join(process.cwd(), ".test-tmp"), { recursive: true });
  const custom = {
    probe: async () => true, verifiedExit: () => undefined, async completion() { return null; },
    launch() { assert.fail("No command should launch during binding"); }, async dispose() {},
  };
  const customAgentDir = await mkdtemp(join(process.cwd(), ".test-tmp", "native-custom-agent-"));
  let customOption: boolean | undefined;
  const customSupervisor = await fixture({ interactive: true, agentDir: customAgentDir, composition: { os: { supervisor: custom }, workspaceFactory: async options => {
    customOption = options.sparseLiveRoots;
    return createWorkspaceServices(options);
  } } });
  try {
    await customSupervisor.start();
    assert.equal(customOption, undefined, "custom supervisor does not opt in implicitly");
    assert.equal((await customSupervisor.runtime.workspace.currentWorkingCopyMetadata!(customSupervisor.runtime.scope.agentId)).liveBacking, undefined);
  } finally { await customSupervisor.close(); await rm(customAgentDir, { recursive: true, force: true }); }

  const agentDir = await mkdtemp(join(process.cwd(), ".test-tmp", "native-ssh-config-"));
  await mkdir(join(agentDir, "pi-config"), { recursive: true });
  await writeFile(join(agentDir, "pi-config", "sandbox.json"), JSON.stringify({ allowSSHAgentSocket: true }));
  let sshOption: boolean | undefined;
  const ssh = await fixture({ interactive: true, agentDir, composition: { workspaceFactory: async options => {
    sshOption = options.sparseLiveRoots;
    return createWorkspaceServices(options);
  } } });
  try {
    await ssh.start();
    assert.equal(sshOption, undefined, "SSH-agent socket opt-in preserves dense backing");
    assert.equal((await ssh.runtime.workspace.currentWorkingCopyMetadata!(ssh.runtime.scope.agentId)).liveBacking, undefined);
  } finally { await ssh.close(); await rm(agentDir, { recursive: true, force: true }); }
});

test("dense live roots stay dense and route resumed model/user Bash through read-only mirrors", { timeout: 30000 }, async () => {
  type Payload = { verifyStart: boolean | string; scope: NativeScope };
  const invocations = new Map<ChildProcess, { payload: Promise<Payload>; done: Promise<number>; finish(): void }>();
  const observed: Payload[] = [];
  let launches = 0;
  const supervisor: NativeSupervisor = {
    probe: async () => true, supportsLiveViews: () => false, verifiedExit: child => invocations.has(child) ? 0 : undefined,
    launch(_file, _args, options) {
      launches++;
      const stdout = new PassThrough(), stderr = new PassThrough(), pipe = new PassThrough();
      const child = Object.assign(new EventEmitter(), { stdout, stderr, stdio: [null, stdout, stderr, pipe] }) as unknown as ChildProcess;
      let finish!: () => void;
      const done = new Promise<number>(resolve => { finish = () => resolve(0); });
      const payload = (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of pipe) chunks.push(Buffer.from(chunk));
        const value = JSON.parse(Buffer.concat(chunks).toString()) as Payload;
        assert.equal(value.scope.cwd, options.cwd);
        observed.push(value);
        finish();
        return value;
      })();
      invocations.set(child, { payload, done, finish });
      return child;
    },
    completion: child => invocations.get(child)!.done,
    async dispose(child) { await invocations.get(child)!.payload; },
  };
  let workspaceStarts = 0;
  const f = await fixture({ interactive: true, featureIds: ["edit-review", "tool-profiles", "context-attachments"], composition: {
    os: { supervisor, systemReadPaths: [], runtimeModule: "data:text/javascript,export const SandboxManager={checkDependencies(){},initialize(){},wrapWithSandbox(){},cleanupAfterCommand(){},reset(){}}" },
    workspaceFactory: async options => {
      workspaceStarts++;
      return createWorkspaceServices({ ...options, ...(workspaceStarts === 1 ? { sparseLiveRoots: false } : { sparseLiveRoots: true }) });
    },
  } });
  try {
    const first = await f.start();
    const root = f.runtime.scope.agentId;
    const original = await f.runtime.workspace.currentWorkingCopyMetadata!(root);
    assert.equal(original.reviewMode, "live");
    assert.equal(original.liveBacking, undefined);
    const originalScope = await f.runtime.workspace.commandScope(root, await f.runtime.policy.effective(root));
    assert.ok(originalScope.mounts.length > 0);
    assert.ok(originalScope.mounts.every(mount => !mount.writable));
    await f.shutdown(first, "resume");

    const resumed = await f.start(first.sessionManager, "resume");
    const runtime = f.runtime;
    const metadata = await runtime.workspace.currentWorkingCopyMetadata!(root);
    assert.equal(metadata.id, original.id);
    assert.equal(metadata.liveBacking, undefined, "resuming a legacy dense copy must not migrate it");
    const scope = await runtime.workspace.commandScope(root, await runtime.policy.effective(root));
    assert.deepEqual(scope, originalScope, "resume preserves the dense read-only mirror route");

    const modelBash = await runtime.tools.dispatch(root, "bash", { command: "true" });
    assert.equal(modelBash.isError ?? false, false, modelBash.text);
    for (const excludeFromContext of [false, true]) {
      const command = `printf ${excludeFromContext ? "bangbang" : "bang"}`;
      const event = await resumed.extensionRunner.emitUserBash({ type: "user_bash", cwd: f.directory, command, excludeFromContext });
      assert.ok(event?.operations);
      const result = await resumed.executeBash(command, undefined, { excludeFromContext, operations: event.operations });
      assert.equal(result.cancelled, false);
    }
    assert.equal(observed.length, 3, "model Bash, !, and !! all reach the verified native backend");
    for (const invocation of observed) {
      assert.equal(invocation.scope.cwd, originalScope.mounts[0]!.hostPath, "worker cwd is the saved read-only mirror");
      assert.equal(invocation.scope.write.length, 1, "only command scratch is writable for dense live backing");
      assert.equal(invocation.scope.write[0], invocation.scope.env.TMPDIR);
      assert.ok(invocation.scope.denyWrite?.includes(f.directory));
    }
    const savedLaunches = launches;
    await writeFile(join(f.directory, "source.txt"), "external permitted-file change\n");
    await assert.rejects(runtime.tools.dispatch(root, "bash", { command: "true" }), /project differs from the read-only test mirror/);
    assert.equal(launches, savedLaunches, "mirror mismatch is detected before supervisor launch");
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

test("native composition exposes a sparse command anchor only to the verified read-only backend", { timeout: 20000 }, async () => {
  const f = await fixture({ interactive: true, composition: {
    workspaceFactory: options => createWorkspaceServices({ ...options, sparseLiveRoots: true, maxFileBytes: 32 }),
    os: { supervisor: {
      probe: async () => true, supportsLiveViews: () => false, verifiedExit: () => undefined,
      launch() { assert.fail("Resolving sparse command scope must not launch."); },
      async completion() { return null; }, async dispose() {},
    } },
  } });
  try {
    await writeFile(join(f.directory, "too-large-to-seed"), Buffer.alloc(4096));
    await f.start();
    const { workspace, policy, scope: { agentId } } = f.runtime;
    const copy = await workspace.currentWorkingCopyMetadata!(agentId);
    assert.equal(copy.liveBacking, "sparse-v1");
    const anchor = copy.roots[0]!.stagedDirectory;
    assert.deepEqual(await workspace.commandScope(agentId, await policy.effective(agentId)), { cwd: anchor, mounts: [], env: {} });
    assert.deepEqual(await readdir(anchor), []);
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

test("native sparse child groups use one exact base per dispatch and retain independent copies after reopen", { timeout: 20000 }, async t => {
  let captures = 0;
  const f = await fixture({ interactive: true, composition: {
    workspaceFactory: async options => {
      const backend = await createWorkspaceServices({ ...options, sparseLiveRoots: true, maxFileBytes: 64 });
      const snapshot = backend.workspace.snapshotPermittedState;
      return { ...backend, workspace: { ...backend.workspace, snapshotPermittedState(id, cancellation) {
        captures++;
        return snapshot(id, cancellation);
      } } };
    },
  } });
  t.after(() => f.close());
  const native = await f.start();
  const runtime = f.runtime;
  const root = runtime.scope.agentId;
  const source = join(f.directory, "source.txt");
  const meta = await runtime.workspace.currentWorkingCopyMetadata!(root);
  assert.equal(meta.liveBacking, "sparse-v1");
  const stage = meta.roots[0]!.stagedDirectory;
  const copies = dirname(dirname(stage));
  const before = await readdir(copies);
  await writeFile(source, Buffer.alloc(65));
  const tasks = [{ task: "ordinary sibling" }, { task: "strict sibling", isolation: "worktree" as const }];
  await assert.rejects(runtime.sessions.registerGroup(root, tasks, "blocking"), /expected committed Git checkout/);
  assert.deepEqual(await readdir(copies), before);
  assert.equal(captures, 0);
  await writeFile(source, "standalone old snapshot\n");
  const standalone = await runtime.workspace.snapshotPermittedState(root);
  await writeFile(source, "first dispatch\n");
  const controller = new SubagentController({ services: runtime, reportError: error => assert.fail(String(error)) });
  await assert.rejects(controller.spawnGroup(root, tasks), /expected committed Git checkout/);
  assert.equal(captures, 2, "the controller captures its supplied base, then strict preflight rejects before staging");
  const group = await controller.spawnGroup(root, [{ task: "one" }, { task: "two" }], "blocking", undefined,
    async () => { await writeFile(source, "second dispatch\n"); });
  assert.equal(captures, 3);
  assert.equal(group.results?.length, 2);
  assert.ok(group.results?.every(result => !result.error && result.outcome?.status === "completed"), JSON.stringify(group.results));
  const stagedCopies = async (rt: HarnessRuntime, ids: readonly string[], expected: string) => {
    const idsOnDisk = new Set<string>();
    for (const id of ids) {
      const child = await rt.workspace.currentWorkingCopyMetadata!(id);
      assert.equal(child.kind, "directory");
      assert.ok(!idsOnDisk.has(child.id));
      idsOnDisk.add(child.id);
      assert.equal(await readFile(join(child.roots[0]!.stagedDirectory, "source.txt"), "utf8"), expected);
    }
    return [...idsOnDisk];
  };
  const firstCopies = await stagedCopies(runtime, group.childIds, "first dispatch\n");
  const [childId] = group.childIds;
  await assert.rejects(runtime.workspace.createChildCopy(childId!, standalone, await runtime.policy.effective(childId!)), /differs from broker-prepared snapshot/);
  const second = await runtime.sessions.registerGroup(root, [{ task: "three" }, { task: "four" }], "blocking");
  assert.equal(captures, 4);
  const secondCopies = await stagedCopies(runtime, second.childIds, "second dispatch\n");
  assert.deepEqual(await readdir(stage), []);
  await f.shutdown(native, "resume");
  await writeFile(source, "edited before reopening\n");
  await f.start(native.sessionManager, "resume");
  assert.deepEqual(await stagedCopies(f.runtime, group.childIds, "first dispatch\n"), firstCopies);
  assert.deepEqual(await stagedCopies(f.runtime, second.childIds, "second dispatch\n"), secondCopies);
  const reopened = await f.runtime.runners.openExistingSession(childId!);
  assert.equal(reopened.agentId, childId);
  assert.equal(captures, 4);
  assert.deepEqual(await readdir(stage), []);
});

test("persistent sparse user_bash keeps Escape quiet unless sandbox cleanup fails", { timeout: 20000 }, async t => {
  type Payload = { verifyStart: string; scope: NativeScope };
  const invocations = new Map<ChildProcess, { payload: Promise<Payload>; done: Promise<null>; finish(): void }>();
  let phase: "normal" | "supervisor" | "scratch" | "staging" = "normal";
  let launches = 0;
  let observed: (payload: Payload) => void;
  const supervisor: NativeSupervisor = {
    probe: async () => true, supportsLiveViews: () => false, verifiedExit: () => undefined,
    launch(_file, _args, options) {
      launches++;
      const stdout = new PassThrough(), stderr = new PassThrough(), pipe = new PassThrough();
      const child = Object.assign(new EventEmitter(), { stdout, stderr, stdio: [null, stdout, stderr, pipe] }) as unknown as ChildProcess;
      let finish!: () => void;
      const done = new Promise<null>(resolve => { finish = () => resolve(null); });
      const payload = (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of pipe) chunks.push(Buffer.from(chunk));
        const payload = JSON.parse(Buffer.concat(chunks).toString()) as Payload;
        assert.equal(payload.scope.cwd, options.cwd);
        observed(payload);
        return payload;
      })();
      void payload.catch(finish);
      invocations.set(child, { payload, done, finish });
      return child;
    },
    completion: child => invocations.get(child)!.done,
    async dispose(child) {
      const invocation = invocations.get(child)!;
      await invocation.payload;
      invocation.finish();
      if (phase === "supervisor") throw new Error("private fixture teardown details");
    },
  };
  const native = nativeSafety(), clear = native.clearCommandScratch, pin = native.pin;
  let failView: string | undefined;
  t.mock.method(native, "clearCommandScratch", (fd: number) => {
    if (phase === "scratch") throw new Error("private fixture scratch details");
    clear(fd);
  });
  t.mock.method(native, "pin", (path: string) => {
    if (phase === "staging" && path === failView) throw new Error("private fixture view details");
    return pin(path);
  });
  const notices: string[] = [];
  const f = await fixture({ interactive: true, confirm: true, notices, composition: {
    workspaceFactory: options => createWorkspaceServices({ ...options, sparseLiveRoots: true }),
    os: { supervisor, systemReadPaths: [], runtimeModule: "data:text/javascript,export const SandboxManager={checkDependencies(){},initialize(){},wrapWithSandbox(){},cleanupAfterCommand(){},reset(){}}" },
  } });
  const retained = new Set<string>();
  try {
    const session = await f.start();
    assert.ok(session.sessionManager.getSessionFile());
    const command = "touch native-host-fallback";
    for (const kind of ["normal", "supervisor", "scratch", "staging"] as const) {
      phase = kind;
      const delivered = new Promise<Payload>(resolve => { observed = resolve; });
      const event = await session.extensionRunner.emitUserBash({ type: "user_bash", cwd: f.directory, command, excludeFromContext: false });
      assert.ok(event?.operations);
      const run = session.executeBash(command, undefined, { operations: event.operations });
      const { verifyStart, scope } = await Promise.race([delivered, run.then(() => assert.fail("Persistent user_bash did not launch"))]);
      const scratch = dirname(scope.env.TMPDIR!), view = dirname(scope.cwd);
      retained.add(scratch); retained.add(view);
      if (kind === "staging") failView = view;
      assert.equal(verifyStart, "read-only");
      assert.deepEqual(scope.write, [scope.env.TMPDIR]);
      assert.notEqual(scope.cwd, f.directory);
      session.abortBash();
      const result = await run;
      assert.equal(result.cancelled, true);
      assert.ok(!result.output.includes("private fixture"));
      if (kind === "supervisor" || kind === "scratch") assert.equal((await stat(scratch)).mode & 0o777, 0o700);
      else await assert.rejects(stat(scratch), { code: "ENOENT" });
      if (kind === "supervisor" || kind === "staging") assert.equal((await stat(view)).mode & 0o777, 0o700);
      else await assert.rejects(stat(view), { code: "ENOENT" });
      const cleanup = notices.filter(text => text.includes("Command cleanup failed"));
      assert.equal(cleanup.length, launches - 1);
      assert.ok(cleanup.every(text => !text.includes(scope.cwd) && !text.includes("private fixture")));
      if (kind === "supervisor") assert.match(cleanup.at(-1)!, /scratch and the private command view were left untouched/);
      if (kind === "scratch") assert.match(cleanup.at(-1)!, /could not remove temporary scratch/);
      if (kind === "staging") assert.match(cleanup.at(-1)!, /could not remove the private command view/);
    }
    assert.equal(launches, 4);
    assert.equal(existsSync(join(f.directory, "native-host-fallback")), false);
    assert.deepEqual(f.errors, []);
  } finally {
    phase = "normal";
    try { await f.close(); }
    finally { for (const path of retained) await rm(path, { recursive: true, force: true }); }
  }
});

test("native root uses public send/settled controls, records supervised completion and a read-only visible assistant projection", { timeout: 20000 }, async () => {
  const f = await fixture();
  try {
    const native = await f.start(); const runtime = f.runtime; const id = runtime.scope.agentId;
    const receipt = await runtime.runners.for(id).submit({ id: "native-request-1", text: "ordinary native prompt", intent: "followUp" });
    assert.equal(receipt.disposition, "started");
    await until(async () => (await runtime.sessions.requireAgent(id)).status === "completed");
    assert.equal(f.offline.requests, 1);
    const branch = native.sessionManager.getBranch();
    assert.ok(branch.some(entry => entry.type === "message" && entry.message.role === "user"));
    const through = await runtime.transcripts.lastCompletedEntry(id, id);
    const visible = await runtime.transcripts.readVisibleMessagesThrough(id, id, through, 10000);
    assert.deepEqual(visible.messages.map(message => message.role), ["assistant"]);
    assert.match(visible.messages[0]!.text, /offline response/);
    await runtime.runners.for(id).submit({ id: "native-request-1", text: "ordinary native prompt", intent: "followUp" });
    assert.equal(f.offline.requests, 1);
    const metadata = await readFile(join(f.directory, ".harness", "session-policy.json"), "utf8");
    const transcript = await readFile(native.sessionManager.getSessionFile()!, "utf8");
    assert.ok(!metadata.includes(f.credential)); assert.ok(!transcript.includes(f.credential)); assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

test("native child auth facade delegates public configured auth/OAuth and explicitly refuses unsupported runtime operations", { timeout: 20000 }, async () => {
  const f = await fixture();
  try {
    const native = await f.start();
    // This context is produced by Pi, not a forged root host or copied auth store.
    const models = nativeChildModelRuntime(f.context.modelRegistry);
    assert.equal(models.getModel(native.model!.provider, native.model!.id), native.model);
    assert.equal(models.isUsingOAuth(native.model!.provider), true);
    assert.throws(() => models.registerProvider("no-mutation", {}), /Unsupported public native child/);
    const auth = await models.getAuth(native.model!);
    assert.equal(auth?.auth.apiKey, f.credential); assert.equal(f.authCalls, 1); assert.equal(f.offline.requests, 0);
  } finally { await f.close(); }
});

test("native controlled child live text is authorized as an exact run and assistant message snapshot", { timeout: 20000 }, async () => {
  let pushDelta!: (delta: string) => void;
  const f = await fixture({ streamText: true, onTextDelta(push) { pushDelta = push; } });
  try {
    await f.start(); const runtime = f.runtime, rootId = runtime.scope.agentId;
    const group = await runtime.sessions.registerGroup(rootId, [{ task: "ordinary offline child task" }], "blocking");
    const childId = group.childIds[0]!;
    const run = await runtime.sessions.createRun(childId, { notifyParent: false });
    const child = await runtime.sessions.requireAgent(childId);
    const runner = await runtime.runners.startChild({ agent: child, run, parentCeiling: await runtime.policy.effective(rootId),
      scope: { ...runtime.scope, agentId: childId, parentId: rootId, workingCopyId: child.workingCopyId, policyRevision: child.policyRevision } });
    const changes: unknown[] = [];
    const off = runtime.events.subscribe("child.live.changed", change => changes.push(change));
    f.offline.hold = true;
    await runtime.sessions.setStatus(childId, "running");
    const pending = runner.promptUntilSettled(run, { id: "native-child-input-1", text: "ordinary offline child task", intent: "followUp" });
    const read = runtime.native!.readLiveChildText!;
    try {
      await until(() => changes.length > 0);
      assert.deepEqual(changes[0], { agentId: childId, runId: run.id });
      assert.equal(await read(childId, "stale"), undefined);
      assert.equal(await read(rootId, run.id), undefined);
      assert.equal(await read(childId, run.id), "offline response");
      const requireReadable = runtime.transcripts.requireReadable.bind(runtime.transcripts);
      const firstMessageRead = gate(), finishFirstRead = gate();
      runtime.transcripts.requireReadable = async (...args) => {
        firstMessageRead.open(); await finishFirstRead.promise;
        return requireReadable(...args);
      };
      try {
        const inFlight = read(childId, run.id);
        await firstMessageRead.promise;
        assert.equal((await runner.queueForRun!(run.id, { id: "continuation", text: "same-run continuation", intent: "followUp" })).disposition, "queued");
        f.offline.pending.shift()!();
        runtime.transcripts.requireReadable = requireReadable;
        await until(async () => f.offline.requests === 2 && await read(childId, run.id) === "offline response");
        finishFirstRead.open();
        assert.equal(await inFlight, undefined, "the next assistant message cannot validate a snapshot of the prior one, even with identical text");
      } finally { finishFirstRead.open(); runtime.transcripts.requireReadable = requireReadable; }
      const checking = gate(), continueRead = gate();
      runtime.transcripts.requireReadable = async (...args) => {
        checking.open(); await continueRead.promise;
        return requireReadable(...args);
      };
      try {
        const inFlight = read(childId, run.id);
        await checking.promise;
        pushDelta(" unvalidated suffix");
        continueRead.open();
        assert.equal(await inFlight, undefined, "text that changed during provenance/access checks must not be returned");
      } finally { runtime.transcripts.requireReadable = requireReadable; }
    } finally { f.offline.releaseAll(); off(); }
    const outcome = await pending;
    assert.equal(await read(childId, run.id), undefined);
    assert.equal(outcome.status, "completed");
    await runtime.sessions.recordOutcome(outcome, { notifyParent: false });
    assert.equal(f.offline.requests, 2);
    const saved = await readFile(child.session.file!, "utf8");
    assert.match(saved, /ordinary offline child task/); assert.ok(!saved.includes(f.credential));
    await runner.close();
    const reopened = await runtime.runners.openExistingSession(childId);
    const receipt = await reopened.submit({ id: "native-child-input-2", text: "explicit followup after reopen", intent: "followUp" });
    assert.equal(receipt.disposition, "started");
    await until(async () => (await runtime.sessions.requireAgent(childId)).status === "completed");
    const persisted = await runtime.sessions.requireAgent(childId);
    assert.deepEqual(persisted.session, child.session); assert.equal(persisted.workingCopyId, child.workingCopyId);
    const transcript = await readFile(child.session.file!, "utf8");
    const lines = transcript.trim().split("\n").map(line => JSON.parse(line));
    assert.equal(lines.filter(entry => entry.type === "message" && entry.message.role === "user").length, 3);
    assert.match(transcript, /explicit followup after reopen/); assert.ok(!transcript.includes(f.credential));
    assert.equal((await runtime.sessions.pendingResults(rootId)).length, 1);
  } finally { await f.close(); }
});

test("native controlled child emits ephemeral exact-run metrics that reset per run and carry no content", { timeout: 20000 }, async () => {
  const f = await fixture();
  try {
    await f.start(); const runtime = f.runtime, rootId = runtime.scope.agentId;
    const group = await runtime.sessions.registerGroup(rootId, [{ task: "metrics offline child task" }], "blocking");
    const childId = group.childIds[0]!;
    const events: import("../../core/runtime/index.ts").ChildRunMetrics[] = [];
    const off = runtime.events.subscribe("child.metrics.changed", event => events.push(event));
    try {
      const runOnce = async (inputId: string) => {
        const run = await runtime.sessions.createRun(childId, { notifyParent: false });
        const child = await runtime.sessions.requireAgent(childId);
        const runner = await runtime.runners.startChild({ agent: child, run, parentCeiling: await runtime.policy.effective(rootId),
          scope: { ...runtime.scope, agentId: childId, parentId: rootId, workingCopyId: child.workingCopyId, policyRevision: child.policyRevision } });
        await runtime.sessions.setStatus(childId, "running");
        const outcome = await runner.promptUntilSettled(run, { id: inputId, text: "metrics offline child task", intent: "followUp" });
        await runtime.sessions.recordOutcome(outcome, { notifyParent: false });
        await runner.close();
        return run.id;
      };
      const first = await runOnce("metrics-input-1");
      const mine = events.filter(event => event.runId === first);
      assert.ok(mine.length >= 2 && mine.every(event => event.agentId === childId));
      assert.equal(mine[0]!.tokens, 0); assert.equal(mine[0]!.activity, "thinking");
      const final = mine.at(-1)!;
      assert.equal(final.tokens, 2, "sum of provider usage.totalTokens"); assert.equal(final.toolUses, 0);
      assert.equal(final.activity, "idle"); assert.ok(final.endedAt! >= final.startedAt);
      assert.ok(!JSON.stringify(events).includes("offline response"), "no assistant text, args or results");
      assert.deepEqual(Object.keys(final).sort(), ["activity", "agentId", "endedAt", "runId", "startedAt", "tokens", "toolUses"]);
      const second = await runOnce("metrics-input-2");
      assert.notEqual(second, first);
      const next = events.filter(event => event.runId === second);
      assert.equal(next[0]!.tokens, 0, "counters reset for a resumed/new run");
      assert.equal(next.at(-1)!.tokens, 2);
      assert.equal(events.filter(event => event.agentId === rootId).length, 0, "the root is never metered");
    } finally { off(); }
  } finally { await f.close(); }
});

test("child Stop interrupts a real native run while an active input hook is held", { timeout: 20000 }, async () => {
  const f = await fixture();
  const held = gate(), releaseHeld = gate(), replacementPreflight = gate(), releaseReplacement = gate();
  const stalePreflight = gate(), releaseStale = gate();
  try {
    await f.start();
    const { runtime, offline } = f, rootId = runtime.scope.agentId;
    const stream = offline.models.streamSimple;
    offline.models.streamSimple = (model, context, options) => {
      const result = stream(model, context, options);
      options?.signal?.addEventListener("abort", () => offline.releaseAll(), { once: true });
      return result;
    };
    const group = await runtime.sessions.registerGroup(rootId, [{ task: "first active child run" }], "blocking");
    const id = group.childIds[0]!;
    const run = await runtime.sessions.createRun(id);
    const agent = await runtime.sessions.requireAgent(id);
    const runner = await runtime.runners.startChild({ agent, run, parentCeiling: await runtime.policy.effective(rootId),
      scope: { ...runtime.scope, agentId: id, parentId: rootId, workingCopyId: agent.workingCopyId, policyRevision: agent.policyRevision } });
    offline.hold = true;
    await runtime.sessions.setStatus(id, "running");
    const initial = runner.promptUntilSettled(run, { id: "initial-child", text: "first active child run", intent: "followUp" });
    await until(() => offline.pending.length === 1);

    let calls = 0, abandoned = 0;
    const drafts = runtime.attachments.draftReferences!.bind(runtime.attachments);
    runtime.attachments.draftReferences = async agentId => {
      const inputId = currentManagedInput()?.id;
      if (agentId === id && inputId === "held-child-send") {
        calls++;
        registerManagedInputAbandon(() => runtime.sessions.withInputLock(id, async () => { abandoned++; }));
        held.open(); await releaseHeld.promise;
      } else if (agentId === id && inputId === "replacement-child-send") {
        replacementPreflight.open(); await releaseReplacement.promise;
      } else if (agentId === id && inputId === "stale-policy-send") {
        stalePreflight.open(); await releaseStale.promise;
      }
      return drafts(agentId);
    };
    const accepted: string[] = [];
    runtime.events.subscribe("input.accepted", receipt => { if (receipt.agentId === id) accepted.push(receipt.id); });
    const send = runtime.native!.sendChildInput!;
    const dispatch = new AbortController();
    const pending = send(id, { id: "held-child-send", text: "never enqueue me", intent: "steer" }, run.id, { signal: dispatch.signal });
    const rejected = assert.rejects(pending, /aborted/i);
    await held.promise;
    dispatch.abort();
    let stopped = false;
    const stopping = stopChild(runtime, id, () => runtime.sessions.requireAgent(id), run.id).then(() => { stopped = true; });
    await Promise.race([stopping, until(() => stopped)]);
    assert.equal((await initial).status, "interrupted");
    assert.equal((await runtime.sessions.latestOutcome?.(id))?.runId, run.id);
    assert.equal(abandoned, 0, "Stop does not wait on the held, never-enqueued hook");

    offline.hold = true;
    const caller = new AbortController();
    const next = send(id, { id: "replacement-child-send", text: "replacement run", intent: "followUp" }, { idleAfterRunId: run.id }, { signal: caller.signal });
    await replacementPreflight.promise;
    const replacement = await runtime.sessions.requireAgent(id);
    assert.ok(replacement.activeRunId); assert.notEqual(replacement.activeRunId, run.id);
    caller.abort(); releaseReplacement.open();
    assert.deepEqual(await next, { agentId: id, id: "replacement-child-send", disposition: "started" });
    await until(() => offline.pending.length === 1);
    releaseHeld.open(); await rejected;
    assert.equal(calls, 1); assert.equal(abandoned, 1);
    assert.deepEqual(accepted, ["replacement-child-send"]);
    assert.deepEqual(await runtime.sessions.readDraft(id), []);
    assert.equal((await runtime.sessions.requireAgent(id)).activeRunId, replacement.activeRunId);

    const stale = assert.rejects(send(id, { id: "stale-policy-send", text: "discard old authority", intent: "steer" }, replacement.activeRunId), /resources or authority changed/);
    await stalePreflight.promise;
    const refreshed = await refreshNativeProfile(runtime, id);
    assert.notEqual(refreshed.policyRevision, replacement.policyRevision);
    releaseStale.open(); await stale;
    assert.deepEqual(accepted, ["replacement-child-send"]);

    const followup = await send(id, { id: "replacement-queue", text: "accepted follow-up", intent: "followUp" }, replacement.activeRunId);
    assert.deepEqual(followup, { agentId: id, id: "replacement-queue", disposition: "queued" });
    offline.releaseAll();
    await until(async () => (await runtime.sessions.requireAgent(id)).status === "completed");
    const saved = await readFile(agent.session.file!, "utf8");
    assert.match(saved, /accepted follow-up/);
    assert.doesNotMatch(saved, /never enqueue me|discard old authority/);
  } finally { releaseHeld.open(); releaseReplacement.open(); releaseStale.open(); await f.close(); }
});

test("native active enqueue rejects a policy rotation after the final admission snapshots", { timeout: 20000 }, async t => {
  for (const rotate of ["child", "ancestor"] as const) await t.test(rotate, async () => {
    const f = await fixture();
    const captured = gate(), release = gate();
    let restore = () => {};
    try {
      await f.start();
      const { runtime, offline } = f, rootId = runtime.scope.agentId;
      const parent = (await runtime.sessions.registerGroup(rootId, [{ task: "parent" }], "blocking")).childIds[0]!;
      const id = (await runtime.sessions.registerGroup(parent, [{ task: "leaf" }], "blocking")).childIds[0]!;
      const agent = await runtime.sessions.requireAgent(id);
      const copy = await runtime.workspace.currentWorkingCopy(id);
      await createSessionFile(runtime.scope.configuration.privateStoreDirectory, agent.session.file!, agent.session.id, copy.roots[0]!.stagedDirectory);
      offline.hold = true;
      const send = runtime.native!.sendChildInput!;
      const start = await send(id, { id: "initial", text: "active leaf", intent: "followUp" }, { idleAfterRunId: null });
      assert.equal(start.disposition, "started");
      await until(() => offline.pending.length === 1);
      const runId = (await runtime.sessions.requireAgent(id)).activeRunId;
      assert.ok(runId);
      const accepted: string[] = [];
      const off = runtime.events.subscribe("input.accepted", receipt => { if (receipt.agentId === id) accepted.push(receipt.id); });
      const input = { id: "rotated-input", text: "must not reach the native queue", intent: "steer" as const };
      const guard = runtime.policy.withCurrentRevisions;
      assert.ok(guard);
      if (rotate === "child") {
        delete runtime.policy.withCurrentRevisions;
        try { await assert.rejects(send(id, input, runId), /broker cannot fence/); }
        finally { runtime.policy.withCurrentRevisions = guard; }
      }

      const { withInputLock, requireAgent } = runtime.sessions;
      const { effective } = runtime.policy;
      let childLocks = 0, parentReads = 0, finalAdmission = false;
      runtime.sessions.withInputLock = (agentId, action) => {
        const final = agentId === id && ++childLocks === 2;
        return withInputLock(agentId, async () => {
          finalAdmission = final;
          try { return await action(); } finally { finalAdmission = false; }
        });
      };
      runtime.sessions.requireAgent = async agentId => {
        const record = await requireAgent(agentId);
        // The first parent read walks ownership; the second follows policy capture in validate().
        if (rotate === "child" && finalAdmission && agentId === parent && ++parentReads === 2) { captured.open(); await release.promise; }
        return record;
      };
      runtime.policy.effective = async agentId => {
        const snapshot = await effective(agentId);
        if (rotate === "ancestor" && finalAdmission && agentId === rootId) { captured.open(); await release.promise; }
        return snapshot;
      };
      restore = () => {
        runtime.sessions.withInputLock = withInputLock; runtime.sessions.requireAgent = requireAgent; runtime.policy.effective = effective; off();
      };
      const rejected = assert.rejects(send(id, input, runId), /policy revision changed before admission/);
      await captured.promise;
      const rotatedId = rotate === "child" ? id : rootId;
      const revision = (await effective(rotatedId)).revision;
      const rotated = await refreshNativeProfile(runtime, rotatedId);
      assert.notEqual(rotated.policyRevision, revision);
      release.open(); await rejected;
      assert.deepEqual(accepted, []);
      assert.deepEqual(await runtime.runners.for(id).clearQueuedInput(), []);
      offline.releaseAll();
      await until(async () => (await requireAgent(id)).status === "completed");
      assert.equal(offline.requests, 1);
      assert.doesNotMatch(await readFile(agent.session.file!, "utf8"), /must not reach the native queue/);
    } finally { release.open(); restore(); await f.close(); }
  });
});

test("child Stop checks the dialog under lock, including unattached startup, then finalizes without the dialog", { timeout: 20000 }, async () => {
  const f = await fixture();
  const startupWaiting = gate(), releaseStartup = gate(), aborting = gate(), releaseAbort = gate();
  let controller: SubagentController | undefined;
  try {
    await f.start();
    const runtime = f.runtime, rootId = runtime.scope.agentId;
    let childLocks = 0;
    const held = new Set<string>();
    const sessions = { ...runtime.sessions, async withInputLock<T>(id: string, action: () => Promise<T>) {
      if (id !== rootId && ++childLocks === 2) { startupWaiting.open(); await releaseStartup.promise; }
      return runtime.sessions.withInputLock(id, async () => {
        held.add(id);
        try { return await action(); } finally { held.delete(id); }
      });
    } };
    const services = { ...runtime, sessions };
    const reported: unknown[] = [];
    controller = new SubagentController({ services, reportError(error) { reported.push(error); } });
    const { childIds: [id] } = await controller.spawnGroup(rootId, [{ task: "stop before attach" }], "async");
    assert.ok(id);
    await startupWaiting.promise;
    const starting = await sessions.requireAgent(id);
    assert.equal(starting.status, "starting");
    assert.ok(starting.activeRunId);
    let ownershipChecks = 0;
    const requireOwned = async () => {
      ownershipChecks++;
      const child = await sessions.requireAgent(id);
      assert.equal(child.parentId, rootId);
      return child;
    };
    const staleView = new AbortController();
    let guardChecks = 0;
    const beforeStop = () => { assert.ok(held.has(id)); guardChecks++; staleView.signal.throwIfAborted(); };
    await assert.rejects(stopChild(services, id, requireOwned, "older-run", beforeStop), /run changed/);
    assert.equal(guardChecks, 0);
    const locked = gate(), releaseLock = gate();
    const blocker = runtime.sessions.withInputLock(id, async () => { locked.open(); await releaseLock.promise; });
    await locked.promise;
    const denied = assert.rejects(stopChild(services, id, requireOwned, starting.activeRunId, beforeStop), { name: "AbortError" });
    staleView.abort(); releaseLock.open();
    await Promise.all([blocker, denied]);
    assert.equal(guardChecks, 1);
    assert.equal((await sessions.requireAgent(id)).status, "starting");
    assert.equal(await sessions.latestOutcome?.(id), undefined);

    await stopChild(services, id, requireOwned, starting.activeRunId);
    assert.equal((await sessions.latestOutcome?.(id))?.runId, starting.activeRunId);
    releaseStartup.open();
    await controller.waitForBackground();
    assert.equal(f.offline.requests, 0);

    const active = await sessions.createRun(id);
    await sessions.setStatus(id, "running");
    const runningServices = { ...services, runners: { ...services.runners, for(childId: string) {
      return { ...services.runners.for(childId), async clearQueuedInput() { return []; },
        async abortAndWait() { aborting.open(); await releaseAbort.promise; } };
    } } };
    const view = new AbortController();
    const readsBeforeStop = ownershipChecks;
    const stopping = stopChild(runningServices, id, requireOwned, active.id, () => { assert.ok(held.has(id)); guardChecks++; view.signal.throwIfAborted(); });
    await Promise.race([aborting.promise, stopping.then(() => assert.fail("Stop completed without awaiting runner abort"))]);
    assert.equal((await sessions.requireAgent(id)).status, "stopping");
    assert.equal(ownershipChecks, readsBeforeStop + 1);
    view.abort(); releaseAbort.open();
    await stopping;
    assert.equal(ownershipChecks, readsBeforeStop + 2);
    assert.equal(guardChecks, 2);
    assert.equal((await sessions.requireAgent(id)).status, "interrupted");
    assert.equal((await sessions.latestOutcome?.(id))?.runId, active.id);
    assert.deepEqual(reported, []);
  } finally { releaseStartup.open(); releaseAbort.open(); await controller?.dispose(); await f.close(); }
});

test("native controlled model tools execute scoped aliases and delegate to level three without host tools or depth escalation", { timeout: 30000 }, async () => {
  const f = await fixture({ interactive: true });
  let unsubscribe = () => {};
  try {
    await f.start(); const runtime = f.runtime, rootId = runtime.scope.agentId;
    const { SubagentController, createSubagentsTool } = await import("../../extensions/subagents/index.ts");
    const reported: unknown[] = [];
    const controller = new SubagentController({ services: runtime, reportError(error) { reported.push(error); } });
    runtime.tools.register(createSubagentsTool(controller, runtime)); await refreshNativeProfile(runtime);
    const require = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
    const aiPath = require.resolve.paths("@earendil-works/pi-ai")?.map(directory => join(directory, "@earendil-works/pi-ai/dist/index.js")).find(existsSync);
    assert.ok(aiPath);
    const ai = await import(pathToFileURL(aiPath).href) as { createAssistantMessageEventStream(): ReturnType<ModelRuntime["streamSimple"]> };
    type Assistant = Awaited<ReturnType<ModelRuntime["completeSimple"]>>;
    const observations: { task: string; names: string[] }[] = [];
    const denied: string[] = [];
    f.offline.models.streamSimple = (model, context) => {
      const user = context.messages.find(message => message.role === "user");
      assert.ok(user);
      const task = typeof user.content === "string" ? user.content : user.content.filter(part => part.type === "text").map(part => part.text).join("\n");
      const third = task === "native level three";
      observations.push({ task, names: (context.tools ?? []).map(tool => tool.name) });
      const result = (id: string) => context.messages.find(message => message.role === "toolResult" && message.toolCallId === id);
      let content: Assistant["content"];
      if (!result("scoped-read")) content = [
        { type: "toolCall", id: "scoped-read", name: "read", arguments: { path: "source.txt" } },
        { type: "toolCall", id: "scoped-list", name: "ls", arguments: { path: "." } },
        { type: "toolCall", id: "scoped-find", name: "find", arguments: { path: ".", pattern: "*.txt" } },
        { type: "toolCall", id: "scoped-grep", name: "grep", arguments: { path: ".", pattern: "native" } },
      ];
      else if (!result("nested-delegation")) {
        for (const id of ["scoped-read", "scoped-list", "scoped-find", "scoped-grep"]) {
          const read = result(id); assert.equal(read?.role, "toolResult");
          if (read?.role === "toolResult") { assert.equal(read.isError, false, JSON.stringify(read)); assert.match(JSON.stringify(read.content), /source|native/); }
        }
        content = [{ type: "toolCall", id: "nested-delegation", name: "agent", arguments: { prompt: third ? "forbidden level four" : "native level three", description: "nested delegation" } }];
      } else if (third && !result("unknown-host-tool")) {
        const depth = result("nested-delegation");
        assert.ok(depth?.role === "toolResult" && depth.isError); assert.match(JSON.stringify(depth.content), /Tool agent not found/);
        denied.push("depth");
        content = [
          { type: "toolCall", id: "unknown-host-tool", name: "native_unmanaged_exec", arguments: { command: "must never execute" } },
          { type: "toolCall", id: "absolute-host-read", name: "read", arguments: { path: "/etc/passwd" } },
        ];
      } else {
        if (third) {
          for (const id of ["unknown-host-tool", "absolute-host-read"]) {
            const blocked = result(id); assert.ok(blocked?.role === "toolResult" && blocked.isError, JSON.stringify(blocked));
            denied.push(id);
          }
        } else {
          const nested = result("nested-delegation"); assert.ok(nested?.role === "toolResult" && !nested.isError, JSON.stringify(nested));
          assert.match(JSON.stringify(nested.content), /native level three complete/);
        }
        content = [{ type: "text", text: third ? "native level three complete" : "native level two complete" }];
      }
      const message: Assistant = { role: "assistant", api: model.api, provider: model.provider, model: model.id, content,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: content.some(part => part.type === "toolCall") ? "toolUse" : "stop", timestamp: Date.now() };
      const stream = ai.createAssistantMessageEventStream(); stream.push({ type: "start", partial: message });
      stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message }); stream.end(message); return stream;
    };
    const approvalJobs: Promise<unknown>[] = [];
    // Script the explicit root-user approval boundary, not an authority bypass.
    // Each grant approves exactly one requested delegation operation (`command: "prompt"`).
    unsubscribe = runtime.events.subscribe("approval.requested", approval => {
      assert.equal(approval.binding.operation, "delegate"); assert.notEqual(approval.binding.agentId, rootId);
      const job = runtime.approvals.resolve(rootId, approval.id, approval.binding, "approve");
      approvalJobs.push(job); void job.catch(error => { reported.push(error); });
    });
    const group = await controller.spawnGroup(rootId, [{ task: "native level two" }], "blocking");
    await Promise.all(approvalJobs);
    const modelErrors: string[] = [];
    for (const agent of (await runtime.sessions.listAgents(rootId)).filter(agent => agent.parentId)) {
      for (const line of (await readFile(agent.session.file!, "utf8")).trim().split("\n")) {
        const entry = JSON.parse(line); if (entry.message?.errorMessage) modelErrors.push(entry.message.errorMessage);
      }
    }
    assert.equal(group.results?.[0]?.outcome?.status, "completed", JSON.stringify({ results: group.results, modelErrors, observations, reported }));
    assert.equal(group.results?.[0]?.outcome?.summary, "native level two complete");
    const agents = await runtime.sessions.listAgents(rootId); assert.equal(agents.length, 3);
    const second = agents.find(agent => agent.level === 2), third = agents.find(agent => agent.level === 3);
    assert.ok(second && third); assert.equal(third.parentId, second.id);
    assert.notEqual(second.workingCopyId, third.workingCopyId); assert.notEqual(second.session.id, third.session.id);
    assert.equal(approvalJobs.length, 1, "the level-two \"prompt\" profile approves its one delegation"); assert.deepEqual(denied, ["depth", "unknown-host-tool", "absolute-host-read"]);
    assert.ok(observations.every(item => ["read", "ls", "grep", "find"].every(name => item.names.includes(name)) &&
      item.names.includes("agent") === (item.task !== "native level three")), JSON.stringify(observations));
    assert.ok(observations.every(item => !item.names.includes("native_unmanaged_exec")));
    assert.deepEqual(f.errors, []);
    assert.deepEqual(reported, []);
    await controller.dispose();
  } finally { unsubscribe(); await f.close(); }
});

test("full broker restart retains the native root tree and explicitly reopens child history without rerunning tasks", { timeout: 20000 }, async () => {
  const f = await fixture();
  try {
    const first = await f.start(); let runtime = f.runtime; const rootId = runtime.scope.agentId;
    const group = await runtime.sessions.registerGroup(rootId, [{ task: "persist before native broker restart" }], "blocking");
    const id = group.childIds[0]!; const run = await runtime.sessions.createRun(id, { notifyParent: false });
    const child = await runtime.sessions.requireAgent(id);
    const runner = await runtime.runners.startChild({ agent: child, run, parentCeiling: await runtime.policy.effective(rootId), scope: { ...runtime.scope, agentId: id, parentId: rootId, workingCopyId: child.workingCopyId, policyRevision: child.policyRevision } });
    await runtime.sessions.recordOutcome(await runner.promptUntilSettled(run, { id: "before-restart", text: child.task, intent: "followUp" }), { notifyParent: false });
    await f.shutdown(first, "resume");
    // Historical display metadata is inert; it neither grants replay authority nor creates new cards.
    SessionManager.open(child.session.file!).appendCustomEntry("harness.agents-view.card.v1", { text: "legacy display only" });
    const requests = f.offline.requests;
    await f.start(first.sessionManager, "resume"); runtime = f.runtime;
    assert.equal(runtime.scope.agentId, rootId); assert.equal(f.offline.requests, requests);
    const reopened = await runtime.runners.openExistingSession(id);
    assert.equal(f.offline.requests, requests);
    await reopened.submit({ id: "after-restart", text: "explicit native child followup", intent: "followUp" });
    await until(async () => (await runtime.sessions.requireAgent(id)).status === "completed");
    const current = await runtime.sessions.requireAgent(id);
    assert.deepEqual(current.session, child.session); assert.equal(current.workingCopyId, child.workingCopyId);
    const lines = (await readFile(child.session.file!, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    assert.equal(lines.filter(entry => entry.type === "message" && entry.message.role === "user").length, 2);
    assert.equal((await runtime.sessions.pendingResults(rootId)).length, 1);
  } finally { await f.close(); }
});

test("native broker resume denies a child's stale historical access after parent profile narrowing without extra model requests", { timeout: 20000 }, async () => {
  const f = await fixture();
  try {
    const first = await f.start(); let runtime = f.runtime; const rootId = runtime.scope.agentId;
    const group = await runtime.sessions.registerGroup(rootId, [{ task: "child before narrowing" }], "blocking");
    const id = group.childIds[0]!, run = await runtime.sessions.createRun(id, { notifyParent: false });
    const child = await runtime.sessions.requireAgent(id);
    const runner = await runtime.runners.startChild({ agent: child, run, parentCeiling: await runtime.policy.effective(rootId), scope: { ...runtime.scope, agentId: id, parentId: rootId, workingCopyId: child.workingCopyId, policyRevision: child.policyRevision } });
    await runtime.sessions.recordOutcome(await runner.promptUntilSettled(run, { id: "before-parent-narrow", text: child.task, intent: "followUp" }), { notifyParent: false });
    const canonical = await readFile(child.session.file!, "utf8");
    const { ToolProfilesController } = await import("../../extensions/tool-profiles/index.ts");
    await new ToolProfilesController({ runtime }).activate("minimal");
    await f.shutdown(first, "resume"); await f.start(first.sessionManager, "resume"); runtime = f.runtime;
    const requests = f.offline.requests;
    await assert.rejects(runtime.runners.openExistingSession(id), /Managed history rejected/);
    assert.equal(f.offline.requests, requests); assert.equal(await readFile(child.session.file!, "utf8"), canonical);
  } finally { await f.close(); }
});

test("native source history denies stale read authority after narrowing; Pi's canonical transcript is unchanged", { timeout: 20000 }, async () => {
  const f = await fixture();
  try {
    const native = await f.start(), runtime = f.runtime, id = runtime.scope.agentId;
    await runtime.runners.for(id).submit({ id: "history-before-narrow", text: "native text", intent: "followUp" });
    await until(async () => (await runtime.sessions.requireAgent(id)).status === "completed");
    const canonical = JSON.stringify(native.sessionManager.getBranch());
    const before = await runtime.policy.effective(id);
    const narrowed = await runtime.policy.resolve({ agentId: id, workspace: await runtime.workspace.policyFor(id),
      selected: { schemaVersion: 1, id: before.profileId, name: "Narrowed source", tools: before.toolIds, read: [], write: [], command: "deny", commandNetwork: "off" } });
    await runtime.policy.install(id, narrowed);
    await runtime.sessions.setProfile(id, before.profileId, narrowed.revision);
    await assert.rejects(runtime.transcripts.lastCompletedEntry(id, id), /narrowed source access/);
    assert.equal(JSON.stringify(native.sessionManager.getBranch()), canonical);
  } finally { await f.close(); }
});

test("native root abort waits for public agent_settled without pretending native queues were extracted", { timeout: 20000 }, async () => {
  const f = await fixture();
  try {
    await f.start(); const runtime = f.runtime, id = runtime.scope.agentId;
    f.offline.hold = true;
    await runtime.runners.for(id).submit({ id: "native-abort", text: "held native model", intent: "followUp" });
    await until(() => f.offline.requests === 1);
    let done = false;
    const aborted = runtime.runners.for(id).abortAndWait().then(() => { done = true; });
    await new Promise(resolve => setImmediate(resolve)); assert.equal(done, false);
    f.offline.releaseAll(); await aborted;
    await until(async () => (await runtime.sessions.requireAgent(id)).status === "interrupted");
    await assert.rejects(runtime.runners.for(id).clearQueuedInput(), /no draft was restored or queue cleared/);
  } finally { await f.close(); }
});

test("first-event root replacement synchronously fences direct, nested, and manual routes", { timeout: 20000 }, async () => {
  const notices: string[] = [];
  const f = await fixture({ interactive: true, notices });
  try {
    const session = await f.start();
    const runtime = f.runtime;
    const copy = await runtime.workspace.currentWorkingCopy(runtime.scope.agentId);
    const staged = copy.roots[0]!.stagedDirectory;
    const replaced = `${staged}.replaced-test`;
    await rename(staged, replaced);
    await mkdir(staged, { mode: 0o700 });
    try {
      await session.prompt("check the bound workspace before dispatch");
      assert.equal(getNativeCoordinator(f.api).state, "unavailable");
      assert.equal(f.runtime.native?.signal.aborted, true);
      assert.ok(notices.some(text => /workspace routes are disabled/.test(text)));
      await assert.rejects(runtime.tools.assertRouteAllowed!(runtime.scope.agentId, "read", false), /unavailable|aborted/i);
      await assert.rejects(runtime.sessions.registerGroup(runtime.scope.agentId, [{ task: "must not start" }], "blocking"), /aborted|unavailable/i);
      const manual = await session.extensionRunner.emitUserBash({ type: "user_bash", cwd: f.directory, command: "echo must-not-run", excludeFromContext: false });
      if (manual?.operations) await assert.rejects(session.executeBash("echo must-not-run", undefined, { operations: manual.operations }));
    } finally {
      await rm(staged, { recursive: true, force: true });
      await rename(replaced, staged);
    }
  } finally { await f.close(); }
});

test("aborted first-input metadata check stays silent after session replacement", { timeout: 20000 }, async () => {
  const notices: string[] = [];
  const f = await fixture({ interactive: true, notices });
  let release!: (error: Error) => void, entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const delayed = new Promise<never>((_resolve, reject) => { release = reject; });
  let session: AgentSession | undefined;
  try {
    session = await f.start();
    const coordinator = getNativeCoordinator(f.api);
    const workspace = f.runtime.workspace;
    const currentMetadata = workspace.currentWorkingCopyMetadata!;
    workspace.currentWorkingCopyMetadata = async () => { entered(); return delayed; };
    const prompt = session.prompt("wait for first-input integrity metadata");
    await waiting;
    const replacement = session.extensionRunner.emit({ type: "session_shutdown", reason: "new" });
    await replacement;
    release(new Error("stale metadata read completed after replacement"));
    await prompt;
    assert.equal(coordinator.state, "suspended");
    assert.equal(coordinator.error, undefined);
    assert.ok(!notices.some(text => /root or working-copy identity changed/.test(text)), JSON.stringify(notices));
    workspace.currentWorkingCopyMetadata = currentMetadata;
  } finally {
    if (session) await f.shutdown(session);
    await f.close();
  }
});

test("native coordinator composes memory-only Pi sessions without persisted policy or transcript", { timeout: 20000 }, async () => {
  const f = await fixture();
  try {
    const session = await f.start(SessionManager.inMemory(f.directory));
    assert.equal(session.sessionManager.getSessionFile(), undefined);
    assert.equal((await f.runtime.policy.effective(f.runtime.scope.agentId)).profileId, "minimal");
    assert.equal(await f.runtime.native?.profiles?.last(), undefined);
    assert.equal(f.offline.requests, 0);
    assert.equal(f.errors.length, 0, JSON.stringify(f.errors));
  } finally { await f.close(); }
});

test("late native tool registration refreshes the durable selected catalog without silently resetting profiles", { timeout: 20000 }, async () => {
  const f = await fixture();
  try {
    await f.start(); const runtime = f.runtime, id = runtime.scope.agentId;
    const { SubagentController, createSubagentsTool } = await import("../../extensions/subagents/index.ts");
    runtime.tools.register(createSubagentsTool(new SubagentController({ services: runtime, reportError(error) { throw error; } }), runtime));
    await refreshNativeProfile(runtime);
    assert.ok((await runtime.policy.effective(id)).toolIds.includes("subagents"));
    const { ToolProfilesController } = await import("../../extensions/tool-profiles/index.ts");
    await new ToolProfilesController({ runtime }).activate("minimal");
    await refreshNativeProfile(runtime);
    assert.equal((await runtime.sessions.requireAgent(id)).profileId, "minimal");
    assert.deepEqual((await runtime.policy.effective(id)).toolIds, []);
    await assert.rejects(refreshNativeProfile(runtime, "foreign-root"), /outside the current native tree/);
  } finally { await f.close(); }
});

test("native project Write override applies to refresh, child preparation, resume, and new sessions", { timeout: 20000 }, async () => {
  const f = await fixture();
  try {
    const root = await f.start();
    const { ToolProfilesController } = await import("../../extensions/tool-profiles/index.ts");
    const controller = new ToolProfilesController({ runtime: f.runtime });
    const [write] = await controller.list();
    const { id: _id, schemaVersion: _version, ...draft } = write!;
    await controller.edit(write!, { ...draft, tools: ["read"] });
    const assertReadOnlyTools = async (id = f.runtime.scope.agentId) => {
      assert.deepEqual((await f.runtime.policy.effective(id)).toolIds, ["read"]);
    };
    await refreshNativeProfile(f.runtime);
    await assertReadOnlyTools();
    const group = await f.runtime.sessions.registerGroup(f.runtime.scope.agentId, [{ task: "Scoped tools" }], "blocking");
    await assertReadOnlyTools(group.childIds[0]!);
    await f.shutdown(root, "resume");
    const resumed = await f.start(root.sessionManager, "resume");
    await assertReadOnlyTools();
    await f.shutdown(resumed);
    await f.start();
    await assertReadOnlyTools();
    assert.equal(f.offline.requests, 0);
  } finally { await f.close(); }
});

test("public SDK extension reload preserves the native session/copy/profile and invalidates the old adapter", { timeout: 20000 }, async () => {
  const f = await fixture();
  try {
    const native = await f.start(), old = f.runtime;
    const agent = await old.sessions.requireAgent(old.scope.agentId);
    const { ToolProfilesController } = await import("../../extensions/tool-profiles/index.ts");
    await new ToolProfilesController({ runtime: old }).activate("ask");
    await native.reload();
    const coordinator = getNativeCoordinator(f.api);
    assert.equal(coordinator.state, "ready", String(coordinator.error));
    const current = await f.runtime.sessions.requireAgent(f.runtime.scope.agentId);
    assert.deepEqual(current.session, agent.session); assert.equal(current.workingCopyId, agent.workingCopyId); assert.equal(current.profileId, "ask");
    await assert.rejects(old.runners.for(agent.id).submit({ id: "stale-root", text: "must not dispatch", intent: "followUp" }));
    assert.equal(f.offline.requests, 0); assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

test("disposing the native coordinator leaves the actual Pi root alive and never replaces its transcript", { timeout: 20000 }, async () => {
  const f = await fixture();
  try {
    const native = await f.start(), manager = native.sessionManager;
    await getNativeCoordinator(f.api).dispose();
    await native.prompt("Pi still owns this root after harness disposal");
    assert.equal(native.sessionManager, manager); assert.equal(f.offline.requests, 1);
    assert.ok(manager.getBranch().some(entry => entry.type === "message" && entry.message.role === "user"));
  } finally { await f.close(); }
});

test("resume reuses exact native root/copy/profile, new native ID creates another root; disposal never closes Pi", { timeout: 20000 }, async () => {
  const f = await fixture();
  try {
    const first = await f.start(); const original = f.runtime;
    const root = await original.sessions.requireAgent(original.scope.agentId);
    const { ToolProfilesController } = await import("../../extensions/tool-profiles/index.ts");
    await new ToolProfilesController({ runtime: original }).activate("minimal");
    await f.shutdown(first, "resume");
    const second = await f.start(first.sessionManager, "resume");
    const resumed = await f.runtime.sessions.requireAgent(f.runtime.scope.agentId);
    assert.equal(resumed.id, root.id); assert.equal(resumed.workingCopyId, root.workingCopyId); assert.equal(resumed.profileId, "minimal");
    assert.equal(second.sessionManager, first.sessionManager);
    await f.shutdown(second, "fork");
    await f.start(undefined, "fork");
    assert.notEqual(f.runtime.scope.agentId, root.id);
    const next = await f.runtime.sessions.requireAgent(f.runtime.scope.agentId);
    assert.notEqual(next.workingCopyId, root.workingCopyId);
    assert.deepEqual(f.errors, []);
  } finally { await f.close(); }
});

test("native spawnGroup prepares a successful mixed ordinary/strict group on a committed checkout", { timeout: 30000 }, async () => {
  const f = await fixture({ interactive: true, composition: { workspaceFactory: options => createWorkspaceServices({ ...options, sparseLiveRoots: true }) } });
  try {
    execFileSync("/usr/bin/git", ["init", "-q"], { cwd: f.directory });
    execFileSync("/usr/bin/git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "add", "source.txt"], { cwd: f.directory });
    execFileSync("/usr/bin/git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture"], { cwd: f.directory });
    await f.start();
    const root = f.runtime.scope.agentId;
    const controller = new SubagentController({ services: f.runtime, reportError: error => assert.fail(String(error)) });
    const rootCopy = await f.runtime.workspace.currentWorkingCopyMetadata!(root);
    assert.equal(rootCopy.liveBacking, "sparse-v1");
    const copiesDirectory = dirname(dirname(rootCopy.roots[0]!.stagedDirectory));
    const copiesBeforeStale = await readdir(copiesDirectory);
    const gitStatePath = join(f.directory, ".harness", "git", "git.json");
    const gitBeforeStale = await readFile(gitStatePath);
    const mixedTasks = [{ task: "ordinary child" }, { task: "strict child", isolation: "worktree" as const }];
    await assert.rejects(controller.spawnGroup(root, mixedTasks, "blocking", undefined,
      async () => { await writeFile(join(f.directory, "source.txt"), "changed after dispatch snapshot\\n"); }), /changed since the requested strict child snapshot/);
    assert.deepEqual(await readdir(copiesDirectory), copiesBeforeStale);
    assert.deepEqual(await readFile(gitStatePath), gitBeforeStale, "stale mixed preflight must not create a Git registration");
    const group = await controller.spawnGroup(root, [
      ...mixedTasks,
    ], "blocking");
    assert.equal(group.childIds.length, 2);
    assert.ok(group.results?.every(result => !result.error && result.outcome?.status === "completed"), JSON.stringify(group.results));
    assert.equal((await f.runtime.workspace.currentWorkingCopyMetadata!(group.childIds[0]!)).kind, "directory");
    const strict = await f.runtime.sessions.requireAgent(group.childIds[1]!);
    assert.equal(strict.childOptions?.isolation, "worktree");
    assert.equal((await f.runtime.workspace.currentWorkingCopyMetadata!(strict.id)).kind, "git");
  } finally { await f.close(); }
});

for (const phase of ["before copy prep", "during copy prep"] as const) {
  test(`native ordinary sparse group cancellation ${phase} rolls back only its unregistered children`, { timeout: 30000 }, async () => {
    const entered = gate(), release = gate(), siblingReady = gate();
    const captured: string[] = [];
    let armed = false, heldId: string | undefined, siblingId: string | undefined;
    const f = await fixture({ interactive: true, composition: { workspaceFactory: async options => {
      const backend = await createWorkspaceServices({ ...options, sparseLiveRoots: true, async checkPermission(check) {
        await options.checkPermission?.(check);
        if (phase !== "during copy prep" || check.agentId !== heldId || check.area !== "staged") return;
        captured.push(check.file.path);
        if (check.file.path === "z.txt") { entered.open(); await release.promise; }
      } });
      const create = backend.workspace.createChildCopy;
      return { ...backend, workspace: { ...backend.workspace, async createChildCopy(id, base, policy, copyOptions) {
        if (!armed) return create(id, base, policy, copyOptions);
        assert.ok(copyOptions?.signal, "ordinary preparation must receive the group signal");
        if (!heldId) {
          heldId = id;
          if (phase === "before copy prep") { entered.open(); await release.promise; }
          return create(id, base, policy, copyOptions);
        }
        const copy = await create(id, base, policy, copyOptions);
        siblingId = id; siblingReady.open();
        return copy;
      } } };
    } } });
    try {
      await writeFile(join(f.directory, "z.txt"), "seeded second\n");
      await f.start();
      const { sessions, workspace, scope } = f.runtime, root = scope.agentId;
      const committed = await sessions.registerGroup(root, [{ task: "existing child" }], "async");
      const rootCopy = await workspace.currentWorkingCopyMetadata!(root);
      assert.equal(rootCopy.liveBacking, "sparse-v1");
      const copies = dirname(dirname(rootCopy.roots[0]!.stagedDirectory));
      const before = (await readdir(copies)).sort();
      const abort = new AbortController(), reason = new Error("cancel ordinary group preparation");
      armed = true;
      const failure = assert.rejects(sessions.registerGroup(root, [{ task: "new child" }, { task: "new sibling" }], "async", { signal: abort.signal }), error => error === reason);
      await Promise.all([entered.promise, siblingReady.promise]);
      assert.equal((await workspace.currentWorkingCopyMetadata!(siblingId!)).agentId, siblingId);
      assert.equal((await readdir(copies)).length, before.length + (phase === "during copy prep" ? 2 : 1));
      abort.abort(reason);
      release.open();
      await failure;
      assert.deepEqual(captured, phase === "during copy prep" ? ["source.txt", "z.txt"] : []);
      assert.deepEqual((await readdir(copies)).sort(), before);
      for (const id of [heldId!, siblingId!]) await assert.rejects(workspace.currentWorkingCopyMetadata!(id), /does not own/);
      assert.deepEqual(await sessions.requireGroup(committed.id), committed);
      assert.equal((await workspace.currentWorkingCopyMetadata!(committed.childIds[0]!)).agentId, committed.childIds[0]);
      assert.deepEqual((await sessions.listAgents(root)).map(agent => agent.id), [root, ...committed.childIds]);
    } finally { release.open(); await f.close(); }
  });
}

for (const trigger of ["child dispatch abort", "host disposal"] as const) {
  test(`native ${trigger} rolls back an unregistered grandchild even when preparation loses its copy handle`, { timeout: 30000 }, async () => {
    const entered = gate(), observed = gate(), release = gate();
    let armed = false, lost: { agentId: string; copyId: string; snapshotId: string } | undefined;
    let controller: SubagentController | undefined;
    const f = await fixture({ interactive: true, composition: { workspaceFactory: async options => {
      const backend = await createWorkspaceServices({ ...options, sparseLiveRoots: true });
      const create = backend.workspace.createChildCopy;
      return { ...backend, workspace: { ...backend.workspace, async createChildCopy(id, base, policy, copyOptions) {
        const copy = await create(id, base, policy, copyOptions);
        if (!armed) return copy;
        const snapshot = await backend.workspace.snapshotPermittedState(id);
        lost = { agentId: id, copyId: copy.id, snapshotId: snapshot.id };
        assert.ok(copyOptions?.signal);
        copyOptions.signal.addEventListener("abort", observed.open, { once: true });
        entered.open();
        await release.promise;
        throw new Error("copy acknowledgement lost");
      } } };
    } } });
    try {
      await f.start();
      const { sessions, workspace, scope } = f.runtime, root = scope.agentId;
      const committed = await sessions.registerGroup(root, [{ task: "delegating child" }], "blocking");
      const parent = committed.childIds[0]!;
      const parentCopy = await workspace.currentWorkingCopyMetadata!(parent);
      const copies = dirname(dirname(parentCopy.roots[0]!.stagedDirectory));
      const before = (await readdir(copies)).sort();
      const parentAgent = await sessions.requireAgent(parent);
      controller = new SubagentController({ services: { ...f.runtime, scope: { ...scope, agentId: parent, parentId: root,
        workingCopyId: parentCopy.id, policyRevision: parentAgent.policyRevision } }, reportError: error => assert.fail(String(error)) });
      const abort = new AbortController();
      armed = true;
      const failure = assert.rejects(controller.spawnGroup(parent, [{ task: "unregistered grandchild" }], "async", { signal: abort.signal }), { name: "AbortError" });
      await Promise.race([entered.promise, failure.then(() => assert.fail("grandchild did not reach activation"))]);
      const disposal = trigger === "host disposal" ? getNativeCoordinator(f.api).dispose() : undefined;
      if (!disposal) abort.abort();
      await observed.promise;
      assert.equal((await workspace.currentWorkingCopyMetadata!(lost!.agentId)).id, lost!.copyId, "broker is still open during cancellation");
      release.open();
      await Promise.all([failure, disposal]);
      assert.deepEqual((await readdir(copies)).sort(), before);
      const disk = JSON.parse(await readFile(join(dirname(copies), "workspace.json"), "utf8")).value;
      assert.equal(disk.agents[lost!.agentId], undefined);
      assert.equal(disk.copies[lost!.copyId], undefined);
      assert.equal(disk.snapshots[lost!.snapshotId], undefined);
      assert.equal(disk.agents[parent], parentCopy.id);
      assert.ok(disk.copies[parentCopy.id]);
    } finally { release.open(); await controller?.dispose(); await f.close(); }
  });
}

test("native mixed strict setup abort discards an ordinary sibling but parks Git state touched before acknowledgement", { timeout: 30000 }, async () => {
  let enterGit!: () => void, markOrdinary!: (id: string) => void, gated = false, observedAbort = false;
  let git: Awaited<ReturnType<typeof createWorkspaceServices>>["git"];
  const entered = new Promise<void>(resolve => { enterGit = resolve; });
  const ordinaryReady = new Promise<string>(resolve => { markOrdinary = resolve; });
  const activated: string[] = [];
  const f = await fixture({ interactive: true, composition: { workspaceFactory: async options => {
    const backend = await createWorkspaceServices({ ...options, sparseLiveRoots: true, gitProcess: { async run(invocation) {
      if (!gated && invocation.args.includes("worktree") && invocation.args.includes("add")) {
        if (!invocation.signal) throw new Error("Strict Git setup did not receive cancellation.");
        const result = await execFileGitProcess.run(invocation);
        assert.equal(result.exitCode, 0);
        gated = true; enterGit();
        await new Promise<void>(resolve => {
          const aborted = () => { observedAbort = true; resolve(); };
          if (invocation.signal!.aborted) aborted(); else invocation.signal!.addEventListener("abort", aborted, { once: true });
        });
        return result;
      }
      return execFileGitProcess.run(invocation);
    } } });
    git = backend.git;
    const create = backend.workspace.createChildCopy;
    return { ...backend, workspace: { ...backend.workspace, async createChildCopy(id, base, policy, childOptions) {
      const copy = await create(id, base, policy, childOptions); activated.push(id);
      if (!childOptions?.requireDetachedGit) markOrdinary(id);
      return copy;
    } } };
  } } });
  try {
    execFileSync("/usr/bin/git", ["init", "-q"], { cwd: f.directory });
    execFileSync("/usr/bin/git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "add", "source.txt"], { cwd: f.directory });
    execFileSync("/usr/bin/git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture"], { cwd: f.directory });
    await f.start();
    const root = f.runtime.scope.agentId, abort = new AbortController();
    const registration = f.runtime.sessions.registerGroup(root, [
      { task: "ordinary sibling" }, { task: "strict sibling", isolation: "worktree" },
    ], "blocking", { signal: abort.signal });
    await entered;
    const ordinaryId = await ordinaryReady;
    const ordinary = await f.runtime.workspace.currentWorkingCopyMetadata!(ordinaryId);
    assert.equal(ordinary.agentId, ordinaryId, "ordinary sibling is active before strict setup is aborted");
    abort.abort(new Error("cancel strict setup"));
    await assert.rejects(registration, /cancel strict setup|aborted/i);
    assert.equal(observedAbort, true, "the strict Git process port observed group cancellation");
    assert.deepEqual((await f.runtime.sessions.listAgents(root)).map(agent => agent.id), [root]);
    for (const id of activated) await assert.rejects(f.runtime.workspace.currentWorkingCopyMetadata!(id));
    await assert.rejects(stat(dirname(ordinary.roots[0]!.stagedDirectory)), { code: "ENOENT" });
    const registrations = await git!.listRegistrations();
    assert.equal(registrations.length, 1);
    const [retained] = registrations;
    assert.equal(retained!.status, "recovery-required");
    assert.match(await readFile(join(retained!.stagedDirectory, ".git"), "utf8"), /^gitdir: /);
    assert.equal(gated, true);
  } finally { await f.close(); }
});

test("native registerGroup rejects a mocked directory copy for explicit worktree isolation", { timeout: 30000 }, async () => {
  const fallbackIds: string[] = [];
  const f = await fixture({ interactive: true, composition: { workspaceFactory: async options => {
    const backend = await createWorkspaceServices({ ...options, sparseLiveRoots: true });
    const create = backend.workspace.createChildCopy;
    return { ...backend, workspace: { ...backend.workspace, async createChildCopy(id, base, policy, childOptions) {
      if (childOptions?.requireDetachedGit) {
        fallbackIds.push(id);
        return create(id, base, policy);
      }
      return create(id, base, policy, childOptions);
    } } };
  } } });
  try {
    execFileSync("/usr/bin/git", ["init", "-q"], { cwd: f.directory });
    execFileSync("/usr/bin/git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "add", "source.txt"], { cwd: f.directory });
    execFileSync("/usr/bin/git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture"], { cwd: f.directory });
    await f.start();
    const root = f.runtime.scope.agentId;
    await assert.rejects(f.runtime.sessions.registerGroup(root, [{ task: "must stay strict", isolation: "worktree" }], "blocking"), /non-Git copy/);
    assert.equal(fallbackIds.length, 1);
    assert.deepEqual((await f.runtime.sessions.listAgents(root)).map(agent => agent.id), [root]);
    await assert.rejects(f.runtime.workspace.currentWorkingCopyMetadata!(fallbackIds[0]!));
  } finally { await f.close(); }
});

test("native prepareChild passes strict Git for worktree isolation and fails closed on a plain-directory root", { timeout: 20000 }, async () => {
  const f = await fixture();
  try {
    await f.start(); const runtime = f.runtime, rootId = runtime.scope.agentId;
    await assert.rejects(runtime.sessions.registerGroup(rootId, [{ task: "isolated child", isolation: "worktree" }], "blocking"), /Worktree isolation requires/);
    assert.ok(!(await runtime.sessions.listAgents(rootId)).some(agent => agent.task === "isolated child"));
    // The non-strict path is unchanged: directory copies remain available.
    const { childIds: [id] } = await runtime.sessions.registerGroup(rootId, [{ task: "plain child" }], "blocking");
    const copy = await runtime.workspace.currentWorkingCopy(id!);
    assert.equal(copy.kind, "directory");
    // A strict request may not reuse the non-strict cached copy.
    const base = await runtime.workspace.snapshotPermittedState(rootId);
    await assert.rejects(runtime.workspace.createChildCopy(id!, base, await runtime.policy.effective(id!), { requireDetachedGit: true }), /strict Git|Child base differs/);
  } finally { await f.close(); }
});

test("native root inheritance returns an explicit unavailable marker and never root text", { timeout: 20000 }, async () => {
  const f = await fixture();
  try {
    await f.start(); const runtime = f.runtime, rootId = runtime.scope.agentId;
    const { readNativeParentVisibleText } = await import("../../core/pi/native-history.ts");
    const { childIds: [id] } = await runtime.sessions.registerGroup(rootId, [{ task: "inherit", inheritContext: true }], "blocking");
    const host = { signal: new AbortController().signal, binding: { rootAgentId: rootId, id: (await runtime.sessions.requireAgent(rootId)).session.id } } as never;
    const result = await readNativeParentVisibleText({ host, runtime, privateStoreDirectory: runtime.scope.configuration.privateStoreDirectory }, id!);
    assert.equal(result.parentId, rootId); assert.deepEqual(result.entries, []); assert.match(result.unavailable!, /native Pi root/);
    const { childIds: [plain] } = await runtime.sessions.registerGroup(rootId, [{ task: "plain" }], "blocking");
    await assert.rejects(readNativeParentVisibleText({ host, runtime, privateStoreDirectory: runtime.scope.configuration.privateStoreDirectory }, plain!), /not requested/);
  } finally { await f.close(); }
});
