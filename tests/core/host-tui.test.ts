import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { createManagedTui } from "../../core/pi/tui.ts";
import { createEventChannel } from "../../core/events.ts";
import type { ManagedPiStart } from "../../core/pi/index.ts";
import type { AgentRunner, RunnerEvents } from "../../core/sessions/index.ts";
import { testRuntime, testScope } from "../helpers/runtime.ts";

type Terminal = Parameters<Parameters<ExtensionUIContext["custom"]>[0]>[0]["terminal"];
test("host TUI: real Pi components isolate custom-screen Ctrl+C and disable native path/clipboard reads", async () => {
  let input!: (data: string) => void;
  let output = ""; let stopped = false;
  const terminal: Terminal = {
    start(onInput) { input = onInput; }, stop() { stopped = true; },
    async drainInput() {}, write(text) { output += text; }, columns: 90, rows: 30, kittyProtocolActive: false,
    moveBy() {}, hideCursor() {}, showCursor() {}, clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {},
  };
  const accepted: string[] = [];
  const runnerEvents = createEventChannel<RunnerEvents>();
  const runner: AgentRunner = {
    agentId: "root", kind: "interactive", events: runnerEvents.source,
    async submit(message) { accepted.push(message.text); return { id: message.id, agentId: "root", disposition: "handled" }; },
    async promptUntilSettled() { throw new Error("not used"); }, async clearQueuedInput() { return []; }, async abortAndWait() {}, async setVisibleTools() {}, async close() {},
  };
  const { runtime } = testRuntime();
  let rootInterrupts = 0;
  const request: ManagedPiStart = {
    mode: "interactive", scope: testScope(), extensions: [], nativeOptions: { noTools: "all", tools: [] },
    runtime: { ...runtime,
      sessions: { ...runtime.sessions, async withInputLock<T>(_id: string, action: () => Promise<T>) { rootInterrupts++; return action(); }, async recordInterruption() {} },
      approvals: { ...runtime.approvals, async cancelPendingFor() {} },
      commands: { ...runtime.commands, async cancelFor() {} },
    },
    startupPolicy: { resourceDiscovery: "disabled", resources: "explicit-policy-readable-only", hostShell: "forbidden", indirectTools: "disabled-until-policy-backed", restoredContext: "policy-filtered-before-model", nativeFileAttachments: "disabled-or-intercepted-before-read" },
  };
  const ui = await createManagedTui(request, runner, { terminal });
  const waiting = ui.run();
  try {
    ui.ui.setEditorText("@/host/private-file is literal text"); input("\r");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(accepted, ["@/host/private-file is literal text"]);
    // Ctrl+V is consumed globally, with no native clipboard handler installed.
    input("\u0016");
    ui.ui.setEditorText("!touch /host/file"); input("\r");
    await new Promise((resolve) => setImmediate(resolve)); assert.equal(accepted.length, 1);
    let disposed = false;
    ui.ui.setEditorText("root draft");
    const selected = ui.ui.custom<string>((_tui, _theme, _keys, done) => ({ render: () => ["managed screen"], invalidate() {}, handleInput(data) { if (data === "\u0003") done("closed"); }, dispose() { disposed = true; } }));
    await new Promise((resolve) => setImmediate(resolve)); input("\u0003");
    assert.equal(disposed, true); assert.equal(await selected, "closed");
    assert.equal(rootInterrupts, 0); assert.equal(ui.ui.getEditorText(), "root draft");
    input("\u0003");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(rootInterrupts, 1, "Ctrl+C still interrupts the root outside a custom screen");
    await assert.rejects(ui.ui.custom(() => { throw new Error("component failed"); }), /component failed/);
    const cancellation = new AbortController();
    const confirmation = ui.ui.confirm("Cancel test", "Must not hang on model/tool abort", { signal: cancellation.signal });
    cancellation.abort(); assert.equal(await confirmation, false);
    assert.ok(output.length > 0);
  } finally { ui.close(); await waiting; }
  assert.equal(stopped, true);
});
