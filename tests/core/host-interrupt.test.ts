import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { createEventChannel } from "../../core/events.ts";
import { createKeyedLock } from "../../core/locks.ts";
import type { ManagedPiStart } from "../../core/pi/index.ts";
import { interruptManagedAgent, ManagedInterruptError } from "../../core/pi/interrupt.ts";
import { createManagedTui } from "../../core/pi/tui.ts";
import type { AgentRunner, QueuedInput, RunnerEvents } from "../../core/sessions/index.ts";
import { testRuntime, testScope } from "../helpers/runtime.ts";

type Terminal = Parameters<Parameters<ExtensionUIContext["custom"]>[0]>[0]["terminal"];
type Stage = "clear" | "merge" | "approvals" | "commands" | "abort";
const queued: readonly QueuedInput[] = [
  { id: "first", text: "repeated text", intent: "steer", queuedAt: "2026-01-01T00:00:00Z" },
  { id: "second", text: "repeated text", intent: "followUp", queuedAt: "2026-01-01T00:00:01Z" },
];

function fixture(options: { fail?: Stage; abort?: () => Promise<void>; approvals?: () => Promise<void>; commands?: () => Promise<void>; concurrentDraft?: readonly QueuedInput[] } = {}) {
  const calls: string[] = [];
  let nativeQueue = [...queued];
  let draft: readonly QueuedInput[] = [queued[0]!];
  const locks = createKeyedLock();
  const stage = (name: Stage): void => { calls.push(name); if (options.fail === name) throw new Error(`Failed ${name}`); };
  const base = testRuntime().runtime;
  const runtime = { ...base,
    sessions: { ...base.sessions,
      async withInputLock<T>(agentId: string, action: () => Promise<T>): Promise<T> {
        assert.equal(agentId, "root"); calls.push("lock");
        return locks.withLock(agentId, async () => { calls.push("locked"); try { return await action(); } finally { calls.push("unlocked"); } });
      },
      async mergeDraft(agentId: string, inputs: readonly QueuedInput[]) {
        assert.equal(agentId, "root"); stage("merge");
        if (options.concurrentDraft) draft = options.concurrentDraft;
        draft = [...draft, ...inputs.filter(input => !draft.some(item => item.id === input.id))];
      },
      async recordInterruption(agentId: string) { assert.equal(agentId, "root"); calls.push("record"); },
    },
    approvals: { ...base.approvals, async cancelPendingFor(agentId: string) { assert.equal(agentId, "root"); stage("approvals"); await options.approvals?.(); calls.push("approvals:ack"); } },
    commands: { ...base.commands, async cancelFor(agentId: string) { assert.equal(agentId, "root"); stage("commands"); await options.commands?.(); calls.push("commands:ack"); } },
  };
  const runner: AgentRunner = {
    agentId: "root", kind: "interactive", events: createEventChannel<RunnerEvents>().source,
    async submit() { throw new Error("Not used"); }, async promptUntilSettled() { throw new Error("Not used"); },
    async clearQueuedInput() { stage("clear"); const inputs = nativeQueue; nativeQueue = []; return inputs; },
    async abortAndWait() { stage("abort"); await options.abort?.(); calls.push("abort:ack"); },
    async setVisibleTools() {}, async close() {},
  };
  return { runtime, runner, calls, get draft() { return draft; } };
}

function fakeTerminal() {
  let input!: (data: string) => void;
  const terminal: Terminal = {
    start(onInput) { input = onInput; }, stop() {}, async drainInput() {}, write() {},
    columns: 90, rows: 30, kittyProtocolActive: false,
    moveBy() {}, hideCursor() {}, showCursor() {}, clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {},
  };
  return { terminal, input(data: string) { input(data); } };
}

function request(runtime: ManagedPiStart["runtime"]): ManagedPiStart {
  return {
    mode: "interactive", runtime, scope: testScope(), extensions: [], nativeOptions: { noTools: "all", tools: [] },
    startupPolicy: { resourceDiscovery: "disabled", resources: "explicit-policy-readable-only", hostShell: "forbidden", indirectTools: "disabled-until-policy-backed", restoredContext: "policy-filtered-before-model", nativeFileAttachments: "disabled-or-intercepted-before-read" },
  };
}
async function tick(): Promise<void> { await new Promise((resolve) => setImmediate(resolve)); }

test("host Esc and Ctrl+C: preserve typed editor text and ID-keyed drafts, cancel both services, and do not duplicate repeated-text inputs", { timeout: 10000 }, async (t) => {
  for (const key of ["\u001b", "\u0003"]) await t.test(key === "\u001b" ? "Esc" : "Ctrl+C", async () => {
    const state = fixture(); const terminal = fakeTerminal();
    const ui = await createManagedTui(request(state.runtime), state.runner, { terminal: terminal.terminal });
    const waiting = ui.run();
    try {
      ui.ui.setEditorText("already typed"); terminal.input(key); await tick();
      assert.equal(ui.ui.getEditorText(), "already typed\n\nrepeated text\n\nrepeated text");
      assert.deepEqual(state.draft, queued);
      assert.equal(state.calls.filter((call) => call === "lock").length, 1);
      assert.ok(state.calls.indexOf("record") > state.calls.indexOf("approvals:ack"));
      assert.ok(state.calls.indexOf("record") > state.calls.indexOf("commands:ack"));
      assert.ok(state.calls.indexOf("record") > state.calls.indexOf("abort:ack"));
      terminal.input(key); await tick();
      assert.equal(ui.ui.getEditorText(), "already typed\n\nrepeated text\n\nrepeated text");
      assert.deepEqual(state.draft, queued);
      assert.equal(state.calls.filter((call) => call === "record").length, 2);
    } finally { ui.close(); await waiting; }
  });
});

test("host interrupt: draft/cleanup failures still attempt independent cancellations and abort, retain unsent IDs and release the single lock", { timeout: 10000 }, async (t) => {
  for (const fail of ["clear", "merge", "approvals", "commands", "abort"] as const) await t.test(fail, async () => {
    const state = fixture({ fail });
    await assert.rejects(interruptManagedAgent(state.runtime, state.runner), (error: unknown) => {
      assert.ok(error instanceof ManagedInterruptError);
      assert.deepEqual(error.unsent, fail === "clear" ? [] : queued);
      assert.ok(error.errors.some((cause: unknown) => cause instanceof Error && cause.message === `Failed ${fail}`));
      return true;
    });
    for (const name of ["approvals", "commands", "abort"]) assert.ok(state.calls.includes(name), `${name} was not attempted after ${fail}`);
    assert.equal(state.calls.filter((call) => call === "lock").length, 1);
    assert.equal(state.calls.at(-1), "unlocked");
    assert.equal(state.calls.includes("record"), !["approvals", "commands", "abort"].includes(fail));
    if (fail === "merge") assert.deepEqual(state.draft, [queued[0]!]);
  });
});

test("host interrupt: approval cancellation may wait on command cancellation without blocking abort or reporting an early acknowledgement", { timeout: 10000 }, async () => {
  let finishApprovals!: () => void;
  const approvals = new Promise<void>((resolve) => { finishApprovals = resolve; });
  let finishAbort!: () => void;
  const aborted = new Promise<void>((resolve) => { finishAbort = resolve; });
  const state = fixture({ approvals: () => approvals, async commands() { finishApprovals(); }, abort: () => aborted });
  const interruption = interruptManagedAgent(state.runtime, state.runner);
  await tick();
  assert.ok(state.calls.includes("approvals:ack")); assert.ok(state.calls.includes("commands:ack"));
  assert.equal(state.calls.includes("record"), false);
  finishAbort(); assert.deepEqual(await interruption, queued);
  assert.equal(state.calls.filter((call) => call === "record").length, 1);
});

test("host Esc: editor restoration survives failed draft storage and never overwrites text changed while awaiting cancellation", { timeout: 10000 }, async (t) => {
  await t.test("partial failure", async () => {
    const state = fixture({ fail: "merge" }); const terminal = fakeTerminal();
    const ui = await createManagedTui(request(state.runtime), state.runner, { terminal: terminal.terminal }); const waiting = ui.run();
    try {
      ui.ui.setEditorText("typed"); terminal.input("\u001b"); await tick();
      assert.equal(ui.ui.getEditorText(), "typed\n\nrepeated text\n\nrepeated text");
      assert.deepEqual(state.draft, [queued[0]!]);
      assert.ok(state.calls.includes("approvals:ack") && state.calls.includes("commands:ack") && state.calls.includes("abort:ack"));
    } finally { ui.close(); await waiting; }
  });
  await t.test("new editor contents", async () => {
    let finishAbort!: () => void; const aborted = new Promise<void>((resolve) => { finishAbort = resolve; });
    const state = fixture({ abort: () => aborted }); const terminal = fakeTerminal();
    const ui = await createManagedTui(request(state.runtime), state.runner, { terminal: terminal.terminal }); const waiting = ui.run();
    try {
      ui.ui.setEditorText("old text"); terminal.input("\u001b"); await tick();
      ui.ui.setEditorText("new text typed during abort"); finishAbort(); await tick();
      assert.equal(ui.ui.getEditorText(), "new text typed during abort"); assert.deepEqual(state.draft, queued);
    } finally { finishAbort(); ui.close(); await waiting; }
  });
});


test("managed interrupt appends without overwriting a concurrent draft change", async () => {
  const edited = { ...queued[0]!, id: "editor", text: "new editor draft" };
  const state = fixture({ concurrentDraft: [edited] });
  assert.deepEqual(await interruptManagedAgent(state.runtime, state.runner), queued);
  assert.deepEqual(state.draft, [edited, ...queued]);
});
