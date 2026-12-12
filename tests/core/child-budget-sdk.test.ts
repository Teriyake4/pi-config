import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionFactory, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createChildBudget } from "../../core/pi/child-budget.ts";
import type { ChildBudgetLimits } from "../../core/pi/child-budget.ts";
import { createNativeRunner } from "../../core/pi/runners.ts";
import { bindControlledStart, controlledQueue, createControlledLoader, createControlledSession, sdkDirectory } from "../../core/pi/sdk.ts";
import { createSessionFile } from "../../core/pi/private.ts";
import type { AgentRun, QueuedInput } from "../../core/sessions/index.ts";
import { gate, offlineModels, until } from "./runner-fixtures.ts";

const project = fileURLToPath(new URL("../../", import.meta.url));
type Reply = "tool" | "text" | "error" | "throw";

/** Real Pi 1.6 AgentSession + agent-core loop; only the provider stream is scripted.
 * `tracked`: caller-reserved runner path (controlled queue + retainUnsent);
 * otherwise the host-owned idle/worker `submit` path with only `retainBudgetUnsent`. */
async function harness(t: { after(fn: () => Promise<void>): void }, options: { tracked: boolean; reply?: (index: number) => Reply; extension?: ExtensionFactory; sink?: (inputs: readonly QueuedInput[]) => Promise<void> }) {
  const parent = join(project, ".test-tmp"); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "child-budget-sdk-"));
  const store = join(directory, ".harness"); const file = join(store, "pi", "session.jsonl");
  const offline = await offlineModels();
  const require = createRequire(pathToFileURL(join(sdkDirectory, "dist/index.js")));
  const aiPath = require.resolve.paths("@earendil-works/pi-ai")!.map((dir) => join(dir, "@earendil-works/pi-ai/dist/index.js")).find(existsSync)!;
  const ai = await import(pathToFileURL(aiPath).href) as { createAssistantMessageEventStream(): ReturnType<ModelRuntime["streamSimple"]> };
  const state = { call: 0, holdCall: 0, held: gate(), requests: [] as string[] };
  offline.models.streamSimple = (model, context, requestOptions) => {
    const index = ++state.call; state.requests.push(JSON.stringify(context.messages));
    const requested = options.reply?.(index) ?? "tool";
    if (requested === "throw") throw new Error("provider transport crashed");
    const stream = ai.createAssistantMessageEventStream();
    const finish = () => {
      // Like real providers, honor cancellation: an aborted request ends as "aborted".
      const kind: Reply | "aborted" = requestOptions?.signal?.aborted ? "aborted" : requested;
      const message = { role: "assistant" as const, api: model.api, provider: model.provider, model: model.id,
        content: kind === "tool" ? [{ type: "text" as const, text: `step ${index}` }, { type: "toolCall" as const, id: `c${index}`, name: "noop", arguments: {} }] : [{ type: "text" as const, text: `step ${index}` }],
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: kind === "tool" ? "toolUse" as const : kind === "error" ? "error" as const : kind === "aborted" ? "aborted" as const : "stop" as const,
        ...(kind === "error" ? { errorMessage: "provider exploded (400 bad request)" } : {}), timestamp: Date.now() };
      stream.push({ type: "start", partial: message });
      if (kind === "error" || kind === "aborted") stream.push({ type: "error", reason: kind, error: message });
      else stream.push({ type: "done", reason: kind === "tool" ? "toolUse" : "stop", message });
      stream.end(message);
    };
    if (index === state.holdCall) void state.held.promise.then(finish); else finish();
    return stream;
  };
  const budget = createChildBudget();
  let limits: ChildBudgetLimits | undefined;
  // Mirrors host.ts: reset on every accepted run start.
  const reset: ExtensionFactory = (pi) => { pi.on("before_agent_start", () => { budget.reset(limits); }); };
  const loader = await createControlledLoader(directory, [{ name: "reset", factory: reset }, ...(options.extension ? [{ name: "ext", factory: options.extension }] : [])]);
  await createSessionFile(store, file, randomUUID(), directory);
  const manager = SessionManager.open(file);
  const model = offline.models.getModels("anthropic")[0]!;
  const budgetWithhold: { current?: () => Promise<void>; failure?: unknown } = {};
  const session = await createControlledSession({ cwd: directory, loader, manager, models: offline.models, budget, budgetWithhold,
    settings: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" }), provider: model.provider, modelId: model.id });
  const drafts: QueuedInput[] = [];
  const sink = async (inputs: readonly QueuedInput[]) => { if (options.sink) await options.sink(inputs); drafts.push(...inputs); };
  const runner = createNativeRunner({ agentId: "child", kind: "rpc", session, budgetStop: () => budget.outcome(), budgetWithhold,
    retainBudgetUnsent: sink,
    ...(options.tracked ? { controlledQueue: controlledQueue(session), bindStart: bindControlledStart(session), async validateQueuedRun() {}, retainUnsent: sink } : {}),
    async cancelFor() {}, async validateTools() {} });
  const settled: boolean[] = [];
  session.subscribe((event) => { if (event.type === "agent_settled") settled.push(event.aborted); });
  await session.bindExtensions({ mode: "rpc" });
  t.after(async () => { state.held.open(); await runner.close(); session.dispose(); await rm(directory, { recursive: true, force: true }); });
  const persisted = () => JSON.stringify(SessionManager.open(file).getEntries());
  return { state, budget, session, runner, drafts, settled, persisted, budgetWithhold, setLimits(value: ChildBudgetLimits | undefined) { limits = value; } };
}
const run = (id: string) => ({ id, agentId: "child" }) as AgentRun;

test("sdk child budget (tracked run): queued input at the bound is moved to drafts unsent, never re-queued or resent, no artificial turn persisted; next run resets", { timeout: 20000 }, async (t) => {
  const h = await harness(t, { tracked: true });
  h.setLimits({ maxTurns: 2 }); h.state.holdCall = 2;
  const settling = h.runner.promptUntilSettled(run("run-1"), { id: "start", text: "go", intent: "followUp" });
  await until(() => h.state.call === 2);
  assert.equal((await h.runner.queueForRun!("run-1", { id: "late", text: "late follow-up", intent: "followUp" })).disposition, "queued");
  h.state.held.open();
  const outcome = await settling;
  assert.equal(h.state.call, 2, "no provider request beyond maxTurns");
  assert.equal(outcome.status, "interrupted"); assert.match(outcome.error ?? "", /turn limit \(2 model turns\)/); assert.equal(outcome.summary, "step 2");
  assert.deepEqual(h.drafts.map((input) => [input.id, input.text]), [["late", "late follow-up"]], "exact original, once");
  assert.equal(h.session.agent.hasQueuedMessages(), false); assert.equal(h.session.getFollowUpMessages().length, 0);
  assert.match(h.state.requests[1]!, /final model turn \(2 of 2\)/); assert.doesNotMatch(h.state.requests[0]!, /Harness budget notice/);
  assert.doesNotMatch(h.persisted(), /Harness budget notice|late follow-up/);

  h.setLimits({ maxTurns: 1 }); h.state.call = 0;
  const second = await h.runner.promptUntilSettled(run("run-2"), { id: "again", text: "again", intent: "followUp" });
  assert.equal(h.state.call, 1, "fresh budget, and the withheld follow-up was not auto-resent"); assert.equal(second.status, "interrupted");
  assert.doesNotMatch(h.state.requests.at(-1)!, /late follow-up/);
  assert.equal(h.drafts.length, 1, "no duplication");
});

test("sdk child budget (idle/worker submit path): Pi-native queued input is drafted unsent, not left to auto-resend on the next run", { timeout: 20000 }, async (t) => {
  const h = await harness(t, { tracked: false });
  h.setLimits({ maxTurns: 2 }); h.state.holdCall = 2;
  assert.equal((await h.runner.submit({ id: "start", text: "go", intent: "followUp" })).disposition, "started");
  await until(() => h.state.call === 2);
  assert.equal((await h.runner.submit({ id: "late", text: "late steer", intent: "steer" })).disposition, "queued");
  h.state.held.open();
  await until(() => h.settled.length === 1 && h.drafts.length === 1);
  assert.equal(h.state.call, 2);
  assert.deepEqual(h.drafts.map((input) => [input.id, input.text, input.intent]), [["late", "late steer", "steer"]]);
  assert.equal(h.session.getSteeringMessages().length, 0); assert.equal(h.session.agent.hasQueuedMessages(), false);
  h.setLimits({ maxTurns: 1 }); h.state.call = 0;
  await h.runner.submit({ id: "next", text: "next", intent: "followUp" });
  await until(() => h.settled.length === 2);
  assert.equal(h.state.call, 1); assert.doesNotMatch(h.state.requests.at(-1)!, /late steer/);
  assert.doesNotMatch(h.persisted(), /late steer/);
});

test("sdk child budget: agent_before_settle continuation after the bound starts no extra turn; normal runs keep their continuation", { timeout: 20000 }, async (t) => {
  let continues = 0, beforeSettle = 0;
  const h = await harness(t, { tracked: true, reply: () => "text", extension: (pi) => {
    pi.on("agent_before_settle", () => { beforeSettle++; if (continues-- > 0) return { continue: true, entries: [{ type: "custom_message", customType: "nudge", content: "keep going", display: false }] }; return undefined; });
  } });
  // Unbudgeted-equivalent (high limit): the extension's continuation runs normally.
  h.setLimits({ maxTurns: 10 }); continues = 1;
  const normal = await h.runner.promptUntilSettled(run("n"), { id: "n", text: "normal", intent: "followUp" });
  assert.equal(normal.status, "completed"); assert.equal(h.state.call, 2, "continuation honored below the bound");
  // At the bound: the continuation is refused, no synthetic error turn, truthful stop.
  h.setLimits({ maxTurns: 1 }); continues = 5; h.state.call = 0; beforeSettle = 0;
  const capped = await h.runner.promptUntilSettled(run("c"), { id: "c", text: "capped", intent: "followUp" });
  assert.equal(h.state.call, 1); assert.equal(beforeSettle, 1, "before_settle ran once, no repeat loop");
  assert.equal(capped.status, "interrupted"); assert.match(capped.error ?? "", /turn limit/);
  assert.doesNotMatch(h.persisted(), /Managed child budget exhausted/, "no synthetic error turn was produced");
});

test("sdk child budget: a natural final answer completes; provider errors with queued input stay failed (input still drafted); user abort stays a user interruption", { timeout: 20000 }, async (t) => {
  let mode: Reply = "text";
  const h = await harness(t, { tracked: true, reply: () => mode });
  h.setLimits({ maxTurns: 1 });
  assert.equal((await h.runner.promptUntilSettled(run("a"), { id: "a", text: "answer", intent: "followUp" })).status, "completed");

  mode = "error"; h.state.holdCall = h.state.call + 1; h.state.held = gate();
  const failing = h.runner.promptUntilSettled(run("e"), { id: "e", text: "fail", intent: "followUp" });
  await until(() => h.state.call === h.state.holdCall);
  await h.runner.queueForRun!("e", { id: "queued-e", text: "queued during failure", intent: "followUp" });
  h.state.held.open();
  const failed = await failing;
  assert.equal(failed.status, "failed", "provider failure is not masked as a budget stop"); assert.equal(failed.error, undefined);
  assert.deepEqual(h.drafts.map((input) => input.id), ["queued-e"], "unsent input still recovered");

  mode = "tool"; h.setLimits({ maxTurns: 5 }); h.state.holdCall = h.state.call + 1; h.state.held = gate();
  const aborting = h.runner.promptUntilSettled(run("x"), { id: "x", text: "abort me", intent: "followUp" });
  await until(() => h.state.call === h.state.holdCall);
  const stop = h.runner.abortAndWait(); h.state.held.open(); await stop;
  const aborted = await aborting;
  assert.equal(aborted.status, "interrupted"); assert.equal(aborted.error, undefined, "user interruption, not a budget stop");
  assert.equal(h.budget.outcome(), undefined);
});

test("sdk child budget: context hard gate refuses before provider contact and reports a hard-gate stop", { timeout: 20000 }, async (t) => {
  const h = await harness(t, { tracked: true });
  h.setLimits({ maxContextTokens: 50 });
  const outcome = await h.runner.promptUntilSettled(run("big"), { id: "big", text: "x".repeat(2000), intent: "followUp" });
  assert.equal(h.state.call, 0, "no provider contact");
  assert.equal(outcome.status, "interrupted"); assert.match(outcome.error ?? "", /would exceed its context limit/);
  assert.equal(h.budget.outcome()?.stage, "hard-gate");
});

test("sdk child budget: a thrown provider error on the last admitted turn with queued input stays failed; no hard-gated continuation; input drafted", { timeout: 20000 }, async (t) => {
  const h = await harness(t, { tracked: true, reply: (index) => index === 2 ? "throw" : "tool" });
  h.setLimits({ maxTurns: 2 }); h.state.holdCall = 1;
  const settling = h.runner.promptUntilSettled(run("t"), { id: "t", text: "go", intent: "followUp" });
  await until(() => h.state.call === 1);
  await h.runner.queueForRun!("t", { id: "queued-t", text: "queued before crash", intent: "followUp" });
  h.state.held.open();
  const outcome = await settling;
  assert.equal(h.state.call, 2, "no request after the thrown failure");
  assert.equal(outcome.status, "failed", "provider failure is not masked by a budget hard gate");
  assert.equal(outcome.error, undefined); assert.equal(h.budget.outcome(), undefined);
  assert.deepEqual(h.drafts.map((input) => input.id), ["queued-t"]);
  assert.doesNotMatch(h.persisted(), /Managed child budget exhausted|queued before crash/);
});

test("sdk child budget: a rejecting draft sink keeps exact originals, fails visibly (tracked), blocks new input, and retries idempotently without resend", { timeout: 20000 }, async (t) => {
  let reject = true, attempts = 0;
  const h = await harness(t, { tracked: true, sink: async () => { attempts++; if (reject) throw new Error("store down"); } });
  h.setLimits({ maxTurns: 1 }); h.state.holdCall = 1;
  const settling = h.runner.promptUntilSettled(run("s"), { id: "s", text: "go", intent: "followUp" });
  await until(() => h.state.call === 1);
  await h.runner.queueForRun!("s", { id: "keep", text: "keep me", intent: "followUp" });
  h.state.held.open();
  await assert.rejects(settling, /store down/, "retention failure is visible to the tracked caller");
  assert.ok(attempts >= 1); assert.equal(h.drafts.length, 0);
  assert.equal(h.session.agent.hasQueuedMessages(), false, "not left runnable for automatic resend");
  assert.equal(h.state.call, 1);
  await assert.rejects(h.runner.submit({ id: "new", text: "new", intent: "followUp" }), "new input refused while held input is unsaved");
  assert.equal(h.state.call, 1);
  // Explicit recovery retries the exact original idempotently; it is drafted, never resent.
  reject = false;
  assert.deepEqual((await h.runner.clearQueuedInput()).map((input) => input.id), ["keep"]);
  assert.deepEqual(h.drafts.map((input) => [input.id, input.text]), [["keep", "keep me"]]);
  assert.equal(h.state.call, 1);
  // Recovery restores admission: a fresh prompt runs, and the held input is NOT resent.
  const fresh = await h.runner.promptUntilSettled(run("fresh"), { id: "fresh", text: "fresh prompt", intent: "followUp" });
  assert.equal(h.state.call, 2, "exactly one new provider request");
  assert.match(h.state.requests.at(-1)!, /fresh prompt/);
  assert.doesNotMatch(h.state.requests.at(-1)!, /keep me/, "held input not resent");
  assert.equal(fresh.status, "interrupted", "fresh budget, curtailed at its own limit");
  assert.doesNotMatch(h.persisted(), /keep me/);
  assert.deepEqual(h.drafts.map((input) => [input.id, input.text]), [["keep", "keep me"]], "exact input saved once");
});

test("sdk child budget (host-owned path): failed draft merge is recorded, Pi queue is not resent, and the retry saves the exact original once", { timeout: 20000 }, async (t) => {
  let reject = true;
  const h = await harness(t, { tracked: false, sink: async () => { if (reject) throw new Error("store down"); } });
  h.setLimits({ maxTurns: 1 }); h.state.holdCall = 1;
  await h.runner.submit({ id: "go", text: "go", intent: "followUp" });
  await until(() => h.state.call === 1);
  await h.runner.submit({ id: "late", text: "late input", intent: "followUp" });
  h.state.held.open();
  await until(() => h.settled.length === 1);
  assert.match(String(h.budgetWithhold.failure), /store down/, "failure is surfaced to the host, not swallowed");
  assert.equal(h.drafts.length, 0); assert.equal(h.session.getFollowUpMessages().length, 0); assert.equal(h.state.call, 1);
  reject = false; h.budgetWithhold.failure = undefined;
  await h.budgetWithhold.current!();
  await h.budgetWithhold.current!();
  assert.deepEqual(h.drafts.map((input) => [input.id, input.text]), [["late", "late input"]], "exact original, saved once");
  assert.equal(h.state.call, 1, "never resent");
});

test("sdk child budget: input whose preflight straddles the stop is rejected at Pi's queue commit; queued input is captured even when a write fails", { timeout: 20000 }, async (t) => {
  const sinkGate = gate(), preflightGate = gate(), preflightEntered = gate();
  let sinkCalls = 0;
  const h = await harness(t, { tracked: false,
    sink: async () => { if (++sinkCalls === 1) { await sinkGate.promise; throw new Error("store down"); } },
    extension: (pi) => { pi.on("input", async (event) => { if (event.text === "second") { preflightEntered.open(); await preflightGate.promise; } return { action: "continue" }; }); } });
  h.setLimits({ maxTurns: 1 }); h.state.holdCall = 1;
  await h.runner.submit({ id: "go", text: "go", intent: "followUp" });
  await until(() => h.state.call === 1);
  assert.equal((await h.runner.submit({ id: "late", text: "late", intent: "followUp" })).disposition, "queued");
  const second = h.runner.submit({ id: "second", text: "second", intent: "followUp" });
  await preflightEntered.promise;
  h.state.held.open();
  await until(() => sinkCalls === 1);
  preflightGate.open();
  await assert.rejects(second, /closed input admission/, "stale attempt rejected, not silently queued or dropped");
  sinkGate.open();
  await until(() => h.settled.length === 1);
  assert.equal(h.state.call, 1, "nothing resent");
  assert.match(String(h.budgetWithhold.failure), /store down/);
  assert.equal(h.drafts.length, 0, "not falsely reported as saved");
  // host.ts performs this retry at agent_settled; replicate it without a host.
  h.budgetWithhold.failure = undefined;
  await h.budgetWithhold.current!();
  assert.deepEqual(h.drafts.map((input) => input.id), ["late"], "queued input saved exactly once on retry");
  assert.equal(h.session.getFollowUpMessages().length, 0);
  assert.doesNotMatch(h.persisted(), /"second"|"late"/);
});

test("sdk child budget race (a): a preflight released after the final drain, while Pi is idle and the draft write is pending, never starts a run", { timeout: 20000 }, async (t) => {
  const sinkGate = gate(), preflightGate = gate(), preflightEntered = gate();
  let sinkCalls = 0;
  const h = await harness(t, { tracked: false,
    sink: async () => { if (++sinkCalls === 1) await sinkGate.promise; },
    extension: (pi) => { pi.on("input", async (event) => { if (event.text === "racer") { preflightEntered.open(); await preflightGate.promise; } return { action: "continue" }; }); } });
  h.setLimits({ maxTurns: 1 }); h.state.holdCall = 1;
  await h.runner.submit({ id: "go", text: "go", intent: "followUp" });
  await until(() => h.state.call === 1);
  await h.runner.submit({ id: "held", text: "held", intent: "followUp" });
  const racer = h.runner.submit({ id: "racer", text: "racer", intent: "followUp" });
  await preflightEntered.promise;
  h.state.held.open();
  await until(() => sinkCalls === 1);
  sinkGate.open();
  await until(() => h.settled.length === 1);
  assert.equal(h.session.isStreaming, false, "Pi is idle");
  preflightGate.open();                            // released after the final drain
  await assert.rejects(racer, /closed input admission/);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(h.state.call, 1, "the stale preflight never reached the provider");
  assert.deepEqual(h.drafts.map((input) => input.id), ["held"]);
  // Genuinely fresh input after settlement and durable recovery is admitted normally.
  const before = h.settled.length;
  assert.equal((await h.runner.submit({ id: "fresh", text: "fresh", intent: "followUp" })).disposition, "started");
  await until(() => h.settled.length === before + 1);
  assert.equal(h.state.call, 2); assert.doesNotMatch(h.state.requests.at(-1)!, /"held"|racer/);
});

test("sdk child budget race (b): a prompt submitted while Pi emits agent_settled is rejected, never deferred and executed later", { timeout: 20000 }, async (t) => {
  const settleGate = gate(), settling = gate();
  const h = await harness(t, { tracked: false,
    extension: (pi) => { pi.on("agent_settled", async () => { settling.open(); await settleGate.promise; }); } });
  h.setLimits({ maxTurns: 1 });
  await h.runner.submit({ id: "go", text: "go", intent: "followUp" });
  await settling.promise;                          // Pi is inside agent_settled emission
  const during = h.runner.submit({ id: "during", text: "during settle", intent: "followUp" });
  await assert.rejects(during, /closed input admission/);
  settleGate.open();
  await until(() => h.settled.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(h.state.call, 1, "no deferred prompt ran after settlement");
  assert.doesNotMatch(h.persisted(), /during settle/);
  // The same ID was never accepted, so a fresh retry is permitted and runs.
  const retry = await h.runner.submit({ id: "during-retry", text: "after settle", intent: "followUp" });
  assert.equal(retry.disposition, "started");
  await until(() => h.state.call === 2);
});

test("sdk child budget fence (1): a submit waiting on the serial gate across a stop rechecks failing draft recovery before preflight; fresh only after the exact save", { timeout: 20000 }, async (t) => {
  let reject = true, sinkCalls = 0;
  const preflightGate = gate(), preflightEntered = gate(), inputs: string[] = [];
  const h = await harness(t, { tracked: false,
    sink: async () => { sinkCalls++; if (reject) throw new Error("store down"); },
    extension: (pi) => { pi.on("input", async (event) => { inputs.push(event.text); if (event.text === "blocker") { preflightEntered.open(); await preflightGate.promise; } return { action: "continue" }; }); } });
  h.setLimits({ maxTurns: 1 }); h.state.holdCall = 1;
  await h.runner.submit({ id: "go", text: "go", intent: "followUp" });
  await until(() => h.state.call === 1);
  await h.runner.submit({ id: "late", text: "late input", intent: "followUp" });
  const blocker = h.runner.submit({ id: "blocker", text: "blocker", intent: "followUp" });
  await preflightEntered.promise;                  // blocker holds the serial gate
  const waiter = h.runner.submit({ id: "waiter", text: "waiter", intent: "followUp" });
  h.state.held.open();                             // budget stop; draft write fails
  await until(() => h.settled.length === 1);
  assert.match(String(h.budgetWithhold.failure), /store down/);
  preflightGate.open();                            // admission already reopened for fresh attempts
  await assert.rejects(blocker, /closed input admission/, "stale attempt rejected");
  await assert.rejects(waiter, /store down/, "gate waiter fenced by failing recovery");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(inputs.includes("waiter"), false, "waiter never reached preflight");
  assert.equal(h.state.call, 1, "no provider call"); assert.equal(h.drafts.length, 0);
  assert.equal(h.session.isStreaming, false);
  reject = false;
  const calls = sinkCalls;
  assert.equal((await h.runner.submit({ id: "fresh", text: "fresh", intent: "followUp" })).disposition, "started");
  assert.equal(sinkCalls, calls + 1, "durable save precedes the fresh start");
  await until(() => h.settled.length === 2);
  assert.deepEqual(h.drafts.map((input) => [input.id, input.text]), [["late", "late input"]], "exact original saved once");
  assert.equal(h.state.call, 2); assert.doesNotMatch(h.state.requests.at(-1)!, /late input|blocker|waiter/);
  assert.doesNotMatch(h.persisted(), /late input|"blocker"|"waiter"/);
});

test("sdk child budget fence (2): a submit entering after the stop but before the drain (paused agent_end) is rejected synchronously; no deferred dispatch after failed settlement", { timeout: 20000 }, async (t) => {
  let reject = true;
  const endGate = gate(), ending = gate(), inputs: string[] = [];
  const h = await harness(t, { tracked: false,
    sink: async () => { if (reject) throw new Error("store down"); },
    extension: (pi) => {
      pi.on("input", async (event) => { inputs.push(event.text); return { action: "continue" }; });
      pi.on("agent_end", async () => { ending.open(); await endGate.promise; });
    } });
  h.setLimits({ maxTurns: 1 }); h.state.holdCall = 1;
  await h.runner.submit({ id: "go", text: "go", intent: "followUp" });
  await until(() => h.state.call === 1);
  await h.runner.submit({ id: "late", text: "late input", intent: "followUp" });
  h.state.held.open();
  await ending.promise;                            // stopped, not yet drained
  assert.equal(h.budget.stopped, true); assert.equal(h.drafts.length, 0);
  const intruder = h.session.prompt("intruder", { streamingBehavior: "followUp" });
  await assert.rejects(intruder, /closed input admission/, "closed synchronously at the stop");
  await assert.rejects(h.runner.submit({ id: "intruder2", text: "intruder2", intent: "followUp" }), /closed input admission/);
  endGate.open();
  await until(() => h.settled.length === 1);
  assert.match(String(h.budgetWithhold.failure), /store down/, "settlement failed");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(h.state.call, 1, "no deferred dispatch");
  assert.equal(inputs.some((text) => text.startsWith("intruder")), false, "never reached preflight");
  assert.equal(h.session.getFollowUpMessages().length, 0);
  await assert.rejects(h.runner.submit({ id: "blocked", text: "blocked", intent: "followUp" }), /store down/, "still fenced while unsaved");
  assert.equal(h.state.call, 1);
  reject = false;
  assert.equal((await h.runner.submit({ id: "fresh", text: "fresh", intent: "followUp" })).disposition, "started");
  await until(() => h.settled.length === 2);
  assert.deepEqual(h.drafts.map((input) => [input.id, input.text]), [["late", "late input"]], "exact original saved once, before fresh");
  assert.equal(h.state.call, 2); assert.doesNotMatch(h.state.requests.at(-1)!, /late input|intruder|blocked/);
  assert.doesNotMatch(h.persisted(), /intruder|late input/);
});
