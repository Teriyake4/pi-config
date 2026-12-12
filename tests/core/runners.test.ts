import assert from "node:assert/strict";
import test from "node:test";
import type { AgentSessionEvent, PromptOptions } from "@earendil-works/pi-coding-agent";
import { createNativeRunner, createRpcClient } from "../../core/pi/runners.ts";
import type { JsonlTransport, NativeSession } from "../../core/pi/runners.ts";
import { currentManagedInput, withManagedInput } from "../../core/pi/input-context.ts";

function scripted() {
  const listeners = new Set<(event: AgentSessionEvent) => void>();
  const steering: string[] = [], followUp: string[] = [];
  let busy = false;
  let aborted = false;
  const emit = (event: AgentSessionEvent): void => { for (const listener of listeners) listener(event); };
  const queues = (): void => emit({ type: "queue_update", steering: [...steering], followUp: [...followUp] });
  const user = (text: string): void => emit({ type: "message_start", message: { role: "user", content: text, timestamp: Date.now() } });
  const session: NativeSession = {
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async prompt(text: string, options?: PromptOptions) {
      if (text === "/handled") { options?.preflightResult?.("handled"); return; }
      if (text === "reject") throw new Error("scripted rejection");
      if (busy) {
        (options?.streamingBehavior === "followUp" ? followUp : steering).push(text === "transform" ? "expanded attachment body" : text);
        queues(); options?.preflightResult?.("queued");
      } else { busy = true; options?.preflightResult?.("started"); user(text); }
    },
    clearQueue() { const result = { steering: steering.splice(0), followUp: followUp.splice(0) }; queues(); return result; },
    async abort() { aborted = true; busy = false; emit({ type: "agent_settled", aborted: true }); },
    getSteeringMessages: () => [...steering], getFollowUpMessages: () => [...followUp],
    setActiveToolsByName() {},
  };
  return {
    session, emit,
    deliver(intent: "steer" | "followUp") { const text = (intent === "steer" ? steering : followUp).shift()!; queues(); user(text); },
    settled() { busy = false; emit({ type: "agent_settled", aborted: false }); },
    get aborted() { return aborted; },
  };
}
const run = { id: "run", agentId: "root", startedAt: new Date().toISOString() };
function fixture() {
  const script = scripted();
  const runner = createNativeRunner({ agentId: "root", kind: "interactive", session: script.session, async cancelFor() {}, async validateTools() {} });
  return { ...script, runner };
}

test("runner: handled input returns immediately; only agent_settled completes an actual run", async () => {
  const { runner, emit, settled } = fixture();
  assert.equal((await runner.promptUntilSettled(run, { id: "command", text: "/handled", intent: "steer" })).status, "completed");
  const completion = runner.promptUntilSettled(run, { id: "prompt", text: "hello", intent: "steer" });
  await new Promise((resolve) => setImmediate(resolve));
  let finished = false; void completion.then(() => { finished = true; });
  emit({ type: "agent_end", messages: [], willRetry: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(finished, false);
  settled();
  assert.equal((await completion).status, "completed");
  await runner.close();
});

test("runner: repeated queue text retains FIFO IDs, transformed text and cancellation restore original inputs", async () => {
  const { runner, deliver } = fixture();
  const changes: string[] = [];
  runner.events.subscribe("input", (event) => { changes.push(`${event.inputId}:${event.state}`); });
  await runner.submit({ id: "start", text: "hello", intent: "steer" });
  for (const id of ["first", "second"]) assert.equal((await runner.submit({ id, text: "same", intent: "steer" })).disposition, "queued");
  await runner.submit({ id: "transformed", text: "transform", intent: "followUp" });
  deliver("steer");
  assert.ok(changes.includes("first:delivered"));
  assert.ok(!changes.includes("second:delivered"));
  const unsent = await runner.clearQueuedInput();
  assert.deepEqual(unsent.map((input) => [input.id, input.text]), [["second", "same"], ["transformed", "transform"]]);
  assert.ok(changes.includes("second:cancelled"));
  await runner.close();
});

test("runner: root and child submissions disable native slash expansion before input preflight", async () => {
  for (const kind of ["interactive", "rpc"] as const) {
    const script = scripted(); const seen: PromptOptions[] = [];
    const runner = createNativeRunner({ agentId: "root", kind,
      session: { ...script.session, async prompt(text, options) {
        assert.equal(text, "/steer literal runner text");
        assert.ok(options); seen.push(options); options.preflightResult?.("handled");
      } },
      async cancelFor() {}, async validateTools() {},
    });
    try {
      assert.equal((await runner.submit({ id: "literal", text: "/steer literal runner text", intent: "followUp" })).disposition, "handled");
      assert.equal(seen.length, 1);
      assert.equal(seen[0]!.expandPromptTemplates, false);
      assert.equal(seen[0]!.source, kind === "rpc" ? "rpc" : "interactive");
      assert.equal(seen[0]!.streamingBehavior, "followUp");
    } finally { await runner.close(); }
  }
});

test("runner: rejected preflight, duplicate IDs, targeted abort cancellation and tool validation", async () => {
  const script = scripted(); const order: string[] = [];
  const runner = createNativeRunner({ agentId: "root", kind: "interactive", session: script.session, async cancelFor() { order.push("cancel"); }, async validateTools(ids) { if (ids.includes("native")) throw new Error("forbidden"); } });
  await assert.rejects(runner.submit({ id: "bad", text: "reject", intent: "steer" }), /rejection/);
  await runner.submit({ id: "unique", text: "hello", intent: "steer" });
  await assert.rejects(runner.submit({ id: "unique", text: "hello", intent: "steer" }), /already/);
  await assert.rejects(runner.setVisibleTools(["native"]), /forbidden/);
  await runner.abortAndWait();
  assert.deepEqual(order, ["cancel"]); assert.equal(script.aborted, true);
  await runner.close();
});

test("runner input context: root/RPC preflight keeps exact repeated-text IDs across async hooks and never leaks into the caller", async () => {
  assert.equal(currentManagedInput(), undefined);
  const outer = { id: "outer", agentId: "actor" };
  await withManagedInput(outer, async () => {
    assert.deepEqual(currentManagedInput(), outer);
    await Promise.all((["interactive", "rpc"] as const).map(async (kind) => {
      const script = scripted(); const observed: { id: string; agentId: string }[] = [];
      const runner = createNativeRunner({ agentId: kind, kind,
        session: { ...script.session, async prompt(text, options) {
          assert.equal(text, "identical prompt"); await new Promise((resolve) => setImmediate(resolve));
          observed.push(currentManagedInput()!); options?.preflightResult?.("handled");
          await Promise.resolve(); assert.equal(currentManagedInput()!.agentId, kind);
        } }, async cancelFor() {}, async validateTools() {},
      });
      try {
        await Promise.all(["first", "second"].map((id) => runner.submit({ id, text: "identical prompt", intent: "followUp" })));
        assert.deepEqual(observed, [{ id: "first", agentId: kind }, { id: "second", agentId: kind }]);
        assert.deepEqual(currentManagedInput(), outer);
      } finally { await runner.close(); }
    }));
    assert.deepEqual(currentManagedInput(), outer);
  });
  assert.equal(currentManagedInput(), undefined);
  assert.throws(() => withManagedInput({ id: "", agentId: "actor" }, () => {}), /exact input/);
});

test("runner RPC: concurrent correlations, unsolicited approvals, sanitized errors and exit rejection", async () => {
  const sent: Record<string, unknown>[] = [];
  let receive!: (record: unknown) => void; let exit!: () => void;
  const transport: JsonlTransport = {
    send(record) { sent.push(record as Record<string, unknown>); },
    subscribe(listener) { receive = listener; return () => {}; },
    onExit(listener) { exit = listener; return () => {}; }, async close() {},
  };
  const client = createRpcClient(transport, 500);
  const first = client.request("prompt_run", {}); const second = client.request("abort", {});
  let approval = false; client.subscribe((event) => { approval = event.type === "approval"; });
  receive({ type: "approval", data: { id: "approval" } }); assert.equal(approval, true);
  receive({ type: "response", id: sent[1]!.id, success: true, data: "stopped" });
  assert.equal(await second, "stopped");
  receive({ type: "response", id: sent[0]!.id, success: true, data: "settled" });
  assert.equal(await first, "settled");
  const failing = client.request("bad", {});
  receive({ type: "response", id: sent[2]!.id, success: false, error: "api_key_secret" });
  await assert.rejects(failing, (error: Error) => !error.message.includes("secret"));
  const exiting = client.request("prompt_run", {}); exit();
  await assert.rejects(exiting, /exited/); await client.close();
});
