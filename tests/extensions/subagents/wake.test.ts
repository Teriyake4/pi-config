import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import type { ExtensionToolContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import extension from "../../../extensions/subagents/index.ts";
import { NOTIFICATION_HOLD_MS, WAKE_MESSAGE_TYPE } from "../../../extensions/subagents/registration.ts";
import { resultDeliveryIds, resultMessage, ResultDeliveryLedger, RESULT_MESSAGE_TYPE } from "../../../extensions/subagents/delivery.ts";
import type { PendingResult } from "../../../core/sessions/index.ts";
import type { ExtensionAPI, ExtensionContext } from "../../../core/pi/index.ts";
import { unavailableService } from "../../helpers/runtime.ts";
import { deferred, fixture, until } from "./fixtures.ts";

const timeout = { timeout: 30000 };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
type Sent = { content: string; triggerTurn: boolean | undefined; details: unknown };

async function harness(t: TestContext, options: { limited?: boolean } = {}) {
  const f = await fixture(t);
  const runtime = await f.runtime();
  if (options.limited) {
    const require = runtime.sessions.requireAgent.bind(runtime.sessions);
    runtime.sessions.requireAgent = async (id) => {
      const agent = await require(id);
      return id === "root" ? { ...agent, childOptions: { ...agent.childOptions, maxTurns: 3 } } : agent;
    };
  }
  const handlers = new Map<string, (event: never, ctx: ExtensionContext) => unknown>();
  const tools = new Map<string, Pick<Parameters<ExtensionAPI["registerTool"]>[0], "execute">>();
  const entries: SessionEntry[] = [];
  const sent: Sent[] = [];
  const state: { idle: boolean; session: string; isIdle?: () => boolean; failPassive?: boolean } = { idle: true, session: "" };

  const pi: ExtensionAPI = {
    ...unavailableService<ExtensionAPI>("pi"),
    on(event, handler) { handlers.set(event, handler); return () => { handlers.delete(event); }; },
    registerTool(tool) { tools.set(tool.name, { execute: tool.execute }); },
    registerCommand() {},
    sendMessage(message, opts) {
      assert.equal(typeof message.content, "string");
      if (!opts?.triggerTurn && state.failPassive) throw new Error("passive send failed");
      sent.push({ content: message.content as string, triggerTurn: opts?.triggerTurn, details: message.details });
      const entry = { type: "custom_message", id: `entry:${sent.length}`, parentId: null, timestamp: "now", ...message } as SessionEntry;
      // The nudge is not appended here: tests start its run explicitly (or drop it).
      if (!opts?.triggerTurn) entries.push(entry);
    },
  };
  const root = await f.sessions.requireAgent("root");
  state.session = root.session.id;
  const context: ExtensionContext = {
    ...unavailableService<ExtensionContext>("ctx"),
    hasUI: false, mode: "rpc", isIdle: () => state.isIdle ? state.isIdle() : state.idle, hasPendingMessages: () => false, signal: undefined,
    sessionManager: { ...unavailableService<ExtensionContext["sessionManager"]>("session"), getEntries: () => entries, getSessionId: () => state.session, getSessionFile: () => root.session.file },
    ui: unavailableService<ExtensionContext["ui"]>("ui"),
  };
  const emit = async (type: string, event: unknown) => handlers.get(type)?.(event as never, context);
  await extension.forManagedStartup(runtime)(pi);
  await emit("session_start", { type: "session_start" });
  const gate = deferred(); t.after(() => gate.resolve());
  f.behavior.prompt = async () => { await gate.promise; };
  const toolContext: ExtensionToolContext = { ...context, ...unavailableService<ExtensionToolContext>("toolCtx") };
  const spawn = async (name: string) => {
    await tools.get("agent")!.execute("call", { prompt: `work ${name}`, description: name, name, run_in_background: true }, undefined, undefined, toolContext);
  };
  const call = (name: string, params: object, signal?: AbortSignal) => tools.get(name)!.execute("call", params, signal, undefined, toolContext);
  /**
   * A parent run starts like Pi: `before_agent_start`, then (unless `fail`, a preparation failure
   * after the handlers) the returned message is appended and `message_end` acknowledges it.
   */
  const start = async (messageType: "user" | "custom", fail = false) => {
    state.idle = false;
    const result = await emit("before_agent_start", { type: "before_agent_start", messageType }) as { message?: { customType: string; content: string; display: boolean; details: unknown } } | undefined;
    if (fail) { state.idle = true; return result?.message; }
    if (result?.message) {
      entries.push({ type: "custom_message", id: `start:${entries.length}`, parentId: null, timestamp: "now", ...result.message } as SessionEntry);
      await emit("message_end", { type: "message_end", message: { role: "custom", ...result.message } });
    }
    return result?.message;
  };
  const settle = async (aborted = false) => { state.idle = true; await emit("agent_settled", { type: "agent_settled", aborted }); };
  return { f, runtime, emit, entries, sent, state, gate, spawn, call, root, start, settle };
}

async function children(h: Awaited<ReturnType<typeof harness>>) {
  return (await h.f.sessions.listAgents("root")).filter((agent) => agent.parentId === "root");
}

test("(a) idle parent: one nudge without results; the nudge run carries them exactly once, name-only", timeout, async (t) => {
  const h = await harness(t);
  await h.spawn("alpha");
  await until(() => h.f.scripts.size === 1);
  const [child] = await children(h); assert.ok(child);
  h.gate.resolve();
  await until(() => h.sent.length === 1);
  await sleep(NOTIFICATION_HOLD_MS * 2);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0]!.triggerTurn, true);
  assert.equal(resultDeliveryIds([{ customType: WAKE_MESSAGE_TYPE, details: h.sent[0]!.details }]).size, 0, "nudge carries no results");
  assert.doesNotMatch(h.sent[0]!.content, /alpha/);
  const message = await h.start("custom");
  assert.ok(message); assert.match(message.content, /alpha/);
  assert.ok(!message.content.includes(child.id) && !message.content.includes(child.lastRunId!), "no raw IDs");
  await until(async () => (await h.f.sessions.pendingResults("root")).length === 0);
  await h.settle();
  await sleep(NOTIFICATION_HOLD_MS * 2);
  assert.equal(h.sent.length, 1); assert.equal(resultCards(h).length, 1);
});

test("two completions within the hold window: one nudge; one message in completion order", timeout, async (t) => {
  const h = await harness(t);
  await h.spawn("alpha"); await h.spawn("beta");
  await until(() => h.f.scripts.size === 2);
  h.gate.resolve();
  await until(async () => (await h.f.sessions.pendingResults("root")).length === 2);
  await until(() => h.sent.length >= 1);
  await sleep(NOTIFICATION_HOLD_MS * 2);
  assert.equal(h.sent.length, 1); assert.equal(h.sent[0]!.triggerTurn, true);
  const order = (await h.f.sessions.pendingResults("root")).map((result) => result.outcome.agentId);
  const names = new Map((await children(h)).map((agent) => [agent.id, agent.name!]));
  const message = await h.start("custom");
  const positions = order.map((id) => message!.content.indexOf(names.get(id)!));
  assert.ok(positions.every((p) => p >= 0)); assert.deepEqual([...positions].sort((a, b) => a - b), positions, "completion order");
  await until(async () => (await h.f.sessions.pendingResults("root")).length === 0);
});

test("busy parent: boundary steer, never a triggerTurn send; becoming busy during the hold is not duplicated", timeout, async (t) => {
  const h = await harness(t);
  await h.spawn("alpha");
  await until(() => h.f.scripts.size === 1);
  h.gate.resolve();
  await sleep(NOTIFICATION_HOLD_MS / 4);
  h.state.idle = false; // the user starts a turn inside the hold window
  await until(async () => (await h.f.sessions.pendingResults("root")).length === 1);
  await sleep(NOTIFICATION_HOLD_MS * 2);
  assert.equal(h.sent.length, 0);
  const result = await h.emit("turn_end", { type: "turn_end", outcome: "completed", entries: [], context: { pendingMessages: [] } }) as { entries: { content: string }[]; continue: boolean };
  assert.equal(result.continue, true); assert.equal(result.entries.length, 1); assert.match(result.entries[0]!.content, /alpha/);
  assert.equal(h.sent.length, 0, "boundary delivery only");
});

for (const [label, setup] of [
  ["failed", async (h: Awaited<ReturnType<typeof harness>>) => { h.state.idle = false; await h.emit("agent_before_settle", { type: "agent_before_settle", outcome: "error", entries: [], context: { pendingMessages: [] } }); h.state.idle = true; await h.emit("agent_settled", { type: "agent_settled", aborted: false }); }],
  ["budget-limited", async () => {}],
] as const) {
  test(`${label} parent: a later child completion still wakes it (triggerTurn true)`, timeout, async (t) => {
    const h = await harness(t, { limited: label === "budget-limited" });
    await setup(h);
    await h.spawn("alpha");
    await until(() => h.f.scripts.size === 1);
    h.gate.resolve();
    await until(() => h.sent.length === 1);
    await sleep(NOTIFICATION_HOLD_MS * 2);
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0]!.triggerTurn, true);
  });
}

const userAbort = async (h: Awaited<ReturnType<typeof harness>>) => {
  h.state.idle = false;
  await h.emit("agent_before_settle", { type: "agent_before_settle", outcome: "aborted", entries: [], context: { pendingMessages: [] } });
  h.state.idle = true;
  await h.emit("agent_settled", { type: "agent_settled", aborted: true });
};
const resultCards = (h: Awaited<ReturnType<typeof harness>>) => h.entries.filter((e) => (e as { customType?: string }).customType === RESULT_MESSAGE_TYPE);

test("(e) aborted parent: a later completion is shown passively (no nudge), acked, not re-injected next run; then nudges resume", timeout, async (t) => {
  const h = await harness(t);
  await h.start("user");
  await userAbort(h);
  await h.spawn("alpha");
  await until(() => h.f.scripts.size === 1);
  h.gate.resolve();
  await until(() => h.sent.length === 1);
  await sleep(NOTIFICATION_HOLD_MS * 3);
  assert.equal(h.sent.length, 1, "one passive send");
  assert.equal(h.sent[0]!.triggerTurn, false, "no triggerTurn");
  assert.match(h.sent[0]!.content, /alpha/);
  assert.equal(resultCards(h).length, 1, "card shown before the next prompt");
  await until(async () => (await h.f.sessions.pendingResults("root")).length === 0);
  const message = await h.start("user");
  assert.equal(message, undefined, "not re-injected by before_agent_start");
  const context = h.entries.filter((e) => (e as { customType?: string }).customType === RESULT_MESSAGE_TYPE && /alpha/.test(String((e as { content?: unknown }).content)));
  assert.equal(context.length, 1, "run context contains it exactly once");
  await h.settle();
  await sleep(NOTIFICATION_HOLD_MS * 2);
  assert.equal(h.sent.length, 1); assert.equal(resultCards(h).length, 1, "present once");
  // Idle completions nudge again.
  const gate2 = deferred(); t.after(() => gate2.resolve());
  h.f.behavior.prompt = async () => { await gate2.promise; };
  await h.spawn("beta");
  await until(() => h.f.scripts.size === 2);
  gate2.resolve();
  await until(() => h.sent.length === 2);
  assert.equal(h.sent[1]!.triggerTurn, true);
  assert.match((await h.start("custom"))!.content, /beta/);
});

test("(e) aborted parent: a failed passive send is released and delivered by the next run", timeout, async (t) => {
  const h = await harness(t);
  await h.start("user");
  await userAbort(h);
  h.state.failPassive = true;
  await h.spawn("alpha");
  await until(() => h.f.scripts.size === 1);
  h.gate.resolve();
  await until(async () => (await h.f.sessions.pendingResults("root")).length === 1);
  await sleep(NOTIFICATION_HOLD_MS * 3);
  assert.equal(h.sent.length, 0); assert.equal(resultCards(h).length, 0);
  h.state.failPassive = false;
  const message = await h.start("user");
  assert.match(message!.content, /alpha/);
  await until(async () => (await h.f.sessions.pendingResults("root")).length === 0);
  assert.equal(resultCards(h).length, 1);
});

test("(e) user aborts during the hold window: no nudge", timeout, async (t) => {
  const h = await harness(t);
  await h.spawn("alpha");
  await until(() => h.f.scripts.size === 1);
  h.state.idle = false; // the user's run is active while the child completes
  h.gate.resolve();
  await until(async () => (await h.f.sessions.pendingResults("root")).length === 1);
  await sleep(NOTIFICATION_HOLD_MS / 4);
  await h.emit("agent_before_settle", { type: "agent_before_settle", outcome: "aborted", entries: [], context: { pendingMessages: [] } });
  await h.settle(true);
  await sleep(NOTIFICATION_HOLD_MS * 3);
  assert.ok(h.sent.every((s) => s.triggerTurn === false), "no nudge (an aborted run may only hand results over passively)");
  const pending = (await h.f.sessions.pendingResults("root")).length;
  if (h.sent.length === 0) assert.equal(pending, 1, "kept for the next run");
});

test("nudge run aborted after delivery: no second nudge, no duplicate", timeout, async (t) => {
  const h = await harness(t);
  await h.spawn("alpha");
  await until(() => h.f.scripts.size === 1);
  h.gate.resolve();
  await until(() => h.sent.length === 1);
  await h.start("custom");
  await userAbort(h);
  await sleep(NOTIFICATION_HOLD_MS * 3);
  assert.equal(h.sent.length, 1, "no duplicate");
  assert.equal(resultCards(h).length, 1);
});

test("failed child: the delivered result states the outcome", timeout, async (t) => {
  const h = await harness(t);
  h.f.behavior.prompt = async () => { await h.gate.promise; throw new Error("boom"); };
  await h.spawn("alpha");
  await until(() => h.f.scripts.size === 1);
  h.gate.resolve();
  await until(() => h.sent.length === 1);
  assert.equal(h.sent[0]!.triggerTurn, true);
  assert.match((await h.start("custom"))!.content, /^Subagent alpha: failed/);
});

test("stopped / budget-limited child outcomes are named in the card", () => {
  const base = { deliveryId: "d", parentId: "root", outcome: { runId: "r1", agentId: "a1", summary: "s" } } as const;
  assert.match(resultMessage({ ...base, outcome: { ...base.outcome, status: "interrupted" } }, "alpha").content, /^Subagent alpha: stopped/);
  assert.match(resultMessage({ ...base, outcome: { ...base.outcome, status: "interrupted", error: "Child stopped at its turn limit (3 model turns); work may be incomplete." } }, "alpha").content, /^Subagent alpha: budget-limited/);
  assert.match(resultMessage({ ...base, outcome: { ...base.outcome, status: "completed" } }, "alpha").content, /^Subagent alpha: completed/);
});

test("wake-up turn that fails immediately: no retry loop", timeout, async (t) => {
  const h = await harness(t);
  await h.spawn("alpha");
  await until(() => h.f.scripts.size === 1);
  h.gate.resolve();
  await until(() => h.sent.length === 1);
  // The woken turn fails at once (provider error) and the parent goes idle again.
  h.state.idle = false;
  await h.emit("before_agent_start", { type: "before_agent_start", messageType: "custom" });
  await h.emit("agent_before_settle", { type: "agent_before_settle", outcome: "error", entries: [], context: { pendingMessages: [] } });
  h.state.idle = true;
  await h.emit("agent_settled", { type: "agent_settled", aborted: false });
  await sleep(NOTIFICATION_HOLD_MS * 3);
  assert.equal(h.sent.length, 1, "single wake-up per batch");
});

test("get_subagent_result before delivery cancels the exact run's notification, durably across restart", timeout, async (t) => {
  const h = await harness(t);
  h.state.idle = false; // hold any delivery
  await h.spawn("alpha");
  await until(() => h.f.scripts.size === 1);
  h.gate.resolve();
  await until(async () => (await h.f.sessions.pendingResults("root")).length === 1);
  const read = await h.call("get_subagent_result", { agent: "alpha", wait: true });
  assert.equal(read.isError, false);
  await until(async () => (await h.f.sessions.pendingResults("root")).length === 0);
  h.state.idle = true;
  await h.emit("agent_settled", { type: "agent_settled", aborted: false });
  await sleep(NOTIFICATION_HOLD_MS * 2);
  assert.equal(h.sent.length, 0);
  await h.f.restart();
  assert.deepEqual(await h.f.sessions.pendingResults("root"), [], "not redelivered after restart");
});

test("shutdown during the hold window: no send after dispose", timeout, async (t) => {
  const h = await harness(t);
  await h.spawn("alpha");
  await until(() => h.f.scripts.size === 1);
  h.gate.resolve();
  await until(async () => (await h.f.sessions.pendingResults("root")).length === 1);
  await h.emit("session_shutdown", { type: "session_shutdown" });
  await sleep(NOTIFICATION_HOLD_MS * 2);
  assert.equal(h.sent.length, 0);
});

test("(d) slow agent_settled handler while a nudge is queued: results delivered once", timeout, async (t) => {
  const h = await harness(t);
  await h.spawn("alpha");
  await until(() => h.f.scripts.size === 1);
  h.state.idle = false; // a run is active
  h.gate.resolve();
  await until(async () => (await h.f.sessions.pendingResults("root")).length === 1);
  // Pi marks the run inactive before awaiting agent_settled handlers: a nudge is sent meanwhile.
  h.state.idle = true;
  await until(() => h.sent.length === 1);
  const settled = h.settle();
  await sleep(NOTIFICATION_HOLD_MS * 3);
  await settled;
  await h.start("custom"); // the queued nudge runs
  await until(async () => (await h.f.sessions.pendingResults("root")).length === 0);
  await h.settle();
  await sleep(NOTIFICATION_HOLD_MS * 3);
  assert.equal(h.sent.length, 1, "one nudge");
  assert.equal(resultCards(h).length, 1, "exactly one result card");
});

test("busy without a run boundary (manual compaction): delivery resumes once idle", timeout, async (t) => {
  const h = await harness(t);
  h.state.idle = false; // compaction in progress: no turn_end / agent_settled
  await h.spawn("alpha");
  await until(() => h.f.scripts.size === 1);
  h.gate.resolve();
  await until(async () => (await h.f.sessions.pendingResults("root")).length === 1);
  await sleep(NOTIFICATION_HOLD_MS * 3);
  assert.equal(h.sent.length, 0);
  h.state.idle = true;
  await h.emit("session_compact", { type: "session_compact" });
  await until(() => h.sent.length === 1);
  await sleep(NOTIFICATION_HOLD_MS * 2);
  assert.equal(h.sent.length, 1); assert.equal(h.sent[0]!.triggerTurn, true);
});

test("session replaced during the hold: no send to the wrong session; stays pending", timeout, async (t) => {
  const h = await harness(t);
  await h.spawn("alpha");
  await until(() => h.f.scripts.size === 1);
  h.state.session = "other-session";
  h.gate.resolve();
  await until(async () => (await h.f.sessions.pendingResults("root")).length === 1);
  await sleep(NOTIFICATION_HOLD_MS * 3);
  assert.equal(h.sent.length, 0);
  assert.equal((await h.f.sessions.pendingResults("root")).length, 1);
  h.state.session = h.root.session.id;
  await h.emit("agent_settled", { type: "agent_settled", aborted: false });
  await until(() => h.sent.length === 1);
});

test("ledger: consuming one run mid-flush excludes it; the others still deliver", async () => {
  const mk = (n: number): PendingResult => ({ deliveryId: `result:run-${n}`, parentId: "root", outcome: { runId: `run-${n}`, agentId: `agent-${n}`, status: "completed", summary: `s${n}` } } as PendingResult);
  const pending = [mk(1), mk(2), mk(3)];
  const ledger = new ResultDeliveryLedger({ pendingResults: async () => pending, acknowledgeDelivery: async () => {} });
  const sent: string[] = [];
  let reads = 0;
  await ledger.flush("root", {
    entries: async () => { if (++reads === 1) assert.equal(ledger.consume("root", "run-2").fresh, true); return []; },
    send: (r) => { sent.push(r.outcome.runId); },
  }, { send: true });
  assert.deepEqual(sent, ["run-1", "run-3"]);
});

async function readFails(h: Awaited<ReturnType<typeof harness>>, params: object, signal?: AbortSignal): Promise<boolean> {
  try { return (await h.call("get_subagent_result", params, signal)).isError === true; } catch { return true; }
}

test("cancel-on-read: a failed durable write fails the read; the notification is still delivered later", timeout, async (t) => {
  const h = await harness(t);
  h.state.idle = false;
  await h.spawn("alpha");
  await until(() => h.f.scripts.size === 1);
  h.gate.resolve();
  await until(async () => (await h.f.sessions.pendingResults("root")).length === 1);
  const original = h.runtime.sessions.consumeResult!;
  h.runtime.sessions.consumeResult = async () => { throw new Error("injected write failure"); };
  t.after(() => { h.runtime.sessions.consumeResult = original; });
  assert.equal(await readFails(h, { agent: "alpha", wait: true }), true, "no result without a durable cancel");
  h.runtime.sessions.consumeResult = original;
  assert.equal((await h.f.sessions.pendingResults("root")).length, 1);
  h.state.idle = true;
  await h.emit("agent_settled", { type: "agent_settled", aborted: false });
  await until(() => h.sent.length === 1);
  assert.equal(h.sent[0]!.triggerTurn, true);
  assert.match((await h.start("custom"))!.content, /alpha/);
});

test("cancel-on-read rollback re-arms delivery: idle parent is woken without agent_settled", timeout, async (t) => {
  const h = await harness(t);
  h.state.idle = false;
  await h.spawn("alpha");
  await until(() => h.f.scripts.size === 1);
  h.gate.resolve();
  await until(async () => (await h.f.sessions.pendingResults("root")).length === 1);
  const original = h.runtime.sessions.consumeResult!;
  h.runtime.sessions.consumeResult = async () => { throw new Error("injected write failure"); };
  t.after(() => { h.runtime.sessions.consumeResult = original; });
  assert.equal(await readFails(h, { agent: "alpha", wait: true }), true);
  h.runtime.sessions.consumeResult = original;
  h.state.idle = true; // no agent_settled or other event: the rollback's re-armed scheduler wakes it
  await until(() => h.sent.length === 1);
  assert.equal(h.sent[0]!.triggerTurn, true);
});

for (const mode of ["revoked", "aborted"] as const) {
  test(`cancel-on-read: ${mode} during the durable write -> error, rolled back, delivered later`, timeout, async (t) => {
    const h = await harness(t);
    h.state.idle = false;
    await h.spawn("alpha");
    await until(() => h.f.scripts.size === 1);
    h.gate.resolve();
    await until(async () => (await h.f.sessions.pendingResults("root")).length === 1);
    const original = h.runtime.sessions.consumeResult!;
    const effective = h.runtime.policy.effective;
    const controller = new AbortController();
    t.after(() => { h.runtime.sessions.consumeResult = original; h.runtime.policy.effective = effective; });
    h.runtime.sessions.consumeResult = async (...args) => {
      const receipt = await original.apply(h.runtime.sessions, args);
      if (mode === "aborted") controller.abort(new Error("user abort"));
      else h.runtime.policy.effective = async (id) => { const p = await effective.call(h.runtime.policy, id); return { ...p, toolIds: p.toolIds.filter((tool) => tool !== "subagents") }; };
      return receipt;
    };
    assert.equal(await readFails(h, { agent: "alpha", wait: true }, controller.signal), true, "no result returned");
    h.runtime.policy.effective = effective;
    assert.equal((await h.f.sessions.pendingResults("root")).length, 1, "durably pending again");
    h.state.idle = true;
    await until(() => h.sent.length === 1);
    await sleep(NOTIFICATION_HOLD_MS * 2);
    assert.equal(h.sent.length, 1);
    assert.match((await h.start("custom"))!.content, /alpha/);
  });
}

for (const first of ["aborts", "commits"] as const) {
  test(`cancel-on-read: overlapping reads of one run — first ${first}, second returns, never redelivered`, timeout, async (t) => {
    const h = await harness(t);
    h.state.idle = false;
    await h.spawn("alpha");
    await until(() => h.f.scripts.size === 1);
    h.gate.resolve();
    await until(async () => (await h.f.sessions.pendingResults("root")).length === 1);
    const original = h.runtime.sessions.consumeResult!;
    const write = deferred(); const entered = deferred(); let calls = 0;
    t.after(() => { write.resolve(); h.runtime.sessions.consumeResult = original; });
    h.runtime.sessions.consumeResult = async (...args) => {
      const receipt = await original.apply(h.runtime.sessions, args);
      if (++calls === 1) { entered.resolve(); await write.promise; }
      return receipt;
    };
    const controller = new AbortController();
    const a = readFails(h, { agent: "alpha", wait: true }, controller.signal);
    await entered.promise; // A holds the mark, its durable write in flight
    const b = h.call("get_subagent_result", { agent: "alpha", wait: true }).then((r) => r.isError === false, () => false);
    await sleep(20);
    if (first === "aborts") controller.abort(new Error("user abort"));
    write.resolve();
    assert.equal(await a, first === "aborts", "A outcome");
    assert.equal(await b, true, "B returns the result");
    assert.equal((await h.f.sessions.pendingResults("root")).length, 0, "stays consumed");
    h.state.idle = true;
    await h.emit("agent_settled", { type: "agent_settled" });
    await sleep(NOTIFICATION_HOLD_MS * 3);
    assert.equal(h.sent.length, 0, "never redelivered");
  });
}

for (const when of ["before", "after"] as const) {
  test(`(c) nudge dropped ${when} before_agent_start (no agent_settled): delivered once on the next run, never lost`, timeout, async (t) => {
    const h = await harness(t);
    await h.spawn("alpha");
    await until(() => h.f.scripts.size === 1);
    h.gate.resolve();
    await until(() => h.sent.length === 1);
    // Pi drops the nudge: before its handlers (preflight) or after them (preparation fails).
    if (when === "after") assert.match((await h.start("custom", true))!.content, /alpha/, "handed off, never appended");
    else h.state.idle = true;
    await sleep(NOTIFICATION_HOLD_MS * 3);
    assert.equal(h.sent.length, 1, "no timer-inferred resend");
    assert.equal((await h.f.sessions.pendingResults("root")).length, 1, "still pending");
    const message = await h.start("user");
    assert.match(message!.content, /alpha/);
    await until(async () => (await h.f.sessions.pendingResults("root")).length === 0);
    await h.settle();
    await sleep(NOTIFICATION_HOLD_MS * 3);
    assert.equal(h.sent.length, 1); assert.equal(resultCards(h).length, 1, "exactly one result card");
  });
}

for (const prompts of [1, 2]) {
  test(`(b) ${prompts} user prompt(s) queued ahead of the nudge: results once in the first user run; nudge run gets none`, timeout, async (t) => {
    const h = await harness(t);
    await h.spawn("alpha"); await h.spawn("beta");
    await until(() => h.f.scripts.size === 2);
    h.gate.resolve();
    await until(async () => (await h.f.sessions.pendingResults("root")).length === 2);
    await until(() => h.sent.length === 1);
    for (let i = 0; i < prompts; i++) {
      const message = await h.start("user");
      if (i === 0) assert.equal(resultDeliveryIds([message]).size, 2, "first user run receives both");
      else assert.equal(message, undefined, "later user run receives nothing");
      assert.equal(await h.emit("turn_end", { type: "turn_end", outcome: "completed", entries: [], context: { pendingMessages: [] } }), undefined);
      assert.equal(await h.emit("agent_before_settle", { type: "agent_before_settle", outcome: "completed", entries: [], context: { pendingMessages: [] } }), undefined);
      await h.settle();
    }
    await until(async () => (await h.f.sessions.pendingResults("root")).length === 0);
    assert.equal(await h.start("custom"), undefined, "the nudge run finds nothing pending");
    await h.settle();
    await sleep(NOTIFICATION_HOLD_MS * 3);
    assert.equal(h.sent.length, 1, "one nudge");
    assert.equal(resultCards(h).length, 1, "one card carrying both results");
  });
}

for (const mode of ["revoked", "aborted"] as const) {
  test(`cancel-on-read: a ${mode} repeat read never undoes an earlier successful read`, timeout, async (t) => {
    const h = await harness(t);
    h.state.idle = false;
    await h.spawn("alpha");
    await until(() => h.f.scripts.size === 1);
    h.gate.resolve();
    await until(async () => (await h.f.sessions.pendingResults("root")).length === 1);
    assert.equal((await h.call("get_subagent_result", { agent: "alpha", wait: true })).isError, false);
    assert.equal((await h.f.sessions.pendingResults("root")).length, 0);
    const original = h.runtime.sessions.consumeResult!;
    const effective = h.runtime.policy.effective;
    const controller = new AbortController();
    t.after(() => { h.runtime.sessions.consumeResult = original; h.runtime.policy.effective = effective; });
    h.runtime.sessions.consumeResult = async (...args) => {
      const receipt = await original.apply(h.runtime.sessions, args);
      assert.equal(receipt.token, undefined, "a repeat attempt owns no consumption");
      if (mode === "aborted") controller.abort(new Error("user abort"));
      else h.runtime.policy.effective = async (id) => { const p = await effective.call(h.runtime.policy, id); return { ...p, toolIds: p.toolIds.filter((tool) => tool !== "subagents") }; };
      return receipt;
    };
    assert.equal(await readFails(h, { agent: "alpha", wait: true }, controller.signal), true);
    h.runtime.policy.effective = effective;
    assert.equal((await h.f.sessions.pendingResults("root")).length, 0, "still durably consumed");
    h.state.idle = true;
    await h.emit("agent_settled", { type: "agent_settled", aborted: false });
    await sleep(NOTIFICATION_HOLD_MS * 3);
    assert.equal(h.sent.length, 0, "never redelivered");
  });
}

test("cancel-on-read: a boundary flush during the delayed durable write skips the run", timeout, async (t) => {
  const h = await harness(t);
  h.state.idle = false;
  await h.spawn("alpha");
  await until(() => h.f.scripts.size === 1);
  h.gate.resolve();
  await until(async () => (await h.f.sessions.pendingResults("root")).length === 1);
  const original = h.runtime.sessions.consumeResult!;
  const write = deferred(); const entered = deferred(); t.after(() => write.resolve());
  h.runtime.sessions.consumeResult = async (...args) => { entered.resolve(); await write.promise; return original.apply(h.runtime.sessions, args); };
  t.after(() => { h.runtime.sessions.consumeResult = original; });
  const read = h.call("get_subagent_result", { agent: "alpha", wait: true });
  await entered.promise;
  const steer = await h.emit("turn_end", { type: "turn_end", outcome: "completed", entries: [], context: { pendingMessages: [] } });
  assert.equal(steer, undefined, "no boundary draft for the run being read");
  write.resolve();
  assert.equal((await read).isError, false);
  assert.deepEqual(await h.f.sessions.pendingResults("root"), []);
  assert.equal(h.sent.length, 0);
});

test("scheduled wake: parent busy between the timer's idle check and the flush stays draft-only (no passive send)", timeout, async (t) => {
  const h = await harness(t);
  let checks = 0;
  h.state.isIdle = () => ++checks === 1; // idle at the timer, busy at the hand-off
  await h.spawn("alpha");
  await until(() => h.f.scripts.size === 1);
  h.gate.resolve();
  await until(() => checks >= 2);
  await sleep(NOTIFICATION_HOLD_MS * 2);
  assert.equal(h.sent.length, 0, "never a passive send from a wake flush");
  assert.equal((await h.f.sessions.pendingResults("root")).length, 1);
  delete h.state.isIdle; h.state.idle = true;
  await until(() => h.sent.length === 1);
  assert.equal(h.sent[0]!.triggerTurn, true);
});

test("redaction: all known internal ids are hidden in content and card; model text bounded", () => {
  const result = { deliveryId: "result:run-xyz1", parentId: "root-parent-1", outcome: { runId: "run-xyz1", agentId: "agent-aaaa", status: "completed", summary: `see agent-bbbb run-zzzz sess-1234 /tmp/s.jsonl root-parent-1 ${"x".repeat(9000)}` } } as PendingResult;
  const m = resultMessage(result, "alpha", {}, ["agent-bbbb", "run-zzzz", "sess-1234", "/tmp/s.jsonl"]);
  for (const id of ["agent-bbbb", "run-zzzz", "sess-1234", "/tmp/s.jsonl", "root-parent-1", "agent-aaaa", "run-xyz1"]) {
    assert.ok(!m.content.includes(id), id); assert.ok(!(m.details.resultPreview ?? "").includes(id), id);
  }
  assert.ok(m.content.length < 4_400); assert.match(m.content, /get_subagent_result/);
});
