import assert from "node:assert/strict";
import test from "node:test";
import { appendFileSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { SessionManager, VERSION } from "@earendil-works/pi-coding-agent";
import { nativeEntryFingerprint, readNativePersistenceProof } from "../../../extensions/context-attachments/native-persistence.ts";
import { sendIds } from "../../../extensions/context-attachments/composer.ts";
import { until } from "../../core/runner-fixtures.ts";
import { nativeFixture } from "./native-fixtures.ts";

type Entry = ReturnType<SessionManager["getEntries"]>[number];
// Fault injection only: production never accesses/replaces SessionManager private methods.
type FaultBoundary = { _persist(entry: Entry): void };
function userEntries(manager: SessionManager) {
  return manager.getEntries().filter((entry) => entry.type === "message" && entry.message.role === "user");
}
async function durableLedger(f: Awaited<ReturnType<typeof nativeFixture>>) {
  return JSON.parse(await readFile(join(f.runtime.scope.configuration.privateStoreDirectory, "context-attachments", "metadata.json"), "utf8")) as {
    drafts: { id: string }[]; sends: { sendId: string; piEntryId?: string }[];
  };
}

test("real native _persist user-entry failure retains the queued map until restart, which clears the retired queue without acknowledging the failed send", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, false, true);
  await f.session.prompt("seed an already-flushed native session");
  const { map, queued } = await f.queueMap();
  const manager = f.manager;
  const fault = manager as unknown as FaultBoundary;
  const persist = fault._persist;
  const attempted: Entry[] = [];
  const failure = t.mock.method(fault, "_persist", (entry: Entry) => {
    if (entry.type === "message" && entry.message.role === "user") {
      attempted.push(entry);
      throw new Error("injected native user _persist failure");
    }
    persist.call(manager, entry);
  });
  await f.session.prompt("native append fails at the user write boundary").catch((error: unknown) => {
    assert.match(String(error), /injected native user _persist failure/);
  });
  assert.equal(attempted.length, 1, "fault reached the actual SDK user write exactly once");
  const failedUser = attempted[0]!;
  assert.ok(failedUser.type === "message" && failedUser.message.role === "user");
  // Pi 1.6 rolls a thrown append back; Pi 1.4 left it indexed. Neither is disk proof.
  assert.ok(VERSION === "1.4.0" || VERSION === "1.6.0");
  assert.equal(userEntries(manager).some((entry) => entry.id === failedUser.id), VERSION === "1.4.0");
  const indexed = manager.getEntry(failedUser.id);
  assert.equal(indexed && nativeEntryFingerprint(indexed), VERSION === "1.4.0" ? nativeEntryFingerprint(failedUser) : undefined);
  const failedSendId = sendIds(typeof failedUser.message.content === "string" ? failedUser.message.content : failedUser.message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n"))[0]!;
  assert.ok(failedSendId);
  const file = manager.getSessionFile()!;
  const disk = await readFile(file, "utf8");
  assert.ok(!disk.includes(`"id":"${failedUser.id}"`), "the actual JSONL file lacks the exact rejected user entry");
  const context = await f.session.extensionRunner.emitContext([failedUser.message]);
  assert.match(JSON.stringify(context), /NATIVE-MAP-BODY/, "prepared context can still be presented without fabricating delivery");
  await f.session.extensionRunner.emit({ type: "agent_settled", aborted: true });
  assert.deepEqual((await f.runtime.attachments.draftReferences!(f.runtime.scope.agentId)).map((draft) => draft.id), [queued.id]);
  let ledger = await durableLedger(f);
  assert.equal(ledger.sends.find((send) => send.sendId === failedSendId)?.piEntryId, undefined);
  failure.mock.restore();
  await f.restart();
  assert.ok(!userEntries(f.manager).some((entry) => entry.id === failedUser.id));
  // The retired durable generated queue is cleared once at session start (never delivered as acknowledged).
  assert.deepEqual(await f.runtime.attachments.draftReferences!(f.runtime.scope.agentId), []);
  void queued;
  await f.session.prompt("retry after a real restart");
  assert.ok(!f.contexts.at(-1)!.includes(map.text), "cleared queue entries are not delivered");
  ledger = await durableLedger(f);
  assert.deepEqual(ledger.drafts, []);
  assert.equal(ledger.sends.find((send) => send.sendId === failedSendId)?.piEntryId, undefined, "the failed send is never acknowledged");
});

test("the first actually written native user owns a shared queued map, not an earlier memory-only user", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, false, true);
  await f.session.prompt("seed native disk");
  const { map, queued } = await f.queueMap();
  const manager = f.manager;
  const fault = manager as unknown as FaultBoundary;
  const persist = fault._persist;
  const deferred: Entry[] = [];
  // A non-throwing deferred write keeps the real append/index state ahead of disk on
  // both SDKs; throwing here would roll the entry back on 1.6 instead of testing this gap.
  const buffering = t.mock.method(fault, "_persist", (entry: Entry) => {
    if (entry.type === "message" && entry.message.role === "user") { deferred.push(entry); return; }
    persist.call(manager, entry);
  });
  await f.session.prompt("earlier prepared but unwritten");
  buffering.mock.restore();
  assert.equal(deferred.length, 1);
  const unwritten = deferred[0]!;
  assert.equal(nativeEntryFingerprint(manager.getEntry(unwritten.id)), nativeEntryFingerprint(unwritten));
  assert.ok(userEntries(manager).some((entry) => entry.id === unwritten.id), "exact deferred user remains indexed in memory");
  assert.ok(!(await readFile(manager.getSessionFile()!, "utf8")).includes(`"id":"${unwritten.id}"`), "exact deferred user is absent from disk before retry");
  assert.deepEqual((await f.runtime.attachments.draftReferences!(f.runtime.scope.agentId)).map((draft) => draft.id), [queued.id]);
  assert.ok((await durableLedger(f)).sends.every((send) => send.piEntryId === undefined));
  await f.session.prompt("later prepared and actually written");
  const written = userEntries(manager).at(-1)!;
  assert.notEqual(written.id, unwritten.id);
  const disk = await readFile(manager.getSessionFile()!, "utf8");
  assert.ok(!disk.includes(`"id":"${unwritten.id}"`));
  assert.ok(disk.includes(`"id":"${written.id}"`));
  const ledger = await durableLedger(f);
  assert.ok(ledger.sends.some((send) => send.piEntryId === written.id));
  assert.ok(!ledger.sends.some((send) => send.piEntryId === unwritten.id));
  assert.deepEqual(ledger.drafts, []);
  assert.equal(f.contexts.at(-1)!.split(map.text).length - 1, 1);
});

test("actual native partial JSONL append never consumes queued refs or repairs the Pi-owned file", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, false, true);
  await f.session.prompt("seed complete native JSONL");
  const { queued } = await f.queueMap();
  const manager = f.manager;
  const file = manager.getSessionFile()!;
  const fault = manager as unknown as FaultBoundary;
  const persist = fault._persist;
  const attempted: Entry[] = [];
  const failure = t.mock.method(fault, "_persist", (entry: Entry) => {
    if (entry.type === "message" && entry.message.role === "user") {
      attempted.push(entry);
      const fragment = JSON.stringify(entry).slice(0, -1);
      appendFileSync(file, fragment);
      assert.ok(readFileSync(file, "utf8").endsWith(fragment), "the actual write leaves this attempted user incomplete at EOF");
      throw new Error("injected incomplete native JSONL append");
    }
    persist.call(manager, entry);
  });
  await f.session.prompt("a native user entry with a torn disk tail").catch((error: unknown) => {
    assert.match(String(error), /injected incomplete native JSONL append/);
  });
  failure.mock.restore();
  const before = await readFile(file, "utf8");
  assert.equal(attempted.length, 1);
  const tornUser = attempted[0]!;
  assert.ok(tornUser.type === "message" && tornUser.message.role === "user");
  assert.ok(sendIds(typeof tornUser.message.content === "string" ? tornUser.message.content : tornUser.message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n")).length === 1);
  // Pi may append subsequent assistant/error records after the user write fails;
  // the torn user record must still invalidate the whole observed file, not just its suffix.
  assert.ok(before.includes(JSON.stringify(tornUser).slice(0, -1)), "the torn record belongs to the exact attempted user");
  assert.equal(await readNativePersistenceProof({ file, sessionId: manager.getSessionId(), authorize() {} }), undefined);
  await f.session.extensionRunner.emitContext([tornUser.message]);
  await f.session.extensionRunner.emit({ type: "agent_settled", aborted: true });
  assert.equal(await readFile(file, "utf8"), before, "reconciliation is read-only; native Pi owns repair/recovery");
  assert.deepEqual((await f.runtime.attachments.draftReferences!(f.runtime.scope.agentId)).map((draft) => draft.id), [queued.id]);
  assert.ok((await durableLedger(f)).sends.every((send) => send.piEntryId === undefined));
});

test("buffered pre-first-assistant native entries retain queued context until the actual native flush", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, false, true);
  const { map, queued } = await f.queueMap();
  const manager = f.manager;
  const fault = manager as unknown as FaultBoundary;
  const persist = fault._persist;
  // Exercise Pi's allowed buffering boundary with the actual append/index implementation.
  const buffering = t.mock.method(fault, "_persist", (entry: Entry) => {
    if (entry.type === "message" && entry.message.role === "user") return;
    persist.call(manager, entry);
  });
  f.offline.hold = true;
  const running = f.session.prompt("first turn still buffered");
  await until(() => f.offline.pending.length === 1);
  const user = userEntries(manager).at(-1)!;
  assert.ok(user.type === "message" && user.message.role === "user");
  const proof = await readNativePersistenceProof({ file: manager.getSessionFile(), sessionId: manager.getSessionId(), authorize() {} });
  assert.ok(!proof?.has(user.id));
  await f.session.extensionRunner.emitContext([user.message, user.message]);
  assert.deepEqual((await f.runtime.attachments.draftReferences!(f.runtime.scope.agentId)).map((draft) => draft.id), [queued.id]);
  assert.ok((await durableLedger(f)).sends.every((send) => send.piEntryId === undefined));
  assert.equal(f.contexts[0]!.split(map.text).length - 1, 1);
  buffering.mock.restore();
  f.offline.releaseAll();
  await running;
  const written = await readNativePersistenceProof({ file: manager.getSessionFile(), sessionId: manager.getSessionId(), authorize() {} });
  assert.equal(written?.get(user.id), nativeEntryFingerprint(user));
  assert.deepEqual(await f.runtime.attachments.draftReferences!(f.runtime.scope.agentId), []);
});

test("disk proof requires a bound complete UTF-8 session, entry budget and successful root authorization", async (t) => {
  const directory = await mkdtemp(fileURLToPath(new URL("./.native-proof-", import.meta.url)));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const manager = SessionManager.create(directory, directory);
  manager.appendMessage({ role: "user", content: "disk proof", timestamp: 1 });
  // Public append guarantees a conversation flush on both pre-user and pre-assistant SDK policies.
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "complete" }], api: "anthropic-messages", provider: "anthropic", model: "offline", timestamp: 2, stopReason: "stop", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  const options = { file: manager.getSessionFile(), sessionId: manager.getSessionId(), authorize() {} };
  const proof = await readNativePersistenceProof(options);
  assert.equal(proof?.get(manager.getEntries()[0]!.id), nativeEntryFingerprint(manager.getEntries()[0]));
  assert.equal(await readNativePersistenceProof({ ...options, sessionId: "foreign-native-root" }), undefined);
  assert.equal(await readNativePersistenceProof({ ...options, maxBytes: 16 }), undefined);
  assert.equal(await readNativePersistenceProof({ ...options, maxEntries: 1 }), undefined);
  assert.equal(await readNativePersistenceProof({ ...options, authorize() { throw new Error("root access revoked"); } }), undefined);
  appendFileSync(options.file!, '{"type":"message","id":"unfinished"');
  assert.equal(await readNativePersistenceProof(options), undefined, "never acknowledge from a valid prefix of an incomplete snapshot");
});

test("disk proof with requested IDs hashes only those, but still validates every line", async (t) => {
  const directory = await mkdtemp(fileURLToPath(new URL("./.native-proof-ids-", import.meta.url)));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const manager = SessionManager.create(directory, directory);
  manager.appendMessage({ role: "user", content: "one", timestamp: 1 });
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "done" }], api: "anthropic-messages", provider: "anthropic", model: "offline", timestamp: 2, stopReason: "stop", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  const [first, second] = manager.getEntries();
  const options = { file: manager.getSessionFile(), sessionId: manager.getSessionId(), authorize() {}, ids: new Set([first!.id]) };
  const proof = await readNativePersistenceProof(options);
  assert.deepEqual([...proof!.keys()], [first!.id]);
  assert.equal(proof!.get(first!.id), nativeEntryFingerprint(first));
  // A duplicate of an unrequested entry still invalidates the whole observation.
  appendFileSync(options.file!, `${readFileSync(options.file!, "utf8").trimEnd().split("\n").find((line) => line.includes(second!.id))}\n`);
  assert.equal(await readNativePersistenceProof(options), undefined);
});

test("send-local acknowledgement failure is isolated: other input continues, render withholds only it, retry binds the same first durable entry", { timeout: 20000 }, async (t) => {
  const f = await nativeFixture(t, false, true);
  await f.session.prompt("seed native disk");
  await f.queueMap();
  const service = f.runtime.attachments;
  const acknowledge = service.acknowledgeSend.bind(service);
  let failing = true;
  const attempts: [string, string][] = [];
  const mine = () => attempts.filter(([send]) => send === failedSendId).map(([, entry]) => entry);
  let failedSendId = "";
  service.acknowledgeSend = async (receiver, sendId, entryId) => {
    attempts.push([sendId, entryId]);
    if (failing) throw new Error("injected ledger failure");
    return acknowledge(receiver, sendId, entryId);
  };
  await f.session.prompt("first with queued map");
  const first = userEntries(f.manager).at(-1)!;
  assert.ok(first.type === "message" && first.message.role === "user");
  failedSendId = sendIds(typeof first.message.content === "string" ? first.message.content : first.message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n"))[0]!;
  assert.ok(failedSendId);
  assert.ok(mine().length >= 1 && mine().every((id) => id === first.id));
  const others = () => attempts.filter(([send]) => send !== failedSendId).length;
  assert.deepEqual(f.errors, [], "send-local failure does not reject message_start/agent_settled");
  // A later user entry duplicating the same marker never acknowledges the failed send.
  f.manager.appendMessage({ role: "user", content: `copy\n\n[context-attachments send:${failedSendId}]`, timestamp: Date.now() });
  await f.session.prompt("unrelated new input");
  assert.match(f.contexts.at(-1)!, /unrelated new input/);
  assert.match(f.contexts.at(-1)!, /Attachment context withheld/);
  assert.ok(mine().every((id) => id === first.id), "only the first durable entry is ever attempted");
  assert.ok(others() >= 1, "another send is still attempted independently");
  assert.equal((await durableLedger(f)).sends.find((send) => send.sendId === failedSendId)?.piEntryId, undefined);
  // Restored failed marker fails closed (rejected, not sent).
  const before = f.offline.requests;
  await f.session.prompt(`retry\n\n[context-attachments send:${failedSendId}]`);
  assert.equal(f.offline.requests, before);
  // Ledger recovers: the next pass acknowledges exactly the same first entry.
  failing = false;
  await f.session.extensionRunner.emit({ type: "agent_settled", aborted: false });
  assert.equal((await durableLedger(f)).sends.find((send) => send.sendId === failedSendId)?.piEntryId, first.id);
  assert.deepEqual(f.errors, []);
});

test("disk proof with requested IDs still rejects a malformed unrequested line", async (t) => {
  const directory = await mkdtemp(fileURLToPath(new URL("./.native-proof-bad-", import.meta.url)));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const manager = SessionManager.create(directory, directory);
  manager.appendMessage({ role: "user", content: "one", timestamp: 1 });
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "done" }], api: "anthropic-messages", provider: "anthropic", model: "offline", timestamp: 2, stopReason: "stop", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  const options = { file: manager.getSessionFile(), sessionId: manager.getSessionId(), authorize() {}, ids: new Set([manager.getEntries()[0]!.id]) };
  assert.ok(await readNativePersistenceProof(options));
  appendFileSync(options.file!, '{"type":"custom"}\n');
  assert.equal(await readNativePersistenceProof(options), undefined, "missing id on an unrequested line");
  appendFileSync(options.file!, "not json\n");
  assert.equal(await readNativePersistenceProof(options), undefined);
});
