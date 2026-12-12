import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { AgentSession, ExtensionAPI, ExtensionContext, ExtensionFactory, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { defineManagedExtension, EXTENSION_IDS } from "../../core/pi/index.ts";
import { configureNativeServices, getNativeCoordinator } from "../../core/pi/native-coordinator.ts";
import { createNativeCompositionFactory } from "../../core/runtime/native-composition.ts";
import type { HarnessRuntime } from "../../core/runtime/index.ts";
import { UnavailableAttachmentReferenceError } from "../../core/attachments/index.ts";
import { offlineModels } from "./runner-fixtures.ts";

const BODY = "FETCHED_PAGE_BODY_7c1e";

async function fixture(interactive: boolean, contextFetch?: boolean) {
  const parent = join(process.cwd(), ".test-tmp"); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "native-attach-auth-"));
  await mkdir(join(directory, ".harness"), { mode: 0o700 });
  await writeFile(join(directory, "source.txt"), "source\n");
  const skills = join(directory, "skills", "release-notes"); await mkdir(skills, { recursive: true });
  await writeFile(join(skills, "SKILL.md"), "---\nname: release-notes\ndescription: Write release notes.\n---\nBody\n");
  const offline = await offlineModels();
  let runtime!: HarnessRuntime, api!: ExtensionAPI, hostContext!: ExtensionContext;
  const factory = createNativeCompositionFactory(contextFetch === undefined ? {} : { contextFetch });
  const extensions: ExtensionFactory[] = EXTENSION_IDS.map(id => defineManagedExtension(id, () => { throw new Error("unused"); }, (pi, native) => {
    if (id === "sandbox") { api = pi; configureNativeServices(pi, factory); }
    // Stands in for the real context-attachments input adapter registration.
    if (id === "context-attachments") pi.on("input", () => undefined);
    native.onLifecycle({ ready(value, host) { runtime = value; hostContext = host.context; } });
  }));
  const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
  const loader = new DefaultResourceLoader({ cwd: directory, agentDir: join(directory, ".harness", "native-config"), settingsManager: settings,
    noExtensions: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, additionalSkillPaths: [join(directory, "skills")], extensionFactories: extensions });
  await loader.reload();
  const result = await createAgentSession({ cwd: directory, agentDir: join(directory, ".harness", "native-config"), modelRuntime: offline.models,
    model: offline.models.getModel("anthropic", "claude-opus-4-6")!, sessionManager: SessionManager.create(directory, join(directory, ".harness", "native-sessions")),
    settingsManager: settings, resourceLoader: loader, sessionStartEvent: { type: "session_start", reason: "startup" } });
  const session: AgentSession = result.session;
  const ui = new Proxy<Partial<ExtensionUIContext>>({ notify() {}, setStatus() {} }, { get(target, key) { return key in target ? Reflect.get(target, key) : () => { throw new Error(`Unexpected UI ${String(key)}`); }; } }) as ExtensionUIContext;
  await session.bindExtensions({ mode: interactive ? "tui" : "rpc", ...(interactive ? { uiContext: ui } : {}) });
  if (getNativeCoordinator(api).state !== "ready") throw new Error(`Native preparation failed: ${String(getNativeCoordinator(api).error)}`);
  const fetchInput = (source: Record<string, string>) => ({ ownerId: runtime.scope.agentId, title: "https://example.com", text: BODY, source: { producer: "context-fetch", ...source } });
  return { runtime, api, session, get hostContext() { return hostContext; }, directory, fetchInput, async close() { offline.releaseAll(); await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); session.dispose(); await rm(directory, { recursive: true, force: true }); } };
}

test("TUI root: skill references require a live Pi skill command", { timeout: 30000 }, async () => {
  const f = await fixture(true);
  try {
    const { runtime } = f, id = runtime.scope.agentId;
    assert.ok(f.api.getCommands().some(command => command.source === "skill" && command.name === "skill:release-notes"));
    await runtime.attachments.prepareForSend(id, "skill-ok", [{ kind: "skill", name: "release-notes" }], { maxBytes: 65_536 });
    const skipped = await runtime.attachments.prepareForSend(id, "skill-missing", [{ kind: "skill", name: "absent" }], { maxBytes: 65_536 }, { skipUnavailable: true });
    assert.ok(skipped);
    await assert.rejects(runtime.attachments.prepareForSend(id, "skill-strict", [{ kind: "skill", name: "absent" }], { maxBytes: 65_536 }), /no longer available/u);
  } finally { await f.close(); }
});

test("default on: no contextFetch option enables fetch on the default network-off profile; copy/policy/trust bindings enforced; body absent from canonical history", { timeout: 30000 }, async () => {
  const f = await fixture(true);
  try {
    const { runtime } = f, id = runtime.scope.agentId;
    const copy = await runtime.workspace.currentWorkingCopy(id), policy = await runtime.policy.effective(id);
    assert.equal(policy.commandNetwork, "off", "shell networking stays off");
    assert.equal(runtime.native?.contextFetchAllowed?.(), true);
    assert.notEqual(copy.revision, policy.revision, "copy and policy revisions are deliberately distinct");
    await assert.rejects(runtime.attachments.storeGenerated(f.fetchInput({ copyId: copy.id, revision: policy.revision, policyRevision: policy.revision })), /obsolete/u);
    await assert.rejects(runtime.attachments.storeGenerated(f.fetchInput({ copyId: copy.id, revision: copy.revision, policyRevision: "stale" })), /obsolete/u);
    await assert.rejects(runtime.attachments.storeGenerated(f.fetchInput({ copyId: copy.id, revision: copy.revision })), UnavailableAttachmentReferenceError);
    await assert.rejects(runtime.attachments.storeGenerated(f.fetchInput({ copyId: "other", revision: copy.revision, policyRevision: policy.revision })), /obsolete/u);
    const stored = await runtime.attachments.storeGenerated(f.fetchInput({ copyId: copy.id, revision: copy.revision, policyRevision: policy.revision }));
    const prepared = await runtime.attachments.prepareForSend(id, "fetch-send", [{ kind: "generated", attachmentId: stored.id }], { maxBytes: 65_536 });
    assert.ok(JSON.stringify(prepared).includes(BODY));
    const file = f.session.sessionManager.getSessionFile();
    const history = file ? await readFile(file, "utf8").catch(() => "") : "";
    assert.ok(!history.includes(BODY), "fetched body is not written to Pi's canonical history");
    const trusted = f.hostContext.isProjectTrusted;
    Object.defineProperty(f.hostContext, "isProjectTrusted", { configurable: true, value: () => false });
    try {
      assert.equal(runtime.native?.contextFetchAllowed?.(), false);
      await assert.rejects(runtime.attachments.prepareForSend(id, "fetch-untrusted", [{ kind: "generated", attachmentId: stored.id }], { maxBytes: 65_536 }), /trust or binding/u);
      const skipped = await runtime.attachments.prepareForSend(id, "fetch-untrusted-skip", [{ kind: "generated", attachmentId: stored.id }], { maxBytes: 65_536 }, { skipUnavailable: true });
      assert.ok(!JSON.stringify(skipped).includes(BODY));
    } finally { Object.defineProperty(f.hostContext, "isProjectTrusted", { configurable: true, value: trusted }); }
  } finally { await f.close(); }
});

test("explicit opt-out (PI_CONTEXT_FETCH=0): contextFetch false denies fetch with current revisions", { timeout: 30000 }, async () => {
  const f = await fixture(true, false);
  try {
    const { runtime } = f, id = runtime.scope.agentId;
    const copy = await runtime.workspace.currentWorkingCopy(id), policy = await runtime.policy.effective(id);
    assert.equal(policy.commandNetwork, "off");
    assert.equal(runtime.native?.contextFetchAllowed?.(), false);
    await assert.rejects(runtime.attachments.storeGenerated(f.fetchInput({ copyId: copy.id, revision: copy.revision, policyRevision: policy.revision })), /Network access is not approved/u);
  } finally { await f.close(); }
});

test("non-TUI root cannot use skill or fetch attachments", { timeout: 30000 }, async () => {
  const f = await fixture(false);
  try {
    const { runtime } = f, id = runtime.scope.agentId;
    assert.equal(runtime.native?.contextFetchAllowed?.(), false, "default-on Fetch alone never exposes Fetch to a non-TUI root");
    await assert.rejects(runtime.attachments.prepareForSend(id, "skill-rpc", [{ kind: "skill", name: "release-notes" }], { maxBytes: 65_536 }), /native TUI root/u);
    const copy = await runtime.workspace.currentWorkingCopy(id), policy = await runtime.policy.effective(id);
    await assert.rejects(runtime.attachments.storeGenerated(f.fetchInput({ copyId: copy.id, revision: copy.revision, policyRevision: policy.revision })), /native TUI root/u);
  } finally { await f.close(); }
});
