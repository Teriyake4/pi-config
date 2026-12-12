import assert from "node:assert/strict";
import test from "node:test";
import { NATIVE_SEND_ENTRY_TYPE, NATIVE_REJECTED_ENTRY_TYPE } from "../../../extensions/context-attachments/native.ts";
import type { AttachmentSendManifest } from "../../../extensions/context-attachments/composer.ts";
import { sendIds } from "../../../extensions/context-attachments/composer.ts";
import { gate, until } from "../../core/runner-fixtures.ts";
import { nativeFixture } from "./native-fixtures.ts";

function nativeManifests(f: Awaited<ReturnType<typeof nativeFixture>>): AttachmentSendManifest[] {
  return f.manager.getEntries().filter((entry) => entry.type === "custom" && entry.customType === NATIVE_SEND_ENTRY_TYPE)
    .map((entry) => (entry.type === "custom" ? entry.data as { manifest: AttachmentSendManifest } : undefined)!.manifest);
}

test("ordinary Pi loader binds the exact native runtime; real auth rejection leaves generated refs immediately retryable without ALS", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true, false, "rpc");
  const { map, queued } = await f.queueMap();
  f.offline.models.hasConfiguredAuth = () => false;
  f.offline.models.checkAuth = async () => undefined;
  await f.session.prompt("explain this project");
  assert.equal(f.offline.requests, 0);
  assert.deepEqual((await f.runtime.attachments.draftReferences!(f.runtime.scope.agentId)).map((draft) => draft.id), [queued.id]);
  assert.equal(nativeManifests(f).length, 1);
  assert.equal(nativeManifests(f)[0]!.inputId, undefined, "native events do not have managed InputIds");
  // The mirrored auth preflight rejects before transforming: the raw draft is restored at once.
  assert.match(f.editor(), /explain this project/);
  f.offline.models.hasConfiguredAuth = () => true;
  assert.ok(f.notifications.some((text) => /not sent.*restored to the editor/.test(text)));
  await f.session.prompt(`${f.editor()}\nAlso preserve these newly edited instructions.`);
  assert.equal(f.offline.requests, 1);
  assert.equal(f.contexts[0]!.split(map.text).length - 1, 1);
  assert.match(f.contexts[0]!, /preserve these newly edited instructions/);
  assert.deepEqual(await f.runtime.attachments.draftReferences!(f.runtime.scope.agentId), []);
  const canonical = f.manager.getEntries().filter((entry) => entry.type === "message" && entry.message.role === "user");
  assert.equal(canonical.length, 1);
  assert.ok(!JSON.stringify(canonical).includes(map.text));
  const prepared = f.feature.storage.metadata() as { sends: { piEntryId?: string }[] };
  assert.ok(prepared.sends.some((send) => send.piEntryId === canonical[0]!.id));
  await f.session.prompt("ordinary later prompt");
  assert.equal(nativeManifests(f).length, 2, "consumed queue is not attached to a later input");
  assert.deepEqual(f.errors, []);
});

test("native canceled queues and simultaneous equal prompts rekey restored markers and deliver one queued map per request", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t);
  f.offline.hold = true;
  const running = f.session.prompt("keep model busy");
  await until(() => f.offline.pending.length === 1);
  const { map, queued } = await f.queueMap();
  await f.session.prompt("same prompt", { streamingBehavior: "followUp" });
  await f.session.prompt("same prompt", { streamingBehavior: "followUp" });
  const firstQueue = [...f.session.getFollowUpMessages()];
  assert.equal(firstQueue.length, 2);
  assert.notEqual(sendIds(firstQueue[0]!)[0], sendIds(firstQueue[1]!)[0]);
  assert.ok(firstQueue.every((text) => text.includes("generated attachment")));
  const cancelled = f.session.clearQueue();
  assert.deepEqual(cancelled.followUp, firstQueue);
  assert.deepEqual((await f.runtime.attachments.draftReferences!(f.runtime.scope.agentId)).map((draft) => draft.id), [queued.id]);
  // Pi returns transformed text when queues are cleared. Replaying it must retain the exact
  // file/thread/generated selection but use a new extension key, not a guessed submission ID.
  await f.session.prompt(cancelled.followUp[0]!, { streamingBehavior: "followUp" });
  await f.session.prompt(`${cancelled.followUp[0]}\nEdited restored prompt must survive.`, { streamingBehavior: "followUp" });
  const retryQueue = [...f.session.getFollowUpMessages()];
  assert.equal(new Set([...firstQueue, ...retryQueue].map((text) => sendIds(text)[0])).size, 4);
  assert.match(retryQueue[1]!, /Edited restored prompt must survive/);
  assert.equal((await f.runtime.attachments.draftReferences!(f.runtime.scope.agentId)).length, 1);
  f.offline.releaseAll();
  await running;
  await until(() => f.session.isIdle);
  assert.ok(f.contexts.length >= 2);
  for (const context of f.contexts.slice(1)) assert.equal(context.split(map.text).length - 1, 1, "first persisted winner inserts the queued map, not every pending preparation");
  assert.deepEqual(await f.runtime.attachments.draftReferences!(f.runtime.scope.agentId), []);
  assert.deepEqual(f.errors, []);
});

test("native file/range completion uses only scoped paths and repeated model contexts reauthorize without transcript mutation", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true, false, "rpc");
  const input = '@"src/file with spaces.ts":2-3';
  const provider = f.provider()!;
  const suggestions = await provider.getSuggestions([input], 0, input.length, { signal: new AbortController().signal, force: true });
  assert.equal(suggestions?.items.length, 1);
  const completed = provider.applyCompletion([input], 0, input.length, suggestions!.items[0]!, suggestions!.prefix);
  await f.session.prompt(completed.lines[0]!);
  assert.equal(f.contexts[0]!.split("second\nthird").length - 1, 1);
  const user = f.manager.getEntries().find((entry) => entry.type === "message" && entry.message.role === "user");
  assert.ok(user?.type === "message" && user.message.role === "user");
  const original = structuredClone(user.message);
  const first = await f.session.extensionRunner.emitContext([user.message]);
  const second = await f.session.extensionRunner.emitContext([user.message]);
  assert.deepEqual(first, second);
  assert.deepEqual(user.message, original);
  const duplicate = await f.session.extensionRunner.emitContext([user.message, user.message]);
  assert.equal(JSON.stringify(duplicate).split("second\\nthird").length - 1, 1);
  f.feature.flags.fileAllowed = false;
  assert.equal((await provider.getSuggestions(["@"], 0, 1, { signal: new AbortController().signal, force: true }))?.items.length, 0);
  await f.session.prompt("recheck prior sources");
  assert.ok(!f.contexts.at(-1)!.includes("second\nthird"));
  assert.match(f.contexts.at(-1)!, /withheld/);
  assert.equal(f.nativeFallbacks(), 0);
  assert.deepEqual(f.errors, []);
});

test("native @thread selection freezes completed policy-readable text and excludes tools, partial text and original bodies", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true, false, "rpc");
  const input = "@thread Live";
  const provider = f.provider()!;
  const suggestions = await provider.getSuggestions([input], 0, input.length, { signal: new AbortController().signal, force: true });
  assert.equal(suggestions?.items.length, 1);
  assert.match(suggestions!.items[0]!.description!, /workspace.*running/);
  const completed = provider.applyCompletion([input], 0, input.length, suggestions!.items[0]!, suggestions!.prefix);
  await f.session.prompt(completed.lines[0]!);
  assert.match(f.contexts[0]!, /visible source question/);
  assert.match(f.contexts[0]!, /visible source answer/);
  assert.doesNotMatch(f.contexts[0]!, /SECRET/);
  f.entries.push({ entryId: "a2", role: "assistant", completed: true, visible: true, blocks: [{ kind: "text", text: "source advanced" }] });
  await f.session.prompt(completed.lines[0]!);
  assert.doesNotMatch(f.contexts.at(-1)!, /source advanced/);
  f.feature.flags.sourceAllowed = false;
  await f.session.prompt("recheck source policy");
  assert.doesNotMatch(f.contexts.at(-1)!, /visible source answer/);
  assert.match(f.contexts.at(-1)!, /withheld/);
  assert.deepEqual(f.errors, []);
});

test("native asynchronous rejection is saved and auto-appended after a newer editor draft, never replacing it, exactly once", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true, false, "rpc");
  const reading = gate(), release = gate();
  f.feature.workspace.readAllowedFile = async () => { reading.open(); await release.promise; throw new Error("native source permission revoked"); };
  const original = '@"src/file with spaces.ts"';
  const pending = f.session.prompt(original);
  await reading.promise;
  f.ui.setEditorText("newer native draft");
  release.open();
  await pending;
  assert.equal(f.editor(), `newer native draft\n${original}`);
  assert.equal(f.offline.requests, 0);
  assert.ok(f.manager.getEntries().some((entry) => entry.type === "custom" && entry.customType === NATIVE_REJECTED_ENTRY_TYPE));
  assert.ok(f.notifications.some((text) => /not sent: .*permission revoked.*restored to the editor below your newer text/.test(text)));
  assert.ok(!f.notifications.some((text) => /\/attachment/.test(text)), "never tells users to run a command");
  f.ui.setEditorText("");
  await f.session.reload();
  await f.session.extensionRunner.emit({ type: "agent_settled" } as never);
  assert.equal(f.editor(), "", "no double restore across reload/reconcile");
  assert.deepEqual(f.errors, []);
});

test("native generated refs reauthorize on retry and repeated model requests without leaking revoked map bodies", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t);
  const { map } = await f.queueMap();
  f.feature.flags.generatedAllowed = false;
  await f.session.prompt("rejected source");
  assert.equal(f.offline.requests, 0);
  assert.equal((await f.runtime.attachments.draftReferences!(f.runtime.scope.agentId)).length, 1);
  f.feature.flags.generatedAllowed = true;
  await f.session.prompt("retry authorized source");
  assert.equal(f.contexts[0]!.split(map.text).length - 1, 1);
  f.feature.flags.generatedAllowed = false;
  await f.session.prompt("recheck restored model history");
  assert.ok(!f.contexts.at(-1)!.includes(map.text));
  assert.match(f.contexts.at(-1)!, /withheld/);
  assert.deepEqual(f.errors, []);
});

test("native reload rejects stale asynchronous thread captures without overwriting the next binding's editor", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true, false, "rpc");
  const input = "@thread Live";
  const provider = f.provider()!;
  const suggestions = await provider.getSuggestions([input], 0, input.length, { signal: new AbortController().signal, force: true });
  const reading = gate(), release = gate();
  const capture = f.runtime.attachments.captureThread;
  f.runtime.attachments.captureThread = async (...args) => {
    const snapshot = await capture(...args);
    reading.open();
    await release.promise;
    return snapshot;
  };
  const completed = provider.applyCompletion([input], 0, input.length, suggestions!.items[0]!, suggestions!.prefix);
  await reading.promise;
  const oldHost = f.host;
  const reload = f.session.reload();
  await until(() => oldHost.signal.aborted);
  f.ui.setEditorText("next binding's newer draft");
  release.open();
  await reload;
  assert.equal(f.editor(), "next binding's newer draft");
  await f.session.prompt(completed.lines[0]!);
  assert.equal(f.offline.requests, 0, "a stale in-memory selection cannot cross into the replacement composer");
  // The rejected draft is auto-restored after (never over) the newer text; its stale token stays inert.
  assert.equal(f.editor(), `next binding's newer draft\n${completed.lines[0]!}`);
  assert.deepEqual(f.errors, []);
});

test("native lifecycle cleanup disables old providers and pending suggestions without a restricted native fallback", { timeout: 15000 }, async (t) => {
  const f = await nativeFixture(t, true, false, "rpc");
  const provider = f.provider()!;
  const listing = gate(), release = gate();
  const complete = f.feature.workspace.completeReadablePaths;
  f.runtime.workspace.completeReadablePaths = async (...args) => { listing.open(); await release.promise; return complete(...args); };
  const pending = provider.getSuggestions(["@"], 0, 1, { signal: new AbortController().signal, force: true });
  await listing.promise;
  await f.session.reload();
  assert.equal(f.listenerCount(), 1, "replacement owns exactly one live terminal subscription");
  release.open();
  assert.equal(await pending, null);
  assert.equal(await provider.getSuggestions(["@"], 0, 1, { signal: new AbortController().signal, force: true }), null);
  assert.notEqual(f.provider(), provider);
  assert.equal((await f.provider()!.getSuggestions(["@"], 0, 1, { signal: new AbortController().signal, force: true }))?.items.length, 1);
  assert.equal(f.nativeFallbacks(), 0);
});
