import assert from "node:assert/strict";
import test from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "../../../core/pi/index.ts";
import type { PendingResult } from "../../../core/sessions/index.ts";
import { ResultDeliveryLedger, piResultDeliveryPort, RESULT_MESSAGE_TYPE, resultDeliveryIds } from "../../../extensions/subagents/delivery.ts";
import type { DeliveryReference, ResultDeliveryPort, ResultDraft } from "../../../extensions/subagents/delivery.ts";
import { fixture } from "./fixtures.ts";

function reference(result: PendingResult, entryId = "pi-result"): DeliveryReference {
  return { entryId, deliveryId: result.deliveryId, parentId: result.parentId, runId: result.outcome.runId, agentId: result.outcome.agentId };
}

test("delivery waits for a safe boundary, suppresses concurrent queued sends, and acknowledges only persisted entries", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const controller = await f.controller();
  await controller.spawnGroup("root", [{ task: "async" }], "async"); await controller.waitForBackground();
  const ledger = new ResultDeliveryLedger(f.sessions);
  const entries: DeliveryReference[] = []; const sent: PendingResult[] = [];
  const port: ResultDeliveryPort = { entries: () => entries, send: (result) => { sent.push(result); } };
  await ledger.flush("root", port, { send: false });
  assert.equal(sent.length, 0);
  await Promise.all([ledger.flush("root", port, { send: true }), ledger.flush("root", port, { send: true })]);
  assert.equal(sent.length, 1, "sendMessage can return before Pi appends; don't enqueue twice");
  assert.equal((await f.sessions.pendingResults("root")).length, 1, "void send is not an acknowledgement");
  entries.push(reference(sent[0]!));
  await ledger.flush("root", port, { send: false });
  assert.equal((await f.sessions.pendingResults("root")).length, 0);
  await ledger.flush("root", port, { send: true }); assert.equal(sent.length, 1);
});

test("append-before-ack crash reconciles the Pi reference after restart, with no duplicate append", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const controller = await f.controller();
  await controller.spawnGroup("root", [{ task: "async" }], "async"); await controller.waitForBackground();
  const entries: DeliveryReference[] = []; let sends = 0;
  const port: ResultDeliveryPort = { entries: () => entries, send(result) { sends++; entries.push(reference(result)); } };
  const crash = new ResultDeliveryLedger({ pendingResults: (id) => f.sessions.pendingResults(id), acknowledgeDelivery: async () => { throw new Error("crash after Pi append"); } });
  await assert.rejects(crash.flush("root", port, { send: true }), /crash after Pi append/);
  assert.equal(sends, 1); assert.equal((await f.sessions.pendingResults("root")).length, 1);
  await f.restart();
  const restarted = new ResultDeliveryLedger(f.sessions);
  await restarted.flush("root", port, { send: true });
  assert.equal(sends, 1); assert.deepEqual(await f.sessions.pendingResults("root"), []);
});

test("follow-ups deduplicate by run, not child identity; mismatched references cannot acknowledge another result", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const controller = await f.controller();
  const group = await controller.spawnGroup("root", [{ task: "first" }], "async"); await controller.waitForBackground();
  await controller.followUp("root", group.childIds[0]!, "second", "async"); await controller.waitForBackground();
  const pending = await f.sessions.pendingResults("root");
  assert.equal(pending.length, 2); assert.notEqual(pending[0]!.deliveryId, pending[1]!.deliveryId);
  assert.equal(pending[0]!.outcome.agentId, pending[1]!.outcome.agentId);
  const entries: DeliveryReference[] = [{ ...reference(pending[0]!), runId: "wrong-run" }];
  const sent: string[] = [];
  const port: ResultDeliveryPort = { entries: () => entries, send(result) { sent.push(result.deliveryId); entries.push(reference(result, `entry:${result.outcome.runId}`)); } };
  const ledger = new ResultDeliveryLedger(f.sessions);
  await ledger.flush("root", port, { send: true });
  await ledger.flush("root", port, { send: true });
  assert.equal(sent.length, 2); assert.deepEqual(await f.sessions.pendingResults("root"), []);
});

test("actual Pi custom-message adapter embeds stable receipts, uses sendMessage without triggering a turn, and reads Pi custom entries", async () => {
  const entries: SessionEntry[] = [];
  const sent: Parameters<ExtensionAPI["sendMessage"]>[] = [];
  const pi: Pick<ExtensionAPI, "sendMessage"> = { sendMessage(message, options) {
    sent.push([message, options]);
    entries.push({ type: "custom_message", id: "pi-entry", parentId: null, timestamp: "2026-01-01T00:00:00Z", ...message });
  } };
  const port = piResultDeliveryPort(pi, { sessionManager: { getEntries: () => entries } });
  const result: PendingResult = { deliveryId: "result:run-1", parentId: "root", outcome: { runId: "run-1", agentId: "agent-7f3", status: "failed", summary: "done", error: "child failure" } };
  port.send(result);
  assert.equal(sent[0]![0].customType, RESULT_MESSAGE_TYPE);
  assert.equal(sent[0]![0].display, true, "rendered once as the themed notification card");
  assert.equal(sent[0]![0].content, "Subagent subagent: failed\ndone\nError: child failure\nChanges remain staged in the child; review and explicitly merge them.", "only the concise run outcome is included, never raw IDs, child transcript or proposal data");
  assert.deepEqual(sent[0]![0].details, { deliveryId: result.deliveryId, parentId: result.parentId, runId: result.outcome.runId, agentId: result.outcome.agentId, name: "subagent", status: "failed", resultPreview: "done\nError: child failure" });
  assert.deepEqual(sent[0]![1], { triggerTurn: false });
  assert.deepEqual(await port.entries(), [reference(result, "pi-entry")]);
  entries.push({ type: "custom_message", customType: "unrelated.custom.v1", id: "unrelated", parentId: null, timestamp: "now", display: false, content: "unrelated", details: { deliveryId: result.deliveryId, parentId: result.parentId, runId: result.outcome.runId, agentId: result.outcome.agentId } });
  entries.push({ type: "custom", customType: RESULT_MESSAGE_TYPE, id: "not-a-context-message", parentId: null, timestamp: "now", data: { deliveryId: result.deliveryId } });
  assert.deepEqual(await port.entries(), [reference(result, "pi-entry")]);
});

test("adapter boundary option produces a public Pi boundary draft without sending; passive stays sendMessage triggerTurn false", () => {
  const sent: Parameters<ExtensionAPI["sendMessage"]>[] = [];
  const pi: Pick<ExtensionAPI, "sendMessage"> = { sendMessage(message, options) { sent.push([message, options]); } };
  const result: PendingResult = { deliveryId: "result:run-s", parentId: "root", outcome: { runId: "run-s", agentId: "child", status: "completed", summary: "ok" } };
  const drafts: ResultDraft[] = [];
  const boundary = piResultDeliveryPort(pi, { sessionManager: { getEntries: () => [] } }, { mode: "boundary", drafts });
  const passive = piResultDeliveryPort(pi, { sessionManager: { getEntries: () => [] } });
  assert.equal(boundary.mode, "boundary"); assert.equal(passive.mode, "passive");
  boundary.send(result);
  assert.equal(sent.length, 0, "boundary delivery never calls sendMessage (no queue, no triggerTurn)");
  passive.send(result);
  assert.deepEqual(sent[0]![1], { triggerTurn: false });
  assert.deepEqual(drafts, [{ type: "custom_message", ...sent[0]![0] }], "same hidden type, body and receipt details in both modes");
  assert.deepEqual(resultDeliveryIds([...drafts, { customType: "other", details: drafts[0]!.details }]), new Set([result.deliveryId]));
  assert.throws(() => piResultDeliveryPort(pi, { sessionManager: { getEntries: () => [] } }, { mode: "boundary" }).send(result), /draft collector/);
});

test("an unobserved attempt is never resent while Pi still holds it; a proving boundary or run start resends it once", { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const controller = await f.controller();
  await controller.spawnGroup("root", [{ task: "async" }], "async"); await controller.waitForBackground();
  const ledger = new ResultDeliveryLedger(f.sessions);
  const entries: DeliveryReference[] = []; const sent: PendingResult[] = [];
  const port: ResultDeliveryPort = { entries: () => entries, send: (result) => { sent.push(result); } };
  await ledger.flush("root", port, { send: true });
  await ledger.flush("root", port, { send: true });
  assert.equal(sent.length, 1);
  const [pending] = await f.sessions.pendingResults("root"); assert.ok(pending);
  await ledger.flush("root", port, { send: true, boundary: true, pendingDeliveries: new Set([pending.deliveryId]) });
  await ledger.flush("root", port, { send: true, retryMissing: true, pendingDeliveries: new Set([pending.deliveryId]) });
  assert.equal(sent.length, 1, "Pi's boundary preview still holds it: never duplicated");
  await ledger.flush("root", port, { send: true, boundary: true, pendingDeliveries: new Set() });
  assert.equal(sent.length, 2, "absent from the session and Pi's preview: resent once");
  ledger.release("root", [pending.deliveryId]);
  await ledger.flush("root", port, { send: true });
  assert.equal(sent.length, 3, "a released (dropped) draft is retryable at the next send");
  entries.push(reference(sent[2]!));
  await ledger.flush("root", port, { send: true, boundary: true });
  assert.equal(sent.length, 3); assert.deepEqual(await f.sessions.pendingResults("root"), []);
});
