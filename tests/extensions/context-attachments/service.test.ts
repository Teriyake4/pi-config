import assert from "node:assert/strict";
import test from "node:test";
import { createAttachmentService, renderAttachmentContext } from "../../../extensions/context-attachments/service.ts";
import type { DraftReference } from "../../../core/attachments/index.ts";
import { fixture, budget, fileRef, file } from "./fixtures.ts";
import { WorkingCopyNotFoundError, WorkspacePermissionError } from "../../../core/workspace/paths.ts";
import { createTranscriptIndex, UnreadableThreadError } from "../../../core/sessions/transcripts.ts";

test("file ranges with spaces are read through policy at send, with exact provenance", async () => {
  const f = await fixture();
  const reference: DraftReference = { ...fileRef, range: { startLine: 2, endLine: 3 } };
  const prepared = await f.service.prepareForSend("root", "send-1", [reference], budget);
  assert.equal(prepared.blocks[0]?.text, "second\nthird");
  assert.match(prepared.blocks[0]!.provenance, /file with spaces\.ts.*:2-3/);
  assert.match(prepared.visibleReferences[0]!, /copy root-copy/);
  f.flags.fileAllowed = false;
  await assert.rejects(f.service.prepareForSend("root", "send-1", [reference], budget), /revoked/);
  await assert.rejects(f.service.prepareForSend("root", "send-2", [reference], budget), /revoked/);
});

test("rejects invalid ranges, path escapes, changed copy and a mismatched broker result", async () => {
  const f = await fixture();
  for (const range of [{ startLine: 0 }, { startLine: 4, endLine: 2 }, { startLine: 1.5 }]) {
    await assert.rejects(f.service.prepareForSend("root", "bad", [{ ...fileRef, range }], budget), /range/);
  }
  await assert.rejects(f.service.prepareForSend("root", "bad", [{ ...fileRef, file: { ...file, path: "../private" } }], budget), /identity/);
  f.flags.copyId = "sibling";
  await assert.rejects(f.service.prepareForSend("root", "bad", [fileRef], budget), /copy/);
  f.flags.copyId = "root-copy";
  const original = f.workspace.readAllowedFile;
  f.workspace.readAllowedFile = async (...args) => ({ ...await original(...args), file: { ...file, rootId: "other" } });
  await assert.rejects(f.service.prepareForSend("root", "bad", [fileRef], budget), /identity/);
});

test("immutable active-thread snapshots freeze completed visible entries; refresh gets a new ID and endpoint", async () => {
  const f = await fixture();
  const snapshot = await f.service.captureThread("root", "source", budget);
  assert.equal(snapshot.through, "a1");
  const original = await f.storage.blobs.get(snapshot.content);
  assert.match(original, /visible question/);
  assert.match(original, /visible answer/);
  assert.doesNotMatch(original, /SECRET|unfinished|hidden/);
  f.entries.push({ entryId: "a2", role: "assistant", completed: true, visible: true, blocks: [{ kind: "text", text: "later answer" }] });
  const refreshed = await f.service.captureThread("root", "source", budget);
  assert.notEqual(refreshed.id, snapshot.id);
  assert.equal(refreshed.through, "a2");
  assert.match(await f.storage.blobs.get(refreshed.content), /later answer/);
  assert.equal(await f.storage.blobs.get(snapshot.content), original);
  assert.deepEqual(await f.service.readAuthorizedSnapshot("root", snapshot.id, budget), snapshot);
  assert.equal(f.calls.reads, 0, "thread capture never reopens original attachments");
  await assert.rejects(f.service.captureThread("root", "source", budget, "partial"), /completed/);
});

test("sparse native history blocks direct and stored attachment access before transcript reads", async () => {
  let sparse = false, policyChecks = 0, transcriptReads = 0;
  const transcripts = createTranscriptIndex({
    source: {
      async listThreads() { return []; },
      async readEntries() { transcriptReads++; return [{ entryId: "u1", role: "user" as const, completed: true, visible: true, blocks: [{ kind: "text" as const, text: "source" }] }]; },
      async preflightRead() { if (sparse) throw new UnreadableThreadError("Native root history attachments are unavailable for sparse live copies."); },
    },
    async canRead() { policyChecks++; return true; },
  });
  const f = await fixture({ transcripts });
  const snapshot = await f.service.captureThread("root", "source", budget);
  const readsBefore = transcriptReads, checksBefore = policyChecks;
  sparse = true;
  await assert.rejects(f.service.captureThread("root", "source", budget), /sparse live copies/);
  await assert.rejects(f.service.readAuthorizedSnapshot("root", snapshot.id, budget), /sparse live copies/);
  assert.equal(transcriptReads, readsBefore, "neither direct recapture nor old snapshot reads the transcript");
  assert.equal(policyChecks, checksBefore, "metadata-only sparse gate runs before policy authorization");
});

test("snapshot source and receiving access are rechecked on read, send and refresh", async () => {
  const f = await fixture();
  const snapshot = await f.service.captureThread("root", "source", budget, "u1");
  const reference: DraftReference = { kind: "thread", snapshotId: snapshot.id };
  await f.service.prepareForSend("root", "snapshot-send", [reference], budget);
  f.flags.sourceAllowed = false;
  await assert.rejects(f.service.readAuthorizedSnapshot("root", snapshot.id, budget), /readable/);
  await assert.rejects(f.service.prepareForSend("root", "snapshot-send", [reference], budget), /readable/);
  await assert.rejects(f.service.captureThread("root", "source", budget), /readable/);
  f.flags.sourceAllowed = true;
  f.flags.destinationAllowed = false;
  await assert.rejects(f.service.readAuthorizedSnapshot("root", snapshot.id, budget), /Destination/);
  await assert.rejects(f.service.prepareForSend("root", "snapshot-send", [reference], budget), /Destination/);
});

test("snapshot bytes and tokens are bounded, UTF-8 safe and marked truncated without mutating the snapshot", async () => {
  const f = await fixture({ tokens: { estimated: false, count: (text) => Buffer.byteLength(text) * 2 } });
  f.entries[0] = { entryId: "u1", role: "user", completed: true, visible: true, blocks: [{ kind: "text", text: "😀".repeat(100) }] };
  const snapshot = await f.service.captureThread("root", "source", { maxBytes: 100, maxTokens: 140 }, "u1");
  const text = await f.storage.blobs.get(snapshot.content);
  assert.equal(snapshot.truncated, true);
  assert.ok(Buffer.byteLength(text) <= 70);
  assert.match(text, /\[truncated\]$/);
  assert.equal(text.includes("�"), false);
  await assert.rejects(f.service.readAuthorizedSnapshot("root", snapshot.id, { maxBytes: 1 }), /Immutable/);
  assert.equal(await f.storage.blobs.get(snapshot.content), text);
});

test("aggregate attachment budget includes envelopes/provenance and marks partial or omitted blocks", async () => {
  const f = await fixture({ tokens: { estimated: false, count: (text) => Buffer.byteLength(text) * 2 } });
  f.flags.text = "😀abcdefgh".repeat(1000);
  const references = [fileRef, { ...fileRef, range: { startLine: 1 } }];
  const small = { maxBytes: 1800, maxTokens: 1500 };
  const prepared = await f.service.prepareForSend("root", "budget", references, small);
  const text = renderAttachmentContext(prepared.blocks);
  assert.ok(Buffer.byteLength(text) <= 750);
  assert.ok(prepared.blocks.some((block) => block.truncated));
  assert.ok(prepared.visibleReferences.some((reference) => reference.includes("omitted")));
  assert.equal(text.includes("�"), false);
  const zero = await f.service.prepareForSend("root", "zero", references, { maxBytes: 0, maxTokens: 0 });
  assert.equal(zero.blocks.length, 0);
  assert.equal(zero.visibleReferences.length, 2);
});

test("prepare ledger is stable across repeated concurrent sends, acknowledgements and restart", async () => {
  const f = await fixture();
  const [first, second] = await Promise.all([
    f.service.prepareForSend("root", "stable", [fileRef], budget),
    f.service.prepareForSend("root", "stable", [fileRef], budget),
  ]);
  assert.deepEqual(first, second);
  assert.equal(f.storage.saves(), 1);
  await f.service.acknowledgeSend("root", "stable", "actual-pi-entry-42");
  await f.service.acknowledgeSend("root", "stable", "actual-pi-entry-42");
  assert.equal(f.storage.saves(), 2);
  await assert.rejects(f.service.acknowledgeSend("root", "stable", "different-pi-entry"), /another Pi entry/);
  await assert.rejects(f.service.prepareForSend("root", "stable", [], budget), /reused/);
  await f.service.close();
  const restarted = await createAttachmentService(f.options);
  assert.deepEqual(await restarted.prepareForSend("root", "stable", [fileRef], budget), first);
  await restarted.acknowledgeSend("root", "stable", "actual-pi-entry-42");
  await assert.rejects(restarted.acknowledgeSend("root", "unknown", "pi-entry"), /unprepared/);
  f.flags.text = "updated file";
  await assert.rejects(restarted.prepareForSend("root", "stable", [fileRef], budget), /source changed/);
});

test("prepared return values cannot mutate stored context, and failed commits never publish ledger state", async () => {
  const f = await fixture();
  f.storage.failSave(true);
  await assert.rejects(f.service.prepareForSend("root", "retry", [fileRef], budget), /persistence failure/);
  await assert.rejects(f.service.acknowledgeSend("root", "retry", "pi"), /unprepared/);
  f.storage.failSave(false);
  const first = await f.service.prepareForSend("root", "retry", [fileRef], budget);
  Object.assign(first.blocks[0]!, { text: "tampered" });
  const second = await f.service.prepareForSend("root", "retry", [fileRef], budget);
  assert.notEqual(second.blocks[0]!.text, "tampered");
  const controller = new AbortController(); controller.abort();
  await assert.rejects(f.service.prepareForSend("root", "cancelled", [fileRef], budget, { signal: controller.signal }), /abort/i);
});

test("generated maps recheck owner, source, working copy/revision and policy, including ledger retries", async () => {
  const f = await fixture();
  const generated = await f.generated();
  const ref: DraftReference = { kind: "generated", attachmentId: generated.id };
  const first = await f.service.prepareForSend("root", "map", [ref], budget);
  assert.match(first.blocks[0]!.text, /safe/);
  assert.match(first.blocks[0]!.provenance, /repository-map.*copy root-copy.*copy-1/);
  f.flags.generatedAllowed = false;
  await assert.rejects(f.service.prepareForSend("root", "map", [ref], budget), /source access revoked/);
  await assert.rejects(f.service.prepareForSend("root", "map-partial", [ref], budget, { skipUnavailable: true }), /source access revoked/);
  f.flags.generatedAllowed = true;
  f.flags.policy = "policy-2";
  await assert.rejects(f.service.prepareForSend("root", "map", [ref], budget), /policy changed/);
  f.flags.policy = "policy-1";
  f.flags.revision = "copy-2";
  await assert.rejects(f.service.prepareForSend("root", "map", [ref], budget), /working copy changed/);
  f.flags.revision = "copy-1";
  f.flags.copyId = "sibling-copy";
  await assert.rejects(f.service.prepareForSend("root", "map", [ref], budget), /working copy changed/);
  await assert.rejects(f.service.storeGenerated({ ...generated, ownerId: "other" }), /Destination/);
});

test("durable generated draft queue is scoped, removable, deduplicated and consumed only after actual acknowledgement", async () => {
  const f = await fixture();
  const generated = await f.generated();
  const ref: DraftReference = { kind: "generated", attachmentId: generated.id };
  const queued = await f.service.queueDraftReference("root", ref);
  assert.deepEqual(await f.service.queueDraftReference("root", ref), queued);
  assert.equal((await f.service.draftReferences("root")).length, 1);
  await f.service.prepareForSend("root", "queued", [ref], budget);
  await assert.rejects(f.service.consumeDraftReferences("root", "queued", [queued.id]), /acknowledged/);
  await f.service.close();
  const restarted = await createAttachmentService(f.options);
  assert.deepEqual(await restarted.draftReferences("root"), [queued]);
  await restarted.acknowledgeSend("root", "queued", "native-entry");
  await restarted.consumeDraftReferences("root", "queued", [queued.id]);
  await restarted.consumeDraftReferences("root", "queued", [queued.id]);
  assert.deepEqual(await restarted.draftReferences("root"), []);
  const second = await restarted.queueDraftReference("root", ref);
  await restarted.removeDraftReference("root", second.id);
  assert.deepEqual(await restarted.draftReferences("root"), []);
});

test("queue revocation prevents pending generated context from escaping on the next send", async () => {
  const f = await fixture();
  const generated = await f.generated();
  const queued = await f.service.queueDraftReference("root", { kind: "generated", attachmentId: generated.id });
  f.flags.generatedAllowed = false;
  await assert.rejects(f.service.prepareForSend("root", "revoked", [queued.reference], budget), /source access revoked/);
  assert.equal((await f.service.draftReferences("root")).length, 1);
});

test("generated policyRevision is separately validated, persisted, and bound without replacing copy revision", async () => {
  const f = await fixture();
  const attachment = await f.service.storeGenerated({
    ownerId: "root", title: "Fetched page", text: "captured text",
    source: { producer: "context-fetch", copyId: "root-copy", revision: "copy-1", policyRevision: "policy-1" },
  });
  assert.equal(attachment.source.revision, "copy-1");
  assert.equal(attachment.source.policyRevision, "policy-1");
  const persisted = f.storage.metadata() as { generated: Array<{ attachment: { source: { revision?: string; policyRevision?: string } } }> };
  assert.equal(persisted.generated[0]!.attachment.source.revision, "copy-1");
  assert.equal(persisted.generated[0]!.attachment.source.policyRevision, "policy-1");
  const ref: DraftReference = { kind: "generated", attachmentId: attachment.id };
  assert.equal((await f.service.prepareForSend("root", "fetch-policy", [ref], budget)).blocks[0]!.text, "captured text");
  f.flags.policy = "policy-2";
  const revoked = await f.service.prepareForSend("root", "fetch-policy", [ref], budget, { skipUnavailable: true });
  assert.deepEqual(revoked.skipped, [0]);
  assert.equal(revoked.blocks.length, 0);
  await assert.rejects(f.service.storeGenerated({
    ownerId: "root", title: "invalid", text: "body", source: { producer: "context-fetch", policyRevision: "" },
  }), /source revisions/);
});

test("private blob failures and untyped callback errors are never skipped as source unavailability", async () => {
  const f = await fixture();
  const snapshot = await f.service.captureThread("root", "source", budget);
  f.storage.contents.delete(snapshot.content.id);
  await assert.rejects(f.service.prepareForSend("root", "missing-private-blob", [{ kind: "thread", snapshotId: snapshot.id }], budget, { skipUnavailable: true }), /Missing blob/);
});

test("typed thread access revocation can be skipped while other transcript failures remain strict", async () => {
  const f = await fixture();
  const snapshot = await f.service.captureThread("root", "source", budget);
  const reference: DraftReference = { kind: "thread", snapshotId: snapshot.id };
  f.flags.sourceAllowed = false;
  const prepared = await f.service.prepareForSend("root", "revoked-thread", [reference], budget, { skipUnavailable: true });
  assert.deepEqual(prepared.skipped, [0]);
  assert.equal(prepared.blocks.length, 0);
  await assert.rejects(f.service.prepareForSend("root", "strict-thread", [reference], budget), /not readable/);
});

test("typed working-copy absence skips only that reference across files, directories, and generated sources", async () => {
  const f = await fixture();
  const generated = await f.generated();
  const snapshot = await f.service.captureThread("root", "source", budget);
  const directoryWorkspace = f.workspace as typeof f.workspace & {
    validateReadableDirectory: (receivingId: string, identity: typeof file, copyId: string) => Promise<void>;
  };
  directoryWorkspace.validateReadableDirectory = async () => {};
  const original = f.workspace.currentWorkingCopy.bind(f.workspace);
  let calls = 0;
  let throwDatabase = false;
  f.workspace.currentWorkingCopy = async (receivingId) => {
    calls++;
    if (calls <= 3) throw new WorkingCopyNotFoundError("copy vanished");
    if (throwDatabase) throw new Error("database failure");
    return original(receivingId);
  };
  const refs: DraftReference[] = [
    fileRef,
    { kind: "directory", file: { ...file, path: "src" }, copyId: "root-copy" },
    { kind: "generated", attachmentId: generated.id },
    { kind: "thread", snapshotId: snapshot.id },
  ];
  const partial = await f.service.prepareForSend("root", "missing-working-copies", refs, budget, { skipUnavailable: true });
  assert.deepEqual(partial.skipped, [0, 1, 2]);
  assert.equal(partial.blocks.length, 1);
  assert.equal(partial.blocks[0]!.reference.kind, "thread");
  throwDatabase = true;
  await assert.rejects(f.service.prepareForSend("root", "other-current-copy-error", [fileRef], budget, { skipUnavailable: true }), /database failure/);
});

test("directory references are path-only and skills never inject skill bodies", async () => {
  const f = await fixture({ requireSkillReadable: async (_receivingId, name) => { assert.equal(name, "release-notes"); } });
  const directoryWorkspace = f.workspace as typeof f.workspace & {
    validateReadableDirectory: (receivingId: string, identity: typeof file, copyId: string) => Promise<void>;
  };
  directoryWorkspace.validateReadableDirectory = async (_receivingId, identity, copyId) => {
    assert.equal(identity.path, "src");
    assert.equal(copyId, "root-copy");
  };
  const refs: DraftReference[] = [
    { kind: "directory", file: { ...file, path: "src" }, copyId: "root-copy" },
    { kind: "skill", name: "release-notes" },
  ];
  const prepared = await f.service.prepareForSend("root", "path-only", refs, budget);
  assert.equal(prepared.blocks[0]!.text, "src");
  assert.equal(prepared.blocks[1]!.text, "");
  assert.match(prepared.blocks[1]!.provenance, /release-notes/);
  assert.equal(f.calls.reads, 0);
  const withoutValidator = await fixture();
  await assert.rejects(withoutValidator.service.prepareForSend("root", "no-skill-validator", [{ kind: "skill", name: "missing" }], budget), /Skill inventory/);
});

test("skipUnavailable preserves valid references, records indices, and replay omits revoked sources", async () => {
  const f = await fixture();
  const denied: DraftReference = { ...fileRef, file: { ...file, path: "src/denied.ts" } };
  const valid: DraftReference = { ...fileRef, file: { ...file, path: "src/valid.ts" } };
  const stable: DraftReference = { ...fileRef, file: { ...file, path: "src/stable.ts" } };
  const deniedPaths = new Set([denied.file.path]);
  const readPaths: string[] = [];
  let validChanged = false;
  f.workspace.readAllowedFile = async (_agent, identity, _options) => {
    readPaths.push(identity.path);
    if (deniedPaths.has(identity.path)) throw new WorkspacePermissionError("permission denied");
    const changed = identity.path === valid.file.path && validChanged;
    return { file: identity, copyId: "root-copy", fingerprint: changed ? "changed" : "still-valid", sizeBytes: 4, text: changed ? "new body" : "okay", truncated: false };
  };
  const refs = [denied, valid, stable];
  const prepared = await f.service.prepareForSend("root", "partial", refs, budget, { skipUnavailable: true });
  assert.deepEqual(prepared.skipped, [0]);
  assert.equal(prepared.blocks.length, 2);
  assert.deepEqual(prepared.blocks.map((block) => block.reference), [valid, stable]);
  assert.equal(prepared.blocks[0]!.text, "okay");
  assert.match(prepared.visibleReferences[0]!, /unavailable/);
  readPaths.length = 0;
  const firstReplay = await f.service.prepareForSend("root", "partial", refs, budget, { skipUnavailable: true });
  assert.deepEqual(firstReplay.skipped, [0]);
  assert.deepEqual(firstReplay.blocks.map((block) => block.reference), [valid, stable]);
  assert.equal(readPaths.includes(denied.file.path), false, "previously omitted source must not be re-resolved");
  validChanged = true;
  const replay = await f.service.prepareForSend("root", "partial", refs, budget, { skipUnavailable: true });
  assert.deepEqual(replay.skipped, [0, 1]);
  assert.deepEqual(replay.blocks.map((block) => block.reference), [stable]);
  assert.equal(replay.blocks[0]!.text, "okay");
  await f.service.prepareForSend("root", "strict-default", refs, budget).then(() => assert.fail("strict default must reject"), (error) => assert.match(String(error), /permission denied/));
});

test("corrupt durable schema or blobs fail closed", async () => {
  const f = await fixture();
  const snapshot = await f.service.captureThread("root", "source", budget);
  f.storage.contents.set(snapshot.content.id, "changed behind the store");
  await assert.rejects(f.service.readAuthorizedSnapshot("root", snapshot.id, budget), /integrity/);
  f.storage.replaceMetadata({ version: 99, snapshots: [], generated: [], sends: [] });
  await assert.rejects(createAttachmentService(f.options), /schema/);
});

test("file/directory references bind copy identity without a full working-copy scan; content changes are still detected per read", async () => {
  const f = await fixture();
  let scans = 0, metadata = 0;
  const scan = f.workspace.currentWorkingCopy;
  f.workspace.currentWorkingCopy = async (id) => { scans++; return scan(id); };
  (f.workspace as { currentWorkingCopyMetadata?: unknown }).currentWorkingCopyMetadata = async (id: string) => { metadata++; const { revision: _r, ...copy } = await scan(id); return copy; };
  const first = await f.service.prepareForSend("root", "send-1", [fileRef], budget);
  assert.equal(scans, 0);
  assert.equal(metadata, 1);
  f.flags.text = "changed on disk\n";
  await assert.rejects(f.service.prepareForSend("root", "send-1", [fileRef], budget), /changed/);
  const second = await f.service.prepareForSend("root", "send-1b", [fileRef], budget);
  assert.notEqual(second.blocks[0]?.text, first.blocks[0]?.text);
  assert.equal(second.blocks[0]?.text, "changed on disk\n");
  f.flags.copyId = "sibling";
  await assert.rejects(f.service.prepareForSend("root", "send-2", [fileRef], budget), /copy/);
  assert.equal(scans, 0);
});
