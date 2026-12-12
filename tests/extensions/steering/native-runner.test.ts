import assert from "node:assert/strict";
import test from "node:test";
import { createNativeRunner } from "../../../core/pi/runners.ts";
import type { NativeSession } from "../../../core/pi/runners.ts";
import type { AgentSessionEvent } from "../../../core/pi/index.ts";
import { createSteeringController } from "../../../extensions/steering/controller.ts";
import { deferred, steeringFixture } from "./fixture.ts";

test("controller composes with the concrete native adapter: preflight, queues, duplicate IDs and abort", { timeout: 2000 }, async (t) => {
  const f = steeringFixture();
  const listeners = new Set<(event: AgentSessionEvent) => void>();
  const queues = { steering: [] as string[], followUp: [] as string[] };
  const calls: { text: string; behavior: string | undefined }[] = [];
  const running = deferred();
  let busy = false;
  const emit = (event: AgentSessionEvent): void => { for (const listener of listeners) listener(event); };
  const queueUpdate = (): void => emit({ type: "queue_update", steering: [...queues.steering], followUp: [...queues.followUp] });
  const userMessage = (text: string): void => emit({ type: "message_start", message: { role: "user", content: text, timestamp: 0 } });
  const session: NativeSession = {
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async prompt(text, options) {
      calls.push({ text, behavior: options?.streamingBehavior });
      if (text === "handled by input hook") { options?.preflightResult?.("handled"); return; }
      if (!busy) {
        busy = true;
        options?.preflightResult?.("started");
        userMessage(text);
        await running.promise;
        return;
      }
      queues[options?.streamingBehavior === "followUp" ? "followUp" : "steering"].push(text);
      queueUpdate();
      options?.preflightResult?.("queued");
    },
    clearQueue() {
      const cleared = { steering: queues.steering.splice(0), followUp: queues.followUp.splice(0) };
      queueUpdate();
      return cleared;
    },
    async abort() { busy = false; running.resolve(); emit({ type: "agent_settled", aborted: true }); },
    setActiveToolsByName: () => [],
    getSteeringMessages: () => queues.steering,
    getFollowUpMessages: () => queues.followUp,
  };
  const native = createNativeRunner({ agentId: "root", kind: "interactive", session, async cancelFor() {}, async validateTools() {} });
  const controller = createSteeringController({
    ...f.runtime,
    runners: { ...f.runtime.runners, for: (id) => id === "root" ? native : f.runtime.runners.for(id) },
  });
  t.after(async () => { controller.dispose(); await native.close(); });

  const started = await controller.sendInput({ intent: "followUp", text: "idle prompt" });
  assert.equal(started.disposition, "started");
  assert.equal(controller.inputs()[0]?.state, "delivered");
  const one = await controller.sendInput({ intent: "steer", text: "duplicate" });
  const two = await controller.sendInput({ intent: "steer", text: "duplicate" });
  const three = await controller.sendInput({ intent: "followUp", text: "duplicate" });
  const handled = await controller.sendInput({ intent: "steer", text: "handled by input hook" });
  assert.equal(handled.disposition, "handled");
  assert.deepEqual(calls.map((call) => call.behavior), ["followUp", "steer", "steer", "followUp", "steer"]);
  assert.deepEqual(queues, { steering: ["duplicate", "duplicate"], followUp: ["duplicate"] });

  const delivered = queues.steering.shift()!;
  queueUpdate();
  userMessage(delivered);
  assert.equal(controller.inputs().find((input) => input.id === one.id)?.state, "delivered");
  assert.equal(controller.inputs().find((input) => input.id === two.id)?.state, "queued");
  const interruption = await controller.interrupt();
  assert.deepEqual(interruption.failures, []);
  assert.equal(interruption.recorded, true);
  assert.deepEqual(interruption.unsent.map((input) => input.id), [two.id, three.id]);
  assert.deepEqual(controller.inputs().map((input) => input.state), ["delivered", "delivered", "cancelled", "cancelled", "handled"]);
  assert.deepEqual(f.drafts.get("root")?.map((input) => input.id), [two.id, three.id]);
});
