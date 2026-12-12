import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import extension, { REJECTED_ENTRY_TYPE } from "../../../extensions/context-attachments/index.ts";
import { SEND_ENTRY_TYPE } from "../../../extensions/context-attachments/composer.ts";
import type { AttachmentSendManifest } from "../../../extensions/context-attachments/composer.ts";
import { createControlledLoader, createControlledSession } from "../../../core/pi/sdk.ts";
import { createEphemeralModelRuntime } from "../../../core/pi/host.ts";
import { createNativeRunner } from "../../../core/pi/runners.ts";
import type { NativeSession } from "../../../core/pi/runners.ts";
import { createManagedTui } from "../../../core/pi/tui.ts";
import type { ManagedPiStart } from "../../../core/pi/index.ts";
import type { InputReceipt } from "../../../core/sessions/index.ts";
import { testRuntime } from "../../helpers/runtime.ts";
import { fixture } from "./fixtures.ts";

type Terminal = Parameters<Parameters<ExtensionUIContext["custom"]>[0]>[0]["terminal"];
async function nativeFixture(t: TestContext, queued = false) {
  const project = await mkdtemp(fileURLToPath(new URL("./.native-", import.meta.url)));
  const f = await fixture();
  const { runtime: base, channel } = testRuntime();
  const runtime = { ...base, workspace: { ...base.workspace, ...f.workspace }, transcripts: f.transcripts, attachments: f.service };
  const models = await createEphemeralModelRuntime();
  const model = models.getModels("anthropic")[0]!;
  const manager = SessionManager.inMemory(project);
  const loader = await createControlledLoader(project, [extension.forManagedStartup(runtime)]);
  const session = await createControlledSession({ cwd: project, loader, manager, settings: SettingsManager.inMemory({ compaction: { enabled: false } }), models, provider: model.provider, modelId: model.id });
  const errors: string[] = [];
  const native: NativeSession = queued ? {
    // Exercise the actual SDK steer/followUp and clearQueue implementations without a model
    // request. Only the test's prompt boundary selects explicit native queue submission.
    async prompt(text, options) {
      const disposition = options?.streamingBehavior === "followUp"
        ? await session.followUp(text, options.images, { source: options.source ?? "interactive" })
        : await session.steer(text, options?.images, { source: options?.source ?? "interactive" });
      options?.preflightResult?.(disposition);
    },
    subscribe: session.subscribe.bind(session), clearQueue: session.clearQueue.bind(session), abort: session.abort.bind(session),
    setActiveToolsByName: session.setActiveToolsByName.bind(session), getSteeringMessages: session.getSteeringMessages.bind(session), getFollowUpMessages: session.getFollowUpMessages.bind(session),
  } : session;
  const receiptWaiters: ((receipt: InputReceipt) => void)[] = [];
  const runner = createNativeRunner({ agentId: "root", kind: "interactive", session: native, async cancelFor() {}, async validateTools() {}, onReceipt(receipt) { receiptWaiters.shift()?.(receipt); } });
  const off = runner.events.subscribe("input", (event) => {
    if (event.state !== "queued") channel.publish("input.changed", { agentId: event.agentId, inputId: event.inputId, state: event.state });
  });
  await session.bindExtensions({ mode: "rpc", onError(error) { errors.push(`${error.event}: ${error.error}`); } });
  t.after(async () => {
    try { await runner.clearQueuedInput(); await runner.close(); await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); }
    finally { off(); session.dispose(); await f.service.close(); await rm(project, { recursive: true, force: true }); }
  });
  return { ...f, runtime, channel, session, manager, runner, errors, nextReceipt: () => new Promise<InputReceipt>((resolve) => receiptWaiters.push(resolve)) };
}

test("actual controlled TUI keeps a newer draft when an older asynchronous attachment read fails", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t);
  let onInput!: (data: string) => void;
  const terminal: Terminal = {
    start(input) { onInput = input; }, stop() {}, async drainInput() {}, write() {}, columns: 90, rows: 30, kittyProtocolActive: false,
    moveBy() {}, hideCursor() {}, showCursor() {}, clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {},
  };
  const request: ManagedPiStart = { mode: "interactive", runtime: f.runtime, scope: f.runtime.scope, extensions: [], nativeOptions: { noTools: "all", tools: [] }, startupPolicy: { resourceDiscovery: "disabled", resources: "explicit-policy-readable-only", hostShell: "forbidden", indirectTools: "disabled-until-policy-backed", restoredContext: "policy-filtered-before-model", nativeFileAttachments: "disabled-or-intercepted-before-read" } };
  const tui = await createManagedTui(request, f.runner, { terminal });
  await f.session.bindExtensions({ mode: "tui", uiContext: tui.ui });
  let readStarted!: () => void;
  let finish!: () => void;
  const reading = new Promise<void>((resolve) => { readStarted = resolve; });
  const paused = new Promise<void>((resolve) => { finish = resolve; });
  f.workspace.readAllowedFile = async () => { readStarted(); await paused; throw new Error("permission revoked during read"); };
  const waiting = tui.run();
  try {
    const receipt = f.nextReceipt();
    const original = '@"src/file with spaces.ts":2-3';
    tui.ui.setEditorText(original);
    onInput("\r");
    await reading;
    onInput("newer unsent draft");
    assert.equal(tui.ui.getEditorText(), "newer unsent draft");
    finish();
    assert.equal((await receipt).disposition, "handled");
    assert.equal(tui.ui.getEditorText(), `newer unsent draft\n${original}`, "rejected draft appended after (never over) newer text");
    const rejected = f.manager.getEntries().find((entry) => entry.type === "custom" && entry.customType === REJECTED_ENTRY_TYPE);
    assert.ok(rejected?.type === "custom");
    assert.equal((rejected.data as { text: string }).text, original);
    assert.ok((rejected.data as { inputId: string }).inputId, "real managed input ID survives asynchronous rejection");
    assert.deepEqual(f.errors, []);
  } finally { finish(); tui.close(); await waiting; }
});

test("actual Pi native queues: clearing equal-text InputIds releases the generated map for a restored retry exactly once", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true);
  const map = await f.generated();
  await f.service.queueDraftReference("root", { kind: "generated", attachmentId: map.id });
  assert.equal((await f.runner.submit({ id: "native-first", text: "same prompt", intent: "steer" })).disposition, "queued");
  assert.equal((await f.runner.submit({ id: "native-equal-text", text: "same prompt", intent: "followUp" })).disposition, "queued");
  assert.match(f.session.getSteeringMessages()[0]!, /generated attachment/);
  assert.equal(f.session.getFollowUpMessages()[0], "same prompt");
  const originalManifest = f.manager.getEntries().find((entry) => entry.type === "custom" && entry.customType === SEND_ENTRY_TYPE);
  assert.ok(originalManifest?.type === "custom");
  assert.equal((originalManifest.data as AttachmentSendManifest).inputId, "native-first");
  const unsent = await f.runner.clearQueuedInput();
  assert.deepEqual(unsent.map((input) => [input.id, input.text]), [["native-first", "same prompt"], ["native-equal-text", "same prompt"]]);
  assert.equal(f.session.pendingMessageCount, 0);
  assert.equal((await f.service.draftReferences("root")).length, 1, "cancellation cannot consume an unpersisted map");
  const retry = await f.runner.submit({ id: "native-restored-retry", text: unsent[0]!.text, intent: "steer" });
  assert.equal(retry.disposition, "queued");
  const retriedText = f.session.getSteeringMessages()[0]!;
  assert.match(retriedText, /generated attachment/);
  f.channel.publish("input.changed", { agentId: "root", inputId: "native-first", state: "cancelled" });
  await f.runner.submit({ id: "native-after-retry", text: "same prompt", intent: "followUp" });
  assert.equal(f.session.getFollowUpMessages()[0], "same prompt", "late cancellation cannot release the retry's claim");
  const context = await f.session.extensionRunner.emitContext([{ role: "user", content: retriedText, timestamp: 1 }]);
  const message = context[0]!;
  assert.equal(message.role, "user");
  if (message.role !== "user") throw new Error("expected user context");
  const resolved = typeof message.content === "string" ? message.content : message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
  assert.equal(resolved.split(map.text).length - 1, 1);
  assert.deepEqual(f.errors, []);
});
