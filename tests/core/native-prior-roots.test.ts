import assert from "node:assert/strict";
import fs from "node:fs";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { captureNativeAuthority, createNativeTranscriptSource, nativeAssistantRecorder, NATIVE_VISIBLE_ASSISTANT } from "../../core/pi/native-history.ts";
import { isPriorNativeRoot, nativeRootIdFor, priorRootManager, readPriorRootFile } from "../../core/pi/native-prior-roots.ts";
import { createAttachmentService, renderAttachmentContext } from "../../core/attachments/service.ts";
import type { DraftReference, PreparedAttachments, ThreadSnapshot } from "../../core/attachments/index.ts";
import { fingerprintJson } from "../../core/policy/bindings.ts";
import type { AgentRecord, SessionSupervisor } from "../../core/sessions/index.ts";
import type { PolicySnapshot } from "../../core/policy/index.ts";
import type { BlobReference, FileIdentity } from "../../core/types.ts";
import type { PolicyRevisionFence } from "../../core/policy/index.ts";
import { WorkspacePermissionError } from "../../core/workspace/paths.ts";
import { createTranscriptIndex, isUnreadableThreadError } from "../../core/sessions/transcripts.ts";
import { memoryStorage } from "../extensions/context-attachments/fixtures.ts";
import { testScope } from "../helpers/runtime.ts";

const fileA: FileIdentity = { workspaceId: "project", rootId: "project", path: "a.ts" };
const fileB: FileIdentity = { workspaceId: "project", rootId: "project", path: "b.ts" };
const all = [{ rootId: "project", relativePrefix: "", effect: "allow" as const }];
function policyFor(agentId: string, revision: string, read: PolicySnapshot["read"] = all): PolicySnapshot {
  return { schemaVersion: 1, agentId, revision, profileId: "p", toolIds: ["thread-read"], read, write: [], command: "deny", commandNetwork: "off" };
}

async function setup(receiptRead: PolicySnapshot["read"] = all) {
  await mkdir(join(process.cwd(), ".test-tmp"), { recursive: true });
  const project = await realpath(await mkdtemp(join(process.cwd(), ".test-tmp", "prior-roots-")));
  const sessionsDir = join(project, "sessions"); await mkdir(sessionsDir, { mode: 0o755 });
  const current = join(sessionsDir, "current.jsonl");
  await writeFile(current, `${JSON.stringify({ type: "session", version: 3, id: "current", timestamp: new Date().toISOString(), cwd: project })}\n`, { mode: 0o644 });
  const priorId = "prior-session", priorFile = join(sessionsDir, "prior.jsonl"), priorRoot = nativeRootIdFor(priorId);
  const manager = SessionManager.inMemory(project);
  manager.appendMessage({ role: "user", content: "RAW_USER_TEXT", timestamp: 1 });
  const message = { role: "assistant", content: [{ type: "text", text: "receipted answer" }], api: "x", provider: "x", model: "x", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 2 } as const;
  const entryId = manager.appendMessage(message as never);
  manager.appendMessage({ ...message, content: [{ type: "text", text: "UNRECEIPTED" }] } as never);
  manager.appendCustomEntry(NATIVE_VISIBLE_ASSISTANT, { sessionId: priorId, entryId, messageHash: fingerprintJson(message), authority: { policy: policyFor(priorRoot, "old", receiptRead), copyId: "prior-copy", files: [fileA] } });
  const header = { type: "session", version: 3, id: priorId, timestamp: new Date().toISOString(), cwd: project };
  const contents = [header, ...manager.getEntries()].map(item => JSON.stringify(item)).join("\n") + "\n";
  // Pi 1.6.0's own default under umask 022.
  await writeFile(priorFile, contents, { mode: 0o644 }); await chmod(priorFile, 0o644);
  const currentRoot = nativeRootIdFor("current");
  const agent = (id: string, session: { id: string; file: string }, copy: string, revision: string): AgentRecord => ({ id, level: 1, task: "Native Pi session", model: { provider: "x", id: "y" }, workspaceId: "project", workingCopyId: copy, session, profileId: "p", policyRevision: revision, status: "idle", updatedAt: "2025-01-01T00:00:00.000Z" } as AgentRecord);
  const agents: AgentRecord[] = [agent(currentRoot, { id: "current", file: current }, "current-copy", "rc"), agent(priorRoot, { id: priorId, file: priorFile }, "prior-copy", "rp")];
  const state = {
    policies: new Map([[currentRoot, policyFor(currentRoot, "rc")], [priorRoot, policyFor(priorRoot, "rp")], ["child", policyFor("child", "ch")]]),
    copies: new Map<string, { id: string; agentId: string; workspaceId: string; revision: string } | undefined>([[currentRoot, { id: "current-copy", agentId: currentRoot, workspaceId: "project", revision: "c1" }], [priorRoot, { id: "prior-copy", agentId: priorRoot, workspaceId: "project", revision: "p1" }]]),
    readable: new Map([[currentRoot, [fileA, fileB]], [priorRoot, [fileA]]]),
    onList: undefined as undefined | ((id: string) => void | Promise<void>),

    sparse: new Set<string>(),
    enumerations: 0,
    includeChild: false,
  };
  const child = { ...agent("child", { id: "child-session", file: join(sessionsDir, "child.jsonl") }, "child-copy", "ch"), level: 2 } as AgentRecord;
  const sessions = { async requireAgent(id: string) { const found = [...agents, child].find(item => item.id === id); if (!found) throw new Error("missing"); return structuredClone(found); }, async listAgents(root: string) { return [...agents.filter(item => item.id === root), ...(state.includeChild ? [child] : [])]; } } as unknown as SessionSupervisor;
  const runtime = {
    policy: { async effective(id: string) { const value = state.policies.get(id); if (!value) throw new Error("No policy installed"); return structuredClone(value); } },
    workspace: {
      async currentWorkingCopy(id: string) { const copy = state.copies.get(id); if (!copy) throw new Error("Working copy not found"); return structuredClone(copy); },
      async currentWorkingCopyMetadata(id: string) { const copy = state.copies.get(id); if (!copy) throw new Error("Working copy not found"); return { ...structuredClone(copy), ...(state.sparse.has(id) ? { liveBacking: "sparse-v1" as const } : {}) }; },
      async listReadableFiles(id: string) { state.enumerations++; const listed = (state.readable.get(id) ?? []).map(file => ({ file })); await state.onList?.(id); return listed; },
    },
  };
  const context = { project, currentRootId: currentRoot, currentSessionFile: current };
  const sessionManager = { getSessionId: () => "current", getSessionFile: () => current };
  const host = { binding: { id: "current", rootAgentId: currentRoot, file: current, cwd: project }, signal: new AbortController().signal, context: { sessionManager }, history: { sessionManager: SessionManager.inMemory(project) } };
  const source = createNativeTranscriptSource({ host: host as never, sessions, runtime: () => runtime as never, privateStoreDirectory: join(project, ".harness"), priorRoots: { context, listAgents: async () => structuredClone(agents) } });
  return { project, agents, state, source, context, priorRoot, priorFile, contents, currentRoot, runtime, header, message, entryId, cleanup: () => rm(project, { recursive: true, force: true }) };
}

const budget = { maxBytes: 4096 };
const thread = (snapshot: ThreadSnapshot): DraftReference => ({ kind: "thread", snapshotId: snapshot.id });
function snapshotFixture(fx: Awaited<ReturnType<typeof setup>>) {
  const storage = memoryStorage();
  const transcripts = createTranscriptIndex({ source: fx.source, canRead: async () => true });
  const io: { onBlobRead?: (ref: BlobReference) => void; onBlobWrite?: () => void; onSave?: () => void; onFence?: (expected: readonly PolicyRevisionFence[]) => void } = {};
  const open = () => createAttachmentService({ scope: testScope(), workspace: fx.runtime.workspace as never,
    transcripts, policy: { ...fx.runtime.policy, async withCurrentRevisions(expected, admit) {
      io.onFence?.(expected);
      if (expected.some(({ agentId, revision }) => fx.state.policies.get(agentId)?.revision !== revision)) throw new Error("Policy revision changed");
      admit();
    } }, async requireDestination() {}, async requireGeneratedReadable() {},
    persistence: { ...storage.persistence, async save(metadata) { await storage.persistence.save(metadata); io.onSave?.(); } },
    blobs: {
      async put(text) { const ref = await storage.blobs.put(text); io.onBlobWrite?.(); return ref; },
      async get(ref) { const body = await storage.blobs.get(ref); io.onBlobRead?.(ref); return body; },
    },
  });
  return { storage, transcripts, io, open };
}

function narrowPrior(fx: Awaited<ReturnType<typeof setup>>) {
  const revision = "narrower-prior";
  fx.agents[1] = { ...fx.agents[1]!, policyRevision: revision };
  fx.state.policies.set(fx.priorRoot, policyFor(fx.priorRoot, revision, [{ rootId: "project", relativePrefix: "a.ts", effect: "allow" }]));
}

test("prior-root snapshots reauthorize captured receipt scope after restart, not just current source scope", async () => {
  const fx = await setup();
  const { transcripts, open } = snapshotFixture(fx);
  const first = await open();
  try {
    const snapshot = await first.captureThread(fx.currentRoot, fx.priorRoot, budget);
    assert.equal(snapshot.through, fx.entryId);
    assert.equal(snapshot.authority?.kind, "native-prior-root-v3");
    assert.deepEqual(snapshot.authority?.contributors, [fx.entryId]);
    const refs = [thread(snapshot)];
    const prepared = await first.prepareForSend(fx.currentRoot, "saved", refs, budget);
    assert.match(prepared.blocks[0]!.text, /receipted answer/u);
    await first.close();
    const reopened = await open();
    try {
      assert.deepEqual(await reopened.readAuthorizedSnapshot(fx.currentRoot, snapshot.id, budget), snapshot);
      assert.deepEqual(await reopened.prepareForSend(fx.currentRoot, "saved", refs, budget), prepared);
      narrowPrior(fx);
      await transcripts.requireReadable(fx.currentRoot, fx.priorRoot); // Current source still fits the receiver.
      await assert.rejects(reopened.captureThread(fx.currentRoot, fx.priorRoot, budget), isUnreadableThreadError);
      await assert.rejects(reopened.readAuthorizedSnapshot(fx.currentRoot, snapshot.id, budget), isUnreadableThreadError);
      for (const sendId of ["saved", "fresh"]) {
        await assert.rejects(reopened.prepareForSend(fx.currentRoot, sendId, refs, budget), isUnreadableThreadError);
        const skipped = await reopened.prepareForSend(fx.currentRoot, sendId, refs, budget, { skipUnavailable: true });
        assert.deepEqual(skipped.blocks, []);
        assert.deepEqual(skipped.skipped, [0]);
      }
    } finally { await reopened.close(); }
  } finally { await first.close(); await fx.cleanup(); }
});

test("appends preserve prior-root snapshots, but a missing earlier receipt cannot replay through an intact endpoint", async () => {
  const fx = await setup();
  const service = await snapshotFixture(fx).open();
  try {
    const before = await service.captureThread(fx.currentRoot, fx.priorRoot, budget);
    const manager = priorRootManager(fx.contents);
    const message = { ...fx.message, content: [{ type: "text", text: "another authorized answer" }] };
    const endpoint = manager.appendMessage(message as never);
    manager.appendCustomEntry(NATIVE_VISIBLE_ASSISTANT, { sessionId: fx.header.id, entryId: endpoint, messageHash: fingerprintJson(message), authority: { policy: policyFor(fx.priorRoot, "old"), copyId: "prior-copy", files: [fileA] } });
    const write = (entries: unknown[]) => writeFile(fx.priorFile, [fx.header, ...entries].map(item => JSON.stringify(item)).join("\n") + "\n");
    await write(manager.getEntries());
    const oldSend = await service.prepareForSend(fx.currentRoot, "before", [thread(before)], budget);
    assert.match(oldSend.blocks[0]!.text, /receipted answer/u);
    assert.doesNotMatch(oldSend.blocks[0]!.text, /another authorized answer/u);
    const after = await service.captureThread(fx.currentRoot, fx.priorRoot, budget);
    assert.equal(after.through, endpoint);
    await write(manager.getEntries().map(entry => entry.type === "custom" && entry.customType === NATIVE_VISIBLE_ASSISTANT && (entry.data as { entryId: string }).entryId === fx.entryId
      ? { ...entry, customType: "missing-receipt" } : entry));
    assert.equal((await service.captureThread(fx.currentRoot, fx.priorRoot, budget)).through, endpoint);
    await assert.rejects(service.readAuthorizedSnapshot(fx.currentRoot, after.id, budget), isUnreadableThreadError);
    await assert.rejects(service.readAuthorizedSnapshot(fx.currentRoot, before.id, budget), isUnreadableThreadError);
  } finally { await service.close(); await fx.cleanup(); }
});

test("snapshot authority follows byte and token truncation, not every receipt through the endpoint", async () => {
  const fx = await setup([{ rootId: "project", relativePrefix: "a.ts", effect: "allow" }]);
  const { storage, open } = snapshotFixture(fx);
  const service = await open();
  try {
    const manager = priorRootManager(fx.contents);
    const message = { ...fx.message, content: [{ type: "text", text: "omitted answer" }] };
    const endpoint = manager.appendMessage(message as never);
    manager.appendCustomEntry(NATIVE_VISIBLE_ASSISTANT, { sessionId: fx.header.id, entryId: endpoint, messageHash: fingerprintJson(message), authority: { policy: policyFor(fx.priorRoot, "old"), copyId: "prior-copy", files: [fileA] } });
    await writeFile(fx.priorFile, [fx.header, ...manager.getEntries()].map(item => JSON.stringify(item)).join("\n") + "\n");
    const full = await service.captureThread(fx.currentRoot, fx.priorRoot, budget);
    const limit = Buffer.byteLength(`assistant (${fx.entryId}):\nreceipted answer\n[truncated]`);
    for (const captureBudget of [{ maxBytes: limit }, { ...budget, maxTokens: limit }]) {
      const clipped = await service.captureThread(fx.currentRoot, fx.priorRoot, captureBudget);
      assert.equal(clipped.through, endpoint);
      assert.equal(clipped.truncated, true);
      assert.deepEqual(clipped.authority?.contributors, [fx.entryId]);
      assert.doesNotMatch(await storage.blobs.get(clipped.content), /omitted answer/u);
      const refs = [thread(clipped)];
      const prepared = await service.prepareForSend(fx.currentRoot, clipped.id, refs, budget);
      narrowPrior(fx);
      assert.deepEqual(await service.prepareForSend(fx.currentRoot, clipped.id, refs, budget), prepared);
      await assert.rejects(service.readAuthorizedSnapshot(fx.currentRoot, full.id, budget), isUnreadableThreadError);
      fx.agents[1] = { ...fx.agents[1]!, policyRevision: "rp" };
      fx.state.policies.set(fx.priorRoot, policyFor(fx.priorRoot, "rp"));
    }
  } finally { await service.close(); await fx.cleanup(); }
});

test("legacy prior-root snapshots are denied before opening JSONL without invalidating legacy child snapshots", async () => {
  const fx = await setup();
  const { storage, open } = snapshotFixture(fx);
  const first = await open();
  const originalOpen = fs.promises.open;
  try {
    const snapshot = await first.captureThread(fx.currentRoot, fx.priorRoot, budget);
    await first.close();
    const metadata = storage.metadata() as { snapshots: ThreadSnapshot[] };
    const { authority: _authority, ...legacy } = snapshot;
    const child = { ...legacy, id: "legacy-child", sourceId: "child", through: "child-entry", content: await storage.blobs.put("ordinary child context") };
    const oldBound = ["native-prior-root-v1", "native-prior-root-v2"].map(kind => ({ ...legacy, id: kind, authority: { ...snapshot.authority, kind } }));
    storage.replaceMetadata({ ...metadata, snapshots: [legacy, ...oldBound, child] });
    fx.state.includeChild = true;
    let priorOpens = 0;
    fs.promises.open = new Proxy(originalOpen, { apply(target, thisArg, args) {
      if (String(args[0]) === fx.priorFile) priorOpens++;
      return Reflect.apply(target, thisArg, args);
    } });
    const reopened = await open();
    try {
      await assert.rejects(reopened.readAuthorizedSnapshot(fx.currentRoot, legacy.id, budget), isUnreadableThreadError);
      for (const old of oldBound) await assert.rejects(reopened.readAuthorizedSnapshot(fx.currentRoot, old.id, budget),
        error => isUnreadableThreadError(error) && error.skipReason === "legacy-prior-root");
      fx.state.sparse.add(fx.currentRoot);
      const refs = [thread(legacy), ...oldBound.map(({ id }) => ({ kind: "thread" as const, snapshotId: id })), thread(child)];
      const result = await reopened.prepareForSend(fx.currentRoot, "legacy", refs, budget, { skipUnavailable: true });
      assert.equal(priorOpens, 0);
      assert.deepEqual(result.skipped, [0, 1, 2]);
      assert.deepEqual(result.blocks.map(block => block.text), ["ordinary child context"]);
      assert.deepEqual(await reopened.readAuthorizedSnapshot(fx.currentRoot, child.id, budget), child);
    } finally { await reopened.close(); }
  } finally { fs.promises.open = originalOpen; await first.close(); await fx.cleanup(); }
});

test("prior-root authority is rechecked after snapshot and stored send blob I/O", async () => {
  for (const operation of ["read", "new send", "replay"] as const) {
    const fx = await setup();
    const { io, open } = snapshotFixture(fx);
    const service = await open();
    try {
      const snapshot = await service.captureThread(fx.currentRoot, fx.priorRoot, budget);
      const refs = [thread(snapshot)];
      if (operation === "replay") await service.prepareForSend(fx.currentRoot, "saved", refs, budget);
      let reads = 0;
      const expectedReads = operation === "new send" ? 2 : 1;
      io.onBlobRead = () => { if (++reads === expectedReads) narrowPrior(fx); };
      if (operation === "read") await assert.rejects(service.readAuthorizedSnapshot(fx.currentRoot, snapshot.id, budget), isUnreadableThreadError);
      else {
        const skipped = await service.prepareForSend(fx.currentRoot, "saved", refs, budget, { skipUnavailable: true });
        assert.deepEqual(skipped.skipped, [0]);
        assert.deepEqual(skipped.blocks, []);
      }
      assert.equal(reads, expectedReads);
    } finally { await service.close(); await fx.cleanup(); }
  }
});

test("mixed legacy replay keeps the exact truncated child without opening an omitted prior-root blob", async () => {
  const fx = await setup();
  const { storage, io, open } = snapshotFixture(fx);
  const service = await open();
  try {
    const prior = await service.captureThread(fx.currentRoot, fx.priorRoot, budget);
    await service.close();
    fx.state.includeChild = true;
    const { authority: _authority, ...base } = prior;
    const child: ThreadSnapshot = { ...base, id: "legacy-child", sourceId: "child", through: "child-entry", content: await storage.blobs.put("child context 🐣".repeat(8)) };
    const metadata = storage.metadata() as { snapshots: ThreadSnapshot[] };
    storage.replaceMetadata({ ...metadata, snapshots: [prior, child] });
    const writer = await open();
    const refs = [thread(prior), thread(child)];
    const full = await writer.prepareForSend(fx.currentRoot, "full", refs, budget);
    const clipAt = Buffer.byteLength(renderAttachmentContext(full.blocks)) - 24;
    const limits = [{ maxBytes: clipAt }, { ...budget, maxTokens: clipAt }];
    const clipped: PreparedAttachments[] = [];
    for (const [index, limit] of limits.entries()) clipped.push(await writer.prepareForSend(fx.currentRoot, `legacy-mixed-${index}`, refs, limit));
    await writer.close();
    const saved = storage.metadata() as { snapshots: ThreadSnapshot[]; sends: { sendId: string; blocks: { content: BlobReference; threadBinding?: string }[] }[] };
    for (const sent of saved.sends) for (const row of sent.blocks) delete row.threadBinding;
    const priorBlobs = new Set([prior.content.id, ...saved.sends.map(send => send.blocks[0]!.content.id)]);
    io.onBlobRead = ref => assert.ok(!priorBlobs.has(ref.id), "never open revoked snapshot or send blocks, even as budget evidence");
    for (const old of [true, false]) {
      storage.replaceMetadata({ ...saved, snapshots: old ? [base, child] : saved.snapshots });
      if (!old) narrowPrior(fx);
      const replay = await open();
      try {
        for (const [index, limit] of limits.entries()) {
          const previous = clipped[index]!.blocks[1]!;
          assert.equal(previous.truncated, true);
          const result = await replay.prepareForSend(fx.currentRoot, `legacy-mixed-${index}`, refs, limit, old ? { skipLegacyPriorRoots: true } : { skipUnavailable: true });
          assert.deepEqual(result.skipped, [0]);
          assert.deepEqual(result.blocks, [previous]);
          assert.deepEqual(result.skipReasons, old ? [{ index: 0, reason: "legacy-prior-root" }] : undefined);
        }
      } finally { await replay.close(); }
    }
    storage.replaceMetadata({ ...saved, snapshots: [{ ...prior, authority: { ...prior.authority, kind: "unknown-format" } }, child] });
    const unknown = await open();
    try {
      await assert.rejects(unknown.prepareForSend(fx.currentRoot, "legacy-mixed-0", refs, limits[0]!, { skipLegacyPriorRoots: true }),
        error => isUnreadableThreadError(error) && error.skipReason === undefined);
    } finally { await unknown.close(); }
    const damaged = structuredClone(saved);
    damaged.snapshots = [base, child];
    const previous = clipped[0]!.blocks[1]!;
    damaged.sends.find(send => send.sendId === "legacy-mixed-0")!.blocks[1]!.content = await storage.blobs.put([...previous.text].slice(0, -1).join(""));
    storage.replaceMetadata(damaged);
    const replay = await open();
    try { await assert.rejects(replay.prepareForSend(fx.currentRoot, "legacy-mixed-0", refs, limits[0]!, { skipLegacyPriorRoots: true }), /truncation integrity failure/u); }
    finally { await replay.close(); }
  } finally { await service.close(); await fx.cleanup(); }
});

test("prepared thread replay rejects a valid but substituted blob and a wrong legacy truncation", async () => {
  const fx = await setup();
  const { storage, open } = snapshotFixture(fx);
  const service = await open();
  try {
    const snapshot = await service.captureThread(fx.currentRoot, fx.priorRoot, budget);
    const refs = [thread(snapshot)];
    const full = await service.prepareForSend(fx.currentRoot, "full", refs, budget);
    const limited = { maxBytes: Buffer.byteLength(renderAttachmentContext(full.blocks)) - 3 };
    const partial = await service.prepareForSend(fx.currentRoot, "partial", refs, limited);
    assert.ok(partial.blocks[0]?.truncated && partial.blocks[0].text);
    await service.close();
    type Row = { content: BlobReference; threadBinding?: string };
    const saved = storage.metadata() as { sends: { sendId: string; blocks: Row[] }[] };
    const foreign = await storage.blobs.put("x".repeat(Buffer.byteLength(partial.blocks[0].text)));
    const shortened = await storage.blobs.put(partial.blocks[0].text.slice(0, -1));
    for (const [replacement, legacy] of [[foreign, false], [shortened, true], [undefined, true]] as const) {
      const metadata = structuredClone(saved);
      const row = metadata.sends.find(send => send.sendId === "partial")!.blocks[0]!;
      if (replacement) row.content = replacement;
      if (legacy) delete row.threadBinding;
      storage.replaceMetadata(metadata);
      const reopened = await open();
      try {
        const replay = reopened.prepareForSend(fx.currentRoot, "partial", refs, limited, { skipUnavailable: true });
        if (replacement) await assert.rejects(replay, /integrity failure/u);
        else assert.deepEqual(await replay, partial);
      } finally { await reopened.close(); }
    }
  } finally { await service.close(); await fx.cleanup(); }
});

test("a late first-send omission is durable and cannot resurrect after restart", async () => {
  const fx = await setup();
  const { storage, io, open } = snapshotFixture(fx);
  const service = await open();
  try {
    const snapshot = await service.captureThread(fx.currentRoot, fx.priorRoot, budget);
    const refs = [thread(snapshot)];
    let hookRuns = 0;
    io.onSave = () => { if (++hookRuns === 1) narrowPrior(fx); };
    const skipped = await service.prepareForSend(fx.currentRoot, "first", refs, budget, { skipUnavailable: true });
    assert.deepEqual(skipped.skipped, [0]);
    const { sends } = storage.metadata() as { sends: { blocks: unknown[]; fingerprints: string[] }[] };
    assert.deepEqual(sends[0]!.blocks, []);
    assert.match(sends[0]!.fingerprints[0]!, /^unavailable:/u);
    await service.close();
    fx.agents[1] = { ...fx.agents[1]!, policyRevision: "rp" };
    fx.state.policies.set(fx.priorRoot, policyFor(fx.priorRoot, "rp"));
    const reopened = await open();
    try {
      assert.deepEqual(await reopened.prepareForSend(fx.currentRoot, "first", refs, budget), skipped);
      assert.equal((await reopened.prepareForSend(fx.currentRoot, "fresh", refs, budget)).blocks.length, 1);
    } finally { await reopened.close(); }
  } finally { await service.close(); await fx.cleanup(); }
});

test("the final aggregate fence protects earlier sources and the receiver", async () => {
  const fx = await setup();
  const { storage, io, open } = snapshotFixture(fx);
  const service = await open();
  try {
    const prior = await service.captureThread(fx.currentRoot, fx.priorRoot, budget);
    await service.close();
    fx.state.includeChild = true;
    const { authority: _authority, ...base } = prior;
    const child: ThreadSnapshot = { ...base, id: "legacy-child", sourceId: "child", through: "child-entry", content: await storage.blobs.put("child context") };
    const metadata = storage.metadata() as { snapshots: ThreadSnapshot[] };
    storage.replaceMetadata({ ...metadata, snapshots: [...metadata.snapshots, child] });
    const reopened = await open();
    try {
      const refs = [thread(child), thread(prior)];
      const prepared = await reopened.prepareForSend(fx.currentRoot, "aggregate", refs, budget);
      assert.deepEqual(prepared.blocks.map(block => block.reference), refs);
      const limited = { maxBytes: Buffer.byteLength(renderAttachmentContext(prepared.blocks)) - 3 };
      let firstSave = true;
      io.onSave = () => { if (firstSave) { firstSave = false; fx.state.policies.delete("child"); } };
      const pruned = await reopened.prepareForSend(fx.currentRoot, "mixed-pruned", refs, limited, { skipUnavailable: true });
      assert.deepEqual(pruned.skipped, [0]);
      assert.equal(pruned.blocks[0]?.truncated, true);
      assert.match(pruned.blocks[0]!.text, /^assistant/u);
      fx.state.policies.set("child", policyFor("child", "ch"));
      delete io.onSave;
      assert.deepEqual(await reopened.prepareForSend(fx.currentRoot, "mixed-pruned", refs, limited), pruned);
      let reads = 0;
      io.onBlobRead = () => { reads++; };
      fx.state.onList = () => { if (reads >= 2) fx.state.policies.set("child", policyFor("child", "changed-child")); };
      const mixed = await reopened.prepareForSend(fx.currentRoot, "aggregate", refs, budget, { skipUnavailable: true });
      assert.deepEqual(mixed.skipped, [0]);
      assert.deepEqual(mixed.blocks.map(block => block.reference), [thread(prior)]);
      fx.state.onList = undefined;
      io.onFence = expected => {
        assert.deepEqual(new Set(expected.map(item => item.agentId)), new Set([fx.currentRoot, fx.priorRoot, "child"]));
        fx.state.policies.set(fx.currentRoot, policyFor(fx.currentRoot, "changed-receiver"));
      };
      const fenced = await reopened.prepareForSend(fx.currentRoot, "aggregate", refs, budget, { skipUnavailable: true });
      assert.deepEqual(fenced.skipped, [0, 1]);
      assert.deepEqual(fenced.blocks, []);
    } finally { await reopened.close(); }
  } finally { await service.close(); await fx.cleanup(); }
});

test("a truncated snapshot still requires the exact noncontributing endpoint receipt", async () => {
  const fx = await setup();
  const service = await snapshotFixture(fx).open();
  try {
    const manager = priorRootManager(fx.contents);
    const endpoint = manager.appendMessage(fx.message as never);
    const receipt = manager.appendCustomEntry(NATIVE_VISIBLE_ASSISTANT, { sessionId: fx.header.id, entryId: endpoint, messageHash: fingerprintJson(fx.message), authority: { policy: policyFor(fx.priorRoot, "old"), copyId: "prior-copy", files: [fileA] } });
    const write = (entries: unknown[]) => writeFile(fx.priorFile, [fx.header, ...entries].map(item => JSON.stringify(item)).join("\n") + "\n");
    await write(manager.getEntries());
    const clipped = await service.captureThread(fx.currentRoot, fx.priorRoot, { maxBytes: 44 });
    assert.equal(clipped.through, endpoint);
    assert.deepEqual(clipped.authority?.contributors, [fx.entryId]);
    await write(manager.getEntries().filter(entry => entry.id !== receipt));
    await assert.rejects(service.readAuthorizedSnapshot(fx.currentRoot, clipped.id, budget), isUnreadableThreadError);
    await write(manager.getEntries().map(entry => entry.id === receipt ? { ...entry, id: "replacement-receipt" } : entry));
    await assert.rejects(service.readAuthorizedSnapshot(fx.currentRoot, clipped.id, budget), isUnreadableThreadError);
  } finally { await service.close(); await fx.cleanup(); }
});

test("malformed, incomplete, and orphaned prior JSONL fail before snapshot blob access", async () => {
  const fx = await setup();
  const { io, open } = snapshotFixture(fx);
  const service = await open();
  try {
    const snapshot = await service.captureThread(fx.currentRoot, fx.priorRoot, budget);
    const corruptMessage = { type: "message", id: "incomplete-message", parentId: fx.entryId, timestamp: fx.header.timestamp, message: { role: "assistant" } };
    const invalid = [fx.contents + "{broken}\n", fx.contents.trimEnd(), fx.contents + JSON.stringify(corruptMessage) + "\n",
      fx.contents + JSON.stringify({ type: "session_info", id: "orphan", parentId: "missing", timestamp: fx.header.timestamp }) + "\n"];
    io.onBlobRead = () => assert.fail("a corrupt prior transcript must not authorize blob access");
    for (const bytes of invalid) {
      await writeFile(fx.priorFile, bytes);
      await assert.rejects(service.readAuthorizedSnapshot(fx.currentRoot, snapshot.id, budget), isUnreadableThreadError);
      await assert.rejects(service.captureThread(fx.currentRoot, fx.priorRoot, budget), isUnreadableThreadError);
    }
  } finally { await service.close(); await fx.cleanup(); }
});

test("capture rejects revocation during blob write or metadata save", async () => {
  for (const hook of ["onBlobWrite", "onSave"] as const) {
    const fx = await setup();
    const { io, open, storage } = snapshotFixture(fx);
    const service = await open();
    try {
      io[hook] = () => narrowPrior(fx);
      await assert.rejects(service.captureThread(fx.currentRoot, fx.priorRoot, budget), isUnreadableThreadError);
      const metadata = storage.metadata() as { snapshots: ThreadSnapshot[] } | undefined;
      if (hook === "onBlobWrite") assert.equal(metadata?.snapshots.length ?? 0, 0);
      else await assert.rejects(service.readAuthorizedSnapshot(fx.currentRoot, metadata!.snapshots[0]!.id, budget), isUnreadableThreadError);
    } finally { await service.close(); await fx.cleanup(); }
  }
});

test("both readable inventories must still contain captured receipt files", async () => {
  for (const side of ["priorRoot", "currentRoot"] as const) {
    const fx = await setup();
    const { io, open } = snapshotFixture(fx);
    const service = await open();
    try {
      const snapshot = await service.captureThread(fx.currentRoot, fx.priorRoot, budget);
      fx.state.readable.set(fx[side], [fileB]);
      io.onBlobRead = () => assert.fail("revoked snapshot must not be opened");
      const skipped = await service.prepareForSend(fx.currentRoot, "save", [thread(snapshot)], budget, { skipUnavailable: true });
      assert.deepEqual(skipped.skipped, [0]);
      assert.deepEqual(skipped.blocks, []);
    } finally { await service.close(); await fx.cleanup(); }
  }
});

test("revocation while reading receipt inventory denies the snapshot before blob access", async () => {
  const fx = await setup();
  const { io, open } = snapshotFixture(fx);
  const service = await open();
  try {
    const snapshot = await service.captureThread(fx.currentRoot, fx.priorRoot, budget);
    fx.state.onList = id => { if (id === fx.currentRoot) narrowPrior(fx); };
    io.onBlobRead = () => assert.fail("revoked snapshot must not be opened");
    await assert.rejects(service.readAuthorizedSnapshot(fx.currentRoot, snapshot.id, budget), isUnreadableThreadError);
  } finally { await service.close(); await fx.cleanup(); }
});

test("sparse live first-turn authority stays metadata-only and does not record replayable assistant history", async () => {
  let enumerations = 0;
  const authority = await captureNativeAuthority({
    policy: { effective: async () => policyFor("root", "r1") },
    workspace: {
      currentWorkingCopyMetadata: async () => ({ id: "sparse-copy", agentId: "root", workspaceId: "project", liveBacking: "sparse-v1" }),
      listReadableFiles: async () => { enumerations++; throw new Error("must not enumerate checkout"); },
    },
  } as never, "root");
  assert.equal(authority, undefined);
  assert.equal(enumerations, 0);
  const host = { binding: { id: "session", rootAgentId: "root", file: "session.jsonl" }, context: {}, history: { appendMetadata() { throw new Error("sparse history must not be receipted"); } } };
  const recorder = nativeAssistantRecorder(host as never);
  recorder.ended({ role: "assistant" }, authority);
  recorder.reconcile({ sessionManager: { getBranch: () => [] } } as never);
});

test("sparse native root suppresses picker and rejects old receipts before readable-file enumeration", async () => {
  const fx = await setup();
  try {
    fx.state.sparse.add(fx.currentRoot);
    let canReadCalls = 0;
    const ordered = createTranscriptIndex({ source: fx.source, canRead: async () => { canReadCalls++; return true; } });
    assert.deepEqual(await ordered.findVisibleThreads(fx.currentRoot, "", 10), []);
    await assert.rejects(ordered.requireReadable(fx.currentRoot, fx.priorRoot), error => isUnreadableThreadError(error) && error instanceof Error && error.message === "Thread is not readable by the receiving agent.");
    assert.equal(canReadCalls, 0, "sparse metadata gate precedes potentially file-backed authorization");
    await assert.rejects(fx.source.readEntries(fx.priorRoot), error => isUnreadableThreadError(error) && error instanceof Error && error.message === "Thread is not readable by the receiving agent.");
    assert.equal(fx.state.enumerations, 0);
    fx.state.sparse.clear();
    fx.state.sparse.add(fx.priorRoot);
    fx.state.includeChild = true;
    assert.deepEqual((await fx.source.listThreads(fx.currentRoot, async () => true)).map(thread => thread.agentId), [fx.currentRoot, "child"]);
    fx.state.sparse.add(fx.currentRoot);
    assert.deepEqual((await fx.source.listThreads(fx.currentRoot, async () => true)).map(thread => thread.agentId), ["child"], "sparse root still exposes managed children");
    await assert.rejects(fx.source.readEntries(fx.priorRoot), error => isUnreadableThreadError(error) && error instanceof Error && error.message === "Thread is not readable by the receiving agent.");
    const childRead = createTranscriptIndex({ source: fx.source, canRead: async () => true });
    await assert.rejects(childRead.requireReadable("child", fx.currentRoot), error => isUnreadableThreadError(error) && error instanceof Error && error.message === "Thread is not readable by the receiving agent.");
    assert.equal(fx.state.enumerations, 0);
    fx.state.sparse.clear();
    assert.deepEqual(await fx.source.readEntries(fx.currentRoot), [], "dense native root history remains readable");
  } finally { await fx.cleanup(); }
});

test("sparse backing state is not disclosed for missing or structurally out-of-scope sources", async () => {
  const fx = await setup();
  try {
    const outsiderId = nativeRootIdFor("outsider");
    fx.agents.push({ id: outsiderId, level: 1, task: "unrelated", workspaceId: "elsewhere", session: { id: "outsider", file: join(fx.project, "outsider.jsonl") } } as AgentRecord);
    fx.state.sparse.add(outsiderId);
    let policyChecks = 0;
    const transcripts = createTranscriptIndex({ source: fx.source, canRead: async () => { policyChecks++; return true; } });
    for (const sourceId of ["missing", outsiderId]) {
      await assert.rejects(transcripts.requireReadable(fx.currentRoot, sourceId), error =>
        isUnreadableThreadError(error) && error instanceof Error && error.message === "Thread is not readable by the receiving agent.");
    }
    assert.equal(policyChecks, 0);
    assert.equal(fx.state.enumerations, 0);
  } finally { await fx.cleanup(); }
});

test("Pi-default 0644 earlier same-workspace sessions list and capture only receipted assistant text", async () => {
  const fx = await setup();
  try {
    assert.deepEqual((await fx.source.listThreads(fx.currentRoot, async () => true)).map(thread => thread.agentId), [fx.currentRoot, fx.priorRoot]);
    const entries = await fx.source.readEntries(fx.priorRoot);
    assert.deepEqual(entries.map(entry => entry.blocks), [[{ kind: "text", text: "receipted answer" }]]);
    assert.ok(!JSON.stringify(entries).includes("RAW_USER_TEXT") && !JSON.stringify(entries).includes("UNRECEIPTED"));
  } finally { await fx.cleanup(); }
});

test("narrow earlier source remains authorized for a broader receiver", async () => {
  const fx = await setup();
  try {
    fx.state.policies.set(fx.priorRoot, policyFor(fx.priorRoot, "rp", [{ rootId: "project", relativePrefix: "a.ts", effect: "allow" }]));
    await fx.source.authorizeRead!(fx.currentRoot, fx.priorRoot);
  } finally { await fx.cleanup(); }
});

test("receiver or source narrowing withholds history (scope and readable file set)", async () => {
  for (const narrow of [
    (fx: Awaited<ReturnType<typeof setup>>) => fx.state.policies.set(fx.currentRoot, policyFor(fx.currentRoot, "rc", [{ rootId: "project", relativePrefix: "docs", effect: "allow" }])),
    (fx: Awaited<ReturnType<typeof setup>>) => fx.state.policies.set(fx.priorRoot, policyFor(fx.priorRoot, "rp", [{ rootId: "project", relativePrefix: "docs", effect: "allow" }])),
    (fx: Awaited<ReturnType<typeof setup>>) => fx.state.readable.set(fx.currentRoot, [fileB]),
    (fx: Awaited<ReturnType<typeof setup>>) => fx.state.readable.set(fx.priorRoot, [fileB]),
  ]) {
    const fx = await setup();
    try { narrow(fx); await assert.rejects(fx.source.readEntries(fx.priorRoot), WorkspacePermissionError); }
    finally { await fx.cleanup(); }
  }
});

test("record, copy and policy must still match both sides; missing source state is unavailable", async () => {
  const cases: ((fx: Awaited<ReturnType<typeof setup>>) => unknown)[] = [
    fx => fx.state.copies.set(fx.priorRoot, undefined),
    fx => fx.state.policies.delete(fx.priorRoot),
    fx => fx.state.copies.set(fx.priorRoot, { id: "replacement", agentId: fx.priorRoot, workspaceId: "project", revision: "p1" }),
    fx => fx.state.copies.set(fx.currentRoot, { id: "current-copy", agentId: fx.currentRoot, workspaceId: "elsewhere", revision: "c1" }),
    fx => fx.state.policies.set(fx.priorRoot, policyFor(fx.priorRoot, "superseded")),
    fx => fx.state.policies.set(fx.currentRoot, policyFor(fx.currentRoot, "superseded")),
    fx => unlink(fx.priorFile),
    fx => chmod(fx.priorFile, 0o000),
  ];
  for (const change of cases) {
    const fx = await setup();
    try { await change(fx); await assert.rejects(fx.source.readEntries(fx.priorRoot), error => error instanceof WorkspacePermissionError || isUnreadableThreadError(error)); }
    finally { await chmod(fx.priorFile, 0o644).catch(() => {}); await fx.cleanup(); }
  }
});

test("policy revoked while a real prior transcript open is paused fails closed", async () => {
  const fx = await setup();
  const originalOpen = fs.promises.open;
  let opened!: () => void, release!: () => void;
  const openedPromise = new Promise<void>(resolve => { opened = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  fs.promises.open = new Proxy(originalOpen, { apply(target, thisArg, args) {
    return (async () => {
      const handle = await Reflect.apply(target, thisArg, args);
      if (String(args[0]) === fx.priorFile) { opened(); await held; }
      return handle;
    })();
  } });
  try {
    const transcripts = createTranscriptIndex({ source: fx.source, canRead: async () => true });
    const reading = transcripts.requireReadable(fx.currentRoot, fx.priorRoot);
    await openedPromise;
    const current = fx.state.policies.get(fx.currentRoot)!;
    fx.state.policies.set(fx.currentRoot, { ...current, toolIds: [] });
    release();
    await assert.rejects(reading, error => isUnreadableThreadError(error) && error instanceof Error && error.message === "Thread is not readable by the receiving agent.");
  } finally {
    release();
    fs.promises.open = originalOpen;
    await fx.cleanup();
  }
});

test("prior roots require bound provenance; foreign worktrees/clones are never eligible", async () => {
  const fx = await setup();
  try {
    const prior = fx.agents[1]!;
    assert.equal(isPriorNativeRoot({ ...prior, id: "forged" }, fx.context, "project"), false);
    assert.equal(isPriorNativeRoot({ ...prior, session: { ...prior.session, file: "/elsewhere/other-worktree/prior.jsonl" } }, fx.context, "project"), false);
    assert.equal(isPriorNativeRoot(prior, fx.context, "other-workspace"), false);
    assert.equal(isPriorNativeRoot(prior, { ...fx.context, currentRootId: prior.id }, "project"), false);
    await assert.rejects(readPriorRootFile(prior, { ...fx.context, project: "/other/clone" }), WorkspacePermissionError);
    await assert.rejects(readPriorRootFile(prior, fx.context, 16), WorkspacePermissionError);
    // Integrity: group/other-writable files or directories are refused.
    await chmod(fx.priorFile, 0o664);
    await assert.rejects(readPriorRootFile(prior, fx.context), WorkspacePermissionError);
    await chmod(fx.priorFile, 0o644);
    await chmod(join(fx.project, "sessions"), 0o777);
    await assert.rejects(readPriorRootFile(prior, fx.context), WorkspacePermissionError);
    await chmod(join(fx.project, "sessions"), 0o755);
    const link = join(fx.project, "sessions", "link.jsonl"); await symlink(fx.priorFile, link);
    await assert.rejects(readPriorRootFile({ ...prior, session: { ...prior.session, file: link } }, fx.context), WorkspacePermissionError);
    await writeFile(fx.priorFile, "{\"type\":\"session\",\"id\":\"wrong\"}\n");
    assert.deepEqual((await fx.source.listThreads(fx.currentRoot, async () => true)).map(thread => thread.agentId), [fx.currentRoot]);
    await assert.rejects(fx.source.readEntries(fx.priorRoot), WorkspacePermissionError);
  } finally { await fx.cleanup(); }
});
