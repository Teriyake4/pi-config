import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createEventChannel } from "../../core/events.ts";
import { createJsonlTransport, serveRunnerProtocol } from "../../core/pi/rpc.ts";
import { createRpcClient, createRpcRunner } from "../../core/pi/runners.ts";
import type { AgentRunner, RunnerEvents, RunOutcome } from "../../core/sessions/index.ts";

function pipes() {
  const left = new PassThrough(); const right = new PassThrough();
  return { parent: createJsonlTransport(left, right), child: createJsonlTransport(right, left), close() { left.end(); right.end(); } };
}

test("runner JSONL: child command correlations and approvals remain responsive during a blocking run", async () => {
  const pipe = pipes(); const events = createEventChannel<RunnerEvents>();
  let finish!: (outcome: RunOutcome) => void;
  const run = { id: "run", agentId: "child", startedAt: "now" };
  const native: AgentRunner = {
    agentId: "child", kind: "rpc", events: events.source,
    async submit(input) { return { id: input.id, agentId: "child", disposition: "queued" }; },
    async promptUntilSettled() { return new Promise((resolve) => { finish = resolve; }); },
    async clearQueuedInput() { return [{ id: "queued", text: "repeat", intent: "steer", queuedAt: "now" }]; },
    async abortAndWait() { events.publish("settled", { agentId: "child", runId: "run", aborted: true }); finish({ runId: "run", agentId: "child", status: "interrupted", summary: "" }); },
    async setVisibleTools() {}, async close() {},
  };
  const server = serveRunnerProtocol(pipe.child, native); const client = createRpcClient(pipe.parent, 1000);
  const runner = createRpcRunner("child", client, events.source);
  try {
    assert.deepEqual(await client.request("ready", {}), { agentId: "child", protocol: 1 });
    const completion = runner.promptUntilSettled(run, { id: "prompt", text: "work", intent: "followUp" });
    await new Promise((resolve) => setImmediate(resolve));
    const approval = new Promise<void>((resolve) => { const off = client.subscribe((event) => { if (event.type === "runner_event" && event.event === "approval") { off(); resolve(); } }); });
    events.publish("approval", { id: "approval", binding: { requestId: "request", agentId: "child", operation: "command", operationFingerprint: "op", targetFingerprint: "target", policyRevision: "revision" }, description: "Approve bounded command", status: "pending", createdAt: "now" });
    await approval;
    assert.deepEqual((await runner.clearQueuedInput()).map((input) => input.id), ["queued"]);
    await runner.abortAndWait();
    assert.equal((await completion).status, "interrupted");
    await runner.close(); await server.wait();
  } finally { server.close(); await client.close(); await pipe.child.close(); pipe.close(); }
});

test("runner JSONL: split frames, Unicode, malformed records and oversized frames fail closed", async () => {
  const input = new PassThrough(); const output = new PassThrough();
  const transport = createJsonlTransport(input, output, async () => {}, 100);
  const records: unknown[] = []; let exits = 0;
  transport.subscribe((record) => records.push(record)); transport.onExit(() => { exits++; });
  const data = Buffer.from('{"text":"😀"}\n');
  input.write(data.subarray(0, 11)); input.write(data.subarray(11));
  assert.deepEqual(records, [{ text: "😀" }]);
  input.write("not JSON\n"); assert.equal(exits, 1);
  assert.throws(() => transport.send({}), /closed/);
  await transport.close(); input.end(); output.end();
  const largeInput = new PassThrough(); const large = createJsonlTransport(largeInput, new PassThrough(), async () => {}, 10);
  let oversized = false; large.onExit(() => { oversized = true; }); largeInput.write("x".repeat(11));
  assert.equal(oversized, true); await large.close(); largeInput.end();
});
