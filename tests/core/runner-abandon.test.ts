import assert from "node:assert/strict";
import test from "node:test";
import type { AgentSessionEvent, PromptOptions } from "@earendil-works/pi-coding-agent";
import { createNativeRunner } from "../../core/pi/runners.ts";
import type { NativeSession } from "../../core/pi/runners.ts";
import { currentManagedInput, registerManagedInputAbandon, withManagedInput } from "../../core/pi/input-context.ts";
import type { ManagedInputLifecycle } from "../../core/pi/input-context.ts";
import { gate, until } from "./runner-fixtures.ts";

function boundary(prompt: (text: string, options?: PromptOptions) => Promise<void>) {
  const listeners = new Set<(event: AgentSessionEvent) => void>();
  const session: NativeSession = {
    prompt, subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    clearQueue: () => ({ steering: [], followUp: [] }), async abort() {}, setActiveToolsByName() {}, getSteeringMessages: () => [], getFollowUpMessages: () => [],
  };
  return { session, emit(event: AgentSessionEvent) { for (const listener of listeners) listener(event); } };
}

for (const kind of ["interactive", "rpc"] as const) for (const synchronous of [false, true]) {
  test(`runner ${kind}: ${synchronous ? "synchronous" : "async"} preflight rejection awaits exact-attempt abandonment before immediate same-ID retry`, async () => {
    const cleaning = gate(), release = gate(); let attempts = 0; let cleaned = false;
    const input = { id: "same-id", text: "same prompt", intent: "followUp" as const };
    const script = boundary((_text, options) => {
      attempts++;
      if (attempts === 1) {
        registerManagedInputAbandon(async (reason) => {
          assert.equal(reason, "rejected");
          assert.deepEqual(currentManagedInput(), { id: input.id, agentId: kind });
          cleaning.open(); await release.promise; cleaned = true;
        });
        if (synchronous) throw new Error("native preflight rejected");
        return Promise.reject(new Error("native preflight rejected"));
      }
      assert.equal(cleaned, true); options?.preflightResult?.("handled"); return Promise.resolve();
    });
    const runner = createNativeRunner({ agentId: kind, kind, session: script.session, async cancelFor() {}, async validateTools() {} });
    const changes: string[] = [];
    runner.events.subscribe("input", (event) => changes.push(`${event.inputId}:${event.state}`));
    try {
      const retried = runner.submit(input).catch(async (error: unknown) => {
        assert.match((error as Error).message, /native preflight rejected/);
        assert.equal(cleaned, true, "submit rejection must not race async resource cleanup");
        return runner.submit(input);
      });
      await cleaning.promise;
      assert.deepEqual(changes, ["same-id:cancelled"]);
      await assert.rejects(runner.submit(input), /already submitted/);
      assert.equal(attempts, 1);
      release.open();
      assert.equal((await retried).disposition, "handled"); assert.equal(attempts, 2);
      assert.equal(currentManagedInput(), undefined);
    } finally { release.open(); await runner.close(); }
  });
}

test("runner: failed abandonment awaits every owner and fences both same-ID and new-ID submissions", async () => {
  let attempts = 0; const seen: string[] = [];
  const script = boundary(async () => {
    attempts++;
    registerManagedInputAbandon(async () => { await Promise.resolve(); seen.push("failed owner"); throw new Error("cleanup failed"); });
    registerManagedInputAbandon(async () => { await Promise.resolve(); seen.push("other owner"); });
    throw new Error("preflight failed");
  });
  const runner = createNativeRunner({ agentId: "root", kind: "interactive", session: script.session, async cancelFor() {}, async validateTools() {} });
  try {
    await assert.rejects(runner.submit({ id: "failed", text: "prompt", intent: "steer" }), /abandonment was not acknowledged/);
    assert.deepEqual(seen.sort(), ["failed owner", "other owner"]);
    for (const id of ["failed", "new-id"]) await assert.rejects(runner.submit({ id, text: "prompt", intent: "steer" }), /cleanup failed.*recovery/);
    assert.equal(attempts, 1);
  } finally { await runner.close(); }
});

test("runner: a later prompt rejection cannot abandon already delivered input", async () => {
  let abandoned = 0, failed = 0;
  const script = boundary(async (_text, options) => {
    registerManagedInputAbandon(() => { abandoned++; });
    options?.preflightResult?.("started");
    script.emit({ type: "message_start", message: { role: "user", content: "prompt", timestamp: 1 } });
    throw new Error("late prompt failure");
  });
  const changes: string[] = [];
  const runner = createNativeRunner({ agentId: "root", kind: "interactive", session: script.session, async cancelFor() {}, async validateTools() {}, onBackgroundError() { failed++; } });
  runner.events.subscribe("input", (event) => changes.push(event.state));
  const input = { id: "delivered", text: "prompt", intent: "steer" as const };
  try {
    assert.equal((await runner.submit(input)).disposition, "started");
    await until(() => failed === 1);
    assert.deepEqual(changes, ["delivered"]); assert.equal(abandoned, 0);
    await assert.rejects(runner.submit(input), /already submitted/);
  } finally { await runner.close(); }
});

test("runner: a native dequeue before rejected preflight remains ambiguous/in-flight, not abandoned or retryable", async () => {
  let abandoned = 0;
  const script = boundary(async () => {
    registerManagedInputAbandon(() => { abandoned++; });
    script.emit({ type: "queue_update", steering: ["prompt"], followUp: [] });
    script.emit({ type: "queue_update", steering: [], followUp: [] });
    throw new Error("failure after native dequeue");
  });
  const changes: string[] = [];
  const runner = createNativeRunner({ agentId: "root", kind: "interactive", session: script.session, async cancelFor() {}, async validateTools() {} });
  runner.events.subscribe("input", (event) => changes.push(event.state));
  const input = { id: "inflight", text: "prompt", intent: "steer" as const };
  try {
    await assert.rejects(runner.submit(input), /failure after native dequeue/);
    assert.equal(abandoned, 0); assert.deepEqual(changes, []);
    assert.deepEqual(await runner.clearQueuedInput(), []);
    await assert.rejects(runner.submit(input), /already submitted/);
  } finally { await runner.close(); }
});

test("input context: abandonment is attempt-local, awaited and idempotent even when the same InputId is later reused", async () => {
  assert.throws(() => registerManagedInputAbandon(() => {}), /active input attempt/);
  const seen: string[] = []; const attempts: ManagedInputLifecycle[] = [];
  for (const label of ["first", "retry"]) withManagedInput({ id: "same-id", agentId: "root" }, (lifecycle) => {
    attempts.push(lifecycle);
    const remove = registerManagedInputAbandon(() => { throw new Error("unregistered handler ran"); }); remove();
    registerManagedInputAbandon(async () => { await Promise.resolve(); assert.equal(currentManagedInput()?.id, "same-id"); seen.push(label); });
  });
  await Promise.all([attempts[0]!.abandon("rejected"), attempts[0]!.abandon("rejected")]);
  assert.deepEqual(seen, ["first"]);
  attempts[1]!.complete(); await attempts[1]!.abandon("rejected");
  assert.deepEqual(seen, ["first"]); assert.equal(currentManagedInput(), undefined);
});
