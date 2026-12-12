import assert from "node:assert/strict";
import test from "node:test";
import { createAttachmentComposer } from "../../../extensions/context-attachments/composer.ts";
import { fixture, budget, fileRef, file } from "./fixtures.ts";

async function setup(composerBudget = budget) {
  const f = await fixture();
  let nextId = 0;
  const composer = createAttachmentComposer({ receivingId: "root", workspace: f.workspace, transcripts: f.transcripts, attachments: f.service, budget: composerBudget, id: () => `composer-${++nextId}` });
  return { ...f, composer };
}
const request = () => ({ signal: new AbortController().signal, force: true });

test("scoped Tab completion handles quoted paths with spaces and line ranges; no native fallback", async () => {
  const f = await setup();
  const input = 'inspect @"src/file with spaces.ts":2-3';
  assert.equal(f.composer.provider.shouldTriggerFileCompletion?.([input], 0, input.length), true);
  const suggestions = await f.composer.provider.getSuggestions([input], 0, input.length, request());
  assert.equal(suggestions?.items.length, 1);
  assert.deepEqual(f.calls.listings, [file.path]);
  const completed = f.composer.provider.applyCompletion([input], 0, input.length, suggestions!.items[0]!, suggestions!.prefix);
  assert.match(completed.lines[0]!, /\[\[attach:composer-/);
  assert.equal(f.composer.drafts(completed.lines[0]!).length, 1);
  const send = await f.composer.prepareInput(completed.lines[0]!);
  assert.equal(send?.prepared.blocks[0]?.text, "second\nthird");
  assert.match(send!.text, /file with spaces\.ts.*:2-3/);
  assert.doesNotMatch(send!.text, /@"|second\nthird/);
  const model = await f.composer.contextFor(send!.text);
  assert.equal(model.split("second\nthird").length - 1, 1);
  assert.equal(await f.composer.contextFor(send!.text), model, "repeated provider requests do not accumulate context");
  const bare = "src/file";
  assert.ok(await f.composer.provider.getSuggestions([bare], 0, bare.length, request()));
  f.flags.fileAllowed = false;
  assert.equal((await f.composer.provider.getSuggestions(["@"], 0, 1, request()))?.items.length, 0);
});

test("removable draft references are omitted, and ranges can be appended to selected files", async () => {
  const f = await setup();
  const token = f.composer.addReference(fileRef);
  assert.equal(await f.composer.prepareInput(f.composer.remove(`ask ${token}`, token)), undefined);
  assert.equal(f.calls.reads, 0);
  const send = await f.composer.prepareInput(`${token}:3-4`);
  assert.equal(send?.prepared.blocks[0]?.text, "third\nfourth");
  await assert.rejects(f.composer.prepareInput(`${token}:4-1`), /range/);
});

test("typed quoted paths use scoped identities and do not rescan @ characters in provenance", async () => {
  const f = await setup();
  const send = await f.composer.prepareInput('inspect @"src/file with spaces.ts":2-');
  assert.equal(send?.prepared.blocks[0]?.text, "second\nthird\nfourth\n");
  f.workspace.completeReadablePaths = async () => [{ file: { ...file, path: "src/a @marker.ts" }, display: "src/a @marker.ts", directory: false }];
  const token = f.composer.addReference({ ...fileRef, file: { ...file, path: "src/a @marker.ts" } });
  const selected = await f.composer.prepareInput(token);
  assert.match(selected!.text, /a @marker\.ts/);
  await assert.rejects(f.composer.prepareInput("@unlisted"), /inaccessible or ambiguous/);
});

test("thread suggestions expose only permitted title/workspace/running status and capture selection endpoint", async () => {
  const f = await setup();
  const input = "@thread Live";
  const suggestions = await f.composer.provider.getSuggestions([input], 0, input.length, request());
  assert.equal(suggestions?.items.length, 1);
  assert.equal(suggestions?.items[0]?.label, "Live thread");
  assert.match(suggestions!.items[0]!.description!, /workspace.*running.*source/);
  const completed = f.composer.provider.applyCompletion([input], 0, input.length, suggestions!.items[0]!, suggestions!.prefix);
  // Wait for the selection's asynchronous capture, not a prompt or source runner action.
  const snapshotId = (await f.composer.prepareInput(completed.lines[0]!))!.manifest.references[0];
  assert.equal(snapshotId?.kind, "thread");
  if (snapshotId?.kind !== "thread") throw new Error("expected thread reference");
  f.entries.push({ entryId: "a2", role: "assistant", completed: true, visible: true, blocks: [{ kind: "text", text: "source advanced" }] });
  const original = await f.composer.prepareInput(completed.lines[0]!);
  assert.doesNotMatch(original!.prepared.blocks[0]!.text, /source advanced/);
  // A fresh snapshot is a new explicit selection of the thread (re-pick), never a refresh of the old one.
  const repicked = await f.composer.prepareInput(f.composer.captureThread("source"));
  assert.match(repicked!.prepared.blocks[0]!.text, /source advanced/);
  assert.notDeepEqual(repicked!.manifest.references, original!.manifest.references);
});

test("selection cannot bypass send-time file revocation or snapshot source revocation", async () => {
  const f = await setup();
  const token = f.composer.addReference(fileRef);
  f.flags.fileAllowed = false;
  await assert.rejects(f.composer.prepareInput(token), /revoked/);
  f.flags.fileAllowed = true;
  const snapshot = await f.service.captureThread("root", "source", budget);
  f.flags.sourceAllowed = false;
  await assert.rejects(f.service.readAuthorizedSnapshot("root", snapshot.id, budget), /readable/);
});

test("repository-map shared queue auto-attaches without feature imports, then consumes on persisted acknowledgement", async () => {
  const f = await setup();
  const map = await f.generated();
  const queued = await f.service.queueDraftReference("root", { kind: "generated", attachmentId: map.id });
  const send = await f.composer.prepareInput("explain this project");
  assert.match(send!.text, /generated attachment/);
  assert.match(send!.prepared.blocks[0]!.text, /function safe/);
  assert.deepEqual(send!.manifest.queuedDraftIds, [queued.id]);
  assert.equal(await f.composer.prepareInput("second prompt while first is queued"), undefined);
  assert.equal((await f.service.draftReferences("root")).length, 1);
  await f.composer.acknowledge(send!.manifest, "actual-native-entry");
  assert.equal((await f.service.draftReferences("root")).length, 0);
});

test("restored composer uses durable manifest/send key; missing manifests and replayed raw keys fail closed", async () => {
  const f = await setup();
  const send = await f.composer.prepareInput(f.composer.addReference(fileRef));
  const restarted = createAttachmentComposer({ receivingId: "root", workspace: f.workspace, transcripts: f.transcripts, attachments: f.service, budget });
  await assert.rejects(restarted.contextFor(send!.text), /Missing.*manifest/);
  restarted.remember(send!.manifest);
  assert.equal(await restarted.contextFor(send!.text), await f.composer.contextFor(send!.text));
  await assert.rejects(restarted.prepareInput(send!.text), /reserved/);
  const cancelled = new AbortController(); cancelled.abort();
  assert.equal(await restarted.provider.getSuggestions(["@"], 0, 1, { signal: cancelled.signal, force: true }), null);
});

test("visible prompt uses the service's actual truncation and omission status, not unqualified attachment claims", async () => {
  const f = await setup({ maxBytes: 800, maxTokens: 800 });
  f.flags.text = "readable content ".repeat(500);
  const first = f.composer.addReference(fileRef);
  const second = f.composer.addReference({ ...fileRef, range: { startLine: 1 } });
  const send = await f.composer.prepareInput(`inspect ${first} and ${second}`);
  assert.match(send!.text, /\(truncated: attachment budget\)/);
  assert.match(send!.text, /\(omitted: attachment budget\)/);
  for (const reference of send!.prepared.visibleReferences) assert.ok(send!.text.includes(reference));
  assert.equal(send!.prepared.blocks.length, 1);
  assert.equal(send!.prepared.blocks[0]!.truncated, true);
});

test("cancelling a managed input during asynchronous preparation releases its pending queue claim for retry", async () => {
  const f = await setup();
  const generated = await f.generated();
  await f.service.queueDraftReference("root", { kind: "generated", attachmentId: generated.id });
  const prepare = f.service.prepareForSend;
  let finish!: () => void;
  let started!: () => void;
  const preparing = new Promise<void>((resolve) => { started = resolve; });
  const pause = new Promise<void>((resolve) => { finish = resolve; });
  f.service.prepareForSend = async (...args) => { started(); await pause; return prepare(...args); };
  const first = f.composer.prepareInput("same", { inputId: "host-1" });
  await preparing;
  f.composer.cancelInput("host-1");
  finish();
  await assert.rejects(first, /cancelled/);
  const retry = await f.composer.prepareInput("same", { inputId: "host-2" });
  assert.equal(retry!.prepared.blocks[0]!.reference.kind, "generated");
  assert.equal(retry!.manifest.inputId, "host-2");
  f.composer.cancelInput("host-1");
  assert.equal(await f.composer.prepareInput("same", { inputId: "host-3" }), undefined);
  assert.equal((await f.service.draftReferences("root")).length, 1);
});

test("stale captured abandonment cannot release or clear the cancellation of a newer same-ID preparation", async () => {
  const f = await setup();
  const generated = await f.generated();
  await f.service.queueDraftReference("root", { kind: "generated", attachmentId: generated.id });
  const old = await f.composer.prepareInput("prompt", { inputId: "same-id" });
  f.composer.cancelInput("same-id");
  f.composer.abandonPrepared(old!.manifest);
  f.composer.remember(old!.manifest);
  const retry = await f.composer.prepareInput("prompt", { inputId: "same-id" });
  assert.equal(retry!.prepared.blocks[0]!.reference.kind, "generated");
  f.composer.abandonPrepared(old!.manifest);
  f.composer.remember(old!.manifest);
  assert.equal(await f.composer.prepareInput("another", { inputId: "other-id" }), undefined);
  f.composer.cancelInput("same-id");
  f.composer.abandonPrepared(old!.manifest);
  await assert.rejects(f.composer.prepareInput("prompt", { inputId: "same-id" }), /cancelled/);
});
