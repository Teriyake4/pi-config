import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { AgentSession, ExtensionAPI, ExtensionFactory, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { EXTENSION_IDS, getNativeCoordinator } from "../../../core/pi/index.ts";
import type { HarnessRuntime } from "../../../core/runtime/index.ts";
import { loadManagedExtensions } from "../../../core/runtime/composition.ts";
import { createEphemeralModelRuntime } from "../../../core/pi/host.ts";
import { deferred, stub } from "./fixture.ts";

for (const stale of [false, true]) test(`native SDK /review recovery reports ${stale ? "a rolled-back" : "an applied"} journal`, { timeout: 20000 }, async (t) => {
  const project = await realpath(await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), ".native-recovery-")));
  const privateDirectory = join(project, ".harness");
  await mkdir(privateDirectory, { mode: 0o700 });
  await writeFile(join(project, "a.txt"), "original a\n");
  await writeFile(join(project, "b.txt"), "original b\n");
  const confirmation = deferred(); const yes = deferred();
  const completed = [deferred(), deferred()];
  const resultNotice = stale ? "Recovery rolled back the journal without changing project files." : "Recovery committed review metadata without a file exchange.";
  const interruption = "Interrupted after the metadata checks.";
  const failed = deferred();
  const errors: string[] = [];
  const notices: string[] = [];
  const dialogs: string[] = [];
  const answers: string[] = [];
  let native: AgentSession | undefined;
  let api: ExtensionAPI | undefined;
  let runtime: HarnessRuntime | undefined;
  let confirmations = 0;
  let completions = 0;
  let authCalls = 0;
  let modelRequests = 0;
  let editorText = "";
  const observeError = (text: string): void => { errors.push(text); failed.resolve(); };
  const wait = async (event: ReturnType<typeof deferred>): Promise<void> => {
    await Promise.race([event.promise, failed.promise.then(() => { throw new Error(errors.join("\n")); })]);
  };
  t.after(async () => {
    yes.resolve();
    try {
      if (native) {
        try { await native.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); }
        finally { native.dispose(); }
      }
    } finally { await rm(project, { recursive: true, force: true }); }
  });

  const models = await createEphemeralModelRuntime();
  models.hasConfiguredAuth = () => true;
  models.getAuth = async () => { authCalls++; throw new Error("Recovery must not request authentication"); };
  models.streamSimple = () => { modelRequests++; throw new Error("Recovery must not make a model/provider request"); };
  const model = models.getModel("anthropic", "claude-opus-4-6");
  assert.ok(model, "Pinned SDK model catalogue must be available offline");

  // Core enumerates the package: no sibling-feature imports or managed startup callbacks.
  const entries = await loadManagedExtensions();
  const registered: string[] = [];
  const factories: ExtensionFactory[] = entries.map((entry) => async (pi) => {
    registered.push(entry.id);
    await entry(pi);
    if (entry.id === "edit-review") {
      api = pi;
      // Test-only observation, not a runtime/publisher injection into any feature.
      pi.registerCommand("edit-review-test-runtime", { async handler(_args, ctx) {
        runtime = getNativeCoordinator(pi).requireRuntime(ctx);
      } });
    }
  });
  const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
  const agentDir = join(privateDirectory, "native-config");
  const loader = new DefaultResourceLoader({ cwd: project, agentDir, settingsManager: settings,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    extensionFactories: factories });
  await loader.reload();
  const result = await createAgentSession({ cwd: project, agentDir, modelRuntime: models, model,
    sessionManager: SessionManager.create(project, join(privateDirectory, "native-sessions")),
    settingsManager: settings, resourceLoader: loader });
  native = result.session;
  const ui = stub<ExtensionUIContext>({
    notify(text, type) {
      notices.push(text);
      if (type === "error") observeError(text);
      if (text.startsWith("Recovery committed") || text.startsWith("Recovery rolled back") || text === "No incomplete edit publications.") completed[completions++]?.resolve();
    },
    setStatus() {}, setWidget() {}, addAutocompleteProvider() {},
    getEditorText: () => editorText, setEditorText(text) { editorText = text; },
    onTerminalInput: () => () => {},
    async select(title, options) {
      dialogs.push(title);
      const answer = answers.shift();
      assert.ok(answer !== undefined, `Unexpected selection: ${title}`);
      assert.ok(options.includes(answer), `Answer must match an offered option: ${answer}`);
      return answer;
    },
    async confirm(title, _message, options) {
      dialogs.push(title); confirmations++;
      assert.equal(title, "Recover edit transaction");
      confirmation.resolve(); await yes.promise;
      return !options?.signal?.aborted;
    },
    async custom<T>(factory: (...args: any[]) => any) {
      return await new Promise<T>((resolve, reject) => {
        try {
          let component: { title?: string; render(width: number): string[]; handleInput?(data: string): void; dispose?(): void };
          component = factory(
            { terminal: { rows: 24, columns: 90 }, requestRender() {} },
            { fg(_token: string, text: string) { return text; } },
            { getKeys() { return []; }, matches() { return false; } },
            (value: T) => {
              if ((value as unknown) === "Yes") {
                const title = component.title?.split("\n", 1)[0];
                dialogs.push(title ?? ""); confirmations++;
                assert.equal(title, "Recover edit transaction");
                confirmation.resolve(); void yes.promise.then(() => resolve(value));
              } else resolve(value);
            },
          );
          component.render(90);
          component.handleInput?.("\r");
          component.dispose?.();
        } catch (error) { reject(error); }
      });
    },
  }, "native recovery UI");
  await native.bindExtensions({ mode: "tui", uiContext: ui,
    onError(error) { observeError(`${error.event}: ${error.error}`); } });
  assert.ok(api);
  assert.equal(getNativeCoordinator(api).state, "ready", String(getNativeCoordinator(api).error));
  assert.deepEqual(registered, [...EXTENSION_IDS]);
  await native.prompt("/edit-review-test-runtime");
  assert.ok(runtime);
  const originalRuntime = runtime;
  const rootId = runtime.scope.agentId;
  const originalCopy = await runtime.workspace.currentWorkingCopy(rootId);
  assert.ok(runtime.workspace.recover, "Concrete native composition supplies the default typed recovery method");
  const staleRecover = runtime.workspace.recover.bind(runtime.workspace);
  // Reload before planning: core intentionally rejects old plans after a policy revision change.
  await native.reload();
  await native.prompt("/edit-review-test-runtime");
  assert.notEqual(runtime, originalRuntime);
  assert.equal(runtime.scope.agentId, rootId);
  assert.equal(runtime.scope.workingCopyId, originalCopy.id);
  assert.deepEqual(registered, [...EXTENSION_IDS, ...EXTENSION_IDS]);
  const currentRuntime = runtime;
  for (const [path, content] of [["a.txt", "accepted a\n"], ["b.txt", "accepted b\n"]]) {
    const written = await runtime.tools.dispatch(rootId, "write", { path: path!, content: content! });
    assert.equal(written.isError ?? false, false, written.text);
  }
  const copy = await runtime.workspace.currentWorkingCopy(rootId);
  const pending = await runtime.workspace.withPublishLock(copy.roots[0]!.publishTargetId, async () => {
    const proposal = await currentRuntime.workspace.proposal(rootId);
    const plan = await currentRuntime.workspace.preparePublish(rootId, proposal.revision,
      proposal.changes.map((change) => ({ changeId: change.id, scope: { kind: "whole" } })), "accept");
    const recorded = await currentRuntime.journal.recordPending(plan);
    await currentRuntime.workspace.applyOrRecover(recorded);
    await currentRuntime.journal.requireRecovery(recorded.id, interruption);
    return recorded;
  });
  assert.equal(pending.status, "pending");
  assert.equal(await readFile(join(project, "a.txt"), "utf8"), "accepted a\n", "native root edits are already live before journal recovery");
  assert.equal(await readFile(join(project, "b.txt"), "utf8"), "accepted b\n", "native root edits are already live before journal recovery");
  const [stillPending] = await runtime.journal.listIncomplete(rootId);
  assert.equal(stillPending?.id, pending.id);
  assert.equal(stillPending?.status, "recovery-required", "the transaction itself still requires explicit recovery");
  assert.equal(stillPending.recoveryReason, interruption);
  await assert.rejects(staleRecover(rootId, pending.id), /abort|stale|closed/i);

  answers.push("Explicitly recover a selected transaction", pending.id);
  await native.prompt("/review recovery");
  await wait(confirmation);
  const notice = notices.find(text => text.includes(pending.id) && text.includes("RECOVERY REQUIRED"));
  assert.match(notice ?? "", /checked paths \(metadata only; no exchange planned\): project:a\.txt, project:b\.txt/);
  assert.ok(notice?.includes(`Reason: ${interruption}`));
  assert.equal(await readFile(join(project, "b.txt"), "utf8"), "accepted b\n", "live root edits remain applied while the journal awaits confirmation");
  assert.equal((await runtime.journal.listIncomplete(rootId)).length, 1);
  if (stale) await writeFile(join(project, "b.txt"), "editor save\n");
  yes.resolve();
  await wait(completed[0]!);
  assert.ok(notices.includes(`${resultNotice} Journal: ${pending.id}${stale ? "\nReason: Project destination changed before the review metadata was committed." : ""}`));
  assert.equal(await readFile(join(project, "a.txt"), "utf8"), "accepted a\n");
  assert.equal(await readFile(join(project, "b.txt"), "utf8"), stale ? "editor save\n" : "accepted b\n");
  if (stale) await assert.rejects(runtime.journal.requireAppliedEntry(rootId, pending.id));
  else assert.equal((await runtime.journal.requireAppliedEntry(rootId, pending.id)).status, "applied");
  assert.deepEqual(await runtime.journal.listIncomplete(rootId), []);
  assert.deepEqual(dialogs, ["Recover edit transaction"]);
  assert.equal(confirmations, 1);
  await native.prompt("/review recovery");
  await wait(completed[1]!);
  assert.equal(confirmations, 1, "nothing is retried after the selected journal has been committed");
  assert.deepEqual(errors, []);
  assert.equal(authCalls, 0);
  assert.equal(modelRequests, 0);
});
