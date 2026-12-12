import assert from "node:assert/strict";
import { createKeyedLock } from "../../../core/locks.ts";
import type { HarnessRuntime } from "../../../core/runtime/index.ts";
import type { AgentRecord } from "../../../core/sessions/index.ts";
import type { FileIdentity } from "../../../core/types.ts";
import type {
  ChangeSelection, FileImage, Proposal, ProposedChange, PublishPlan, PublishTransaction, WorkingCopy,
} from "../../../core/workspace/index.ts";
import type { EditReviewPorts } from "../../../extensions/edit-review/index.ts";
import { testAgent, testPolicy, testRuntime } from "../../helpers/runtime.ts";

/** Incomplete doubles fail closed, including accidental new dependencies. */
export function stub<T extends object>(methods: Partial<T>, name = "fixture"): T {
  return new Proxy(methods as T, {
    get(target, key, receiver) {
      if (Reflect.has(target, key)) return Reflect.get(target, key, receiver);
      throw new Error(`Unconfigured ${name}.${String(key)}`);
    },
  });
}
export function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
export function file(path: string, rootId = "main"): FileIdentity { return { workspaceId: "workspace", rootId, path }; }
export function image(path: string, body: string | null, rootId = "main"): FileImage {
  return body === null ? { file: file(path, rootId), version: { kind: "absent" }, content: null } : {
    file: file(path, rootId), version: { kind: "file", mode: 0o644, sha256: `hash:${body}`, sizeBytes: body.length },
    content: { id: `blob:${body}`, sha256: `hash:${body}`, sizeBytes: body.length },
  };
}
export function textChange(id = "text", path = "a.txt"): ProposedChange {
  return {
    id, kind: "modify", binary: false, before: [image(path, "one\nkeep\nthree\n")], after: [image(path, "ONE\nkeep\nTHREE\n")],
    hunks: [
      { id: `${id}-h1`, oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, patch: "@@ -1 +1 @@\n-one\n+ONE" },
      { id: `${id}-h2`, oldStart: 3, oldLines: 1, newStart: 3, newLines: 1, patch: "@@ -3 +3 @@\n-three\n+THREE" },
    ],
  };
}
export function changes(): readonly ProposedChange[] {
  return [textChange(),
    { id: "binary", kind: "modify", binary: true, before: [image("data.bin", "\0a")], after: [image("data.bin", "\0b")], hunks: [] },
    { id: "rename", kind: "rename", binary: false,
      before: [image("old.txt", "same"), image("new.txt", null)], after: [image("old.txt", null), image("new.txt", "same")], hunks: [] },
    { id: "add", kind: "add", binary: false, before: [image("new-file", null)], after: [image("new-file", "new")], hunks: [] },
    { id: "delete", kind: "delete", binary: false, before: [image("gone", "old")], after: [image("gone", null)], hunks: [] },
  ];
}

type Hook = "proposal" | "prepare" | "pending" | "apply" | "commit" | "lock" | "recover";
export function fixture(kind: WorkingCopy["kind"] = "directory") {
  const base = testRuntime();
  const log: string[] = [];
  const hooks: Partial<Record<Hook, () => void | Promise<void>>> = {};
  const copies = new Map<string, WorkingCopy>();
  const proposals = new Map<string, Proposal>();
  const agents = new Map<string, AgentRecord>([["root", testAgent()]]);
  const transactions = new Map<string, PublishTransaction>();
  const prepared: { agentId: string; revision: string; selection: ChangeSelection; kind: PublishPlan["kind"]; locked: boolean }[] = [];
  const commits: { agentId: string; journalId: string; rebaseStagedDraft: boolean }[] = [];
  const lock = createKeyedLock();
  let lockDepth = 0;
  let counter = 0;
  function addAgent(id: string, parentId?: string): void {
    copies.set(id, { id: `${id}-copy`, agentId: id, workspaceId: "workspace", kind, revision: "rev-1", baselineRevision: "base-1",
      roots: [{ id: "main", workspaceId: "workspace", stagedDirectory: `/stage/${id}`, publishDirectory: parentId ? `/stage/${parentId}` : "/user",
        publishTargetId: parentId ? "parent-stage" : "user-files", writable: true }] });
    proposals.set(id, { agentId: id, copyId: `${id}-copy`, revision: "rev-1", baselineRevision: "base-1", changes: changes() });
    agents.set(id, { ...testAgent(), id, workingCopyId: `${id}-copy`, ...(parentId ? { parentId, level: 2 as const } : {}) });
  }
  addAgent("root");
  function transactionPlan(agentId: string, selected: ChangeSelection, planKind: PublishPlan["kind"]): PublishPlan {
    const proposal = proposals.get(agentId)!;
    const chosen = selected.map((item) => proposal.changes.find((change) => change.id === item.changeId)!);
    return { agentId, copyId: `${agentId}-copy`, targetId: copies.get(agentId)!.roots[0]!.publishTargetId,
      proposalRevision: proposal.revision, policyRevision: "policy-1", kind: planKind,
      expected: chosen.flatMap((change) => change.before), writes: chosen.flatMap((change) => change.after) };
  }
  const runtime: HarnessRuntime = { ...base.runtime,
    policy: stub<HarnessRuntime["policy"]>({ async effective(id) { return { ...testPolicy(), agentId: id }; } }, "policy"),
    workspace: stub<HarnessRuntime["workspace"]>({
      async currentWorkingCopy(id) { log.push(`copy:${id}`); return structuredClone(copies.get(id)!); },
      async proposal(id) { log.push(`proposal:${id}`); await hooks.proposal?.(); return proposals.get(id)!; },
      async preparePublish(id, revision, selection, planKind) {
        log.push(`prepare:${planKind}:${lockDepth ? "locked" : "routing"}`);
        prepared.push({ agentId: id, revision, selection: structuredClone(selection), kind: planKind, locked: lockDepth > 0 });
        await hooks.prepare?.();
        if (revision !== proposals.get(id)!.revision) throw new Error("stale backend revision");
        return transactionPlan(id, selection, planKind);
      },
      async prepareUndo(id, journalId) {
        log.push(`prepare:undo:${lockDepth ? "locked" : "routing"}`);
        await hooks.prepare?.();
        const entry = transactions.get(journalId)!;
        return { ...entry.plan, kind: "undo", undoOf: journalId, expected: entry.plan.writes, writes: entry.plan.expected,
          proposalRevision: proposals.get(id)!.revision };
      },
      async withPublishLock(targetId, action) {
        return lock.withLock(targetId, async () => {
          log.push(`lock:${targetId}`); lockDepth++;
          try { await hooks.lock?.(); return await action(); }
          finally { lockDepth--; log.push(`unlock:${targetId}`); }
        });
      },
      async applyOrRecover(transaction) {
        assert.ok(lockDepth > 0, "apply must hold publish lock");
        log.push(`apply:${transaction.id}`); await hooks.apply?.();
        await runtime.journal.recordProgress(transaction.id, transaction.plan.writes.map((write) => write.file));
      },
    }, "workspace"),
    journal: stub({
      async recordPending(plan) {
        assert.ok(lockDepth > 0, "pending must hold publish lock"); log.push("pending"); await hooks.pending?.();
        const transaction: PublishTransaction = { id: `journal-${++counter}`, plan: structuredClone(plan), status: "pending", appliedPaths: [], createdAt: "2026-01-01T00:00:00Z" };
        transactions.set(transaction.id, transaction); return structuredClone(transaction);
      },
      async listIncomplete(id) {
        log.push(`incomplete:${id}`);
        return [...transactions.values()].filter((transaction) => transaction.plan.agentId === id &&
          (transaction.status === "pending" || transaction.status === "recovery-required"));
      },
      async latestAppliedPublication(id) {
        const latest = [...transactions.values()].reverse().find((entry) => entry.plan.agentId === id && entry.status === "applied" && entry.plan.kind !== "reject");
        return latest?.plan.kind === "undo" ? undefined : latest;
      },
      async requireAppliedEntry(id, journalId) {
        log.push(`applied:${journalId}`);
        const transaction = transactions.get(journalId);
        if (!transaction || transaction.status !== "applied" || transaction.plan.agentId !== id) throw new Error("not an owned applied entry");
        return structuredClone(transaction);
      },
      async recordProgress(id, paths) {
        log.push(`progress:${id}`);
        transactions.set(id, { ...transactions.get(id)!, appliedPaths: paths });
      },
      async requireRecovery(id, reason) {
        assert.ok(lockDepth > 0, "mark recovery before releasing lock");
        log.push(`recovery:${id}`); transactions.set(id, { ...transactions.get(id)!, status: "recovery-required", recoveryReason: reason });
      },
      async commitAndUpdateReviewBaseline(id, journalId, options) {
        assert.ok(lockDepth > 0, "commit must hold publish lock");
        log.push(`commit:${journalId}`); await hooks.commit?.();
        commits.push({ agentId: id, journalId, ...options });
        transactions.set(journalId, { ...transactions.get(journalId)!, status: "applied" });
      },
    }, "journal"),
    sessions: stub<HarnessRuntime["sessions"]>({
      // This unit fixture has no supervisor or run reservation; scope tests use the real service.
      async requireAgent(id) {
        const agent = agents.get(id);
        if (!agent) throw new Error("unknown fixture agent");
        return structuredClone(agent);
      },
      async withReviewReservation(_ids, action) { return action(); },
      async listAgents(rootId) {
        return [...agents.values()].filter((agent) => {
          let cursor: AgentRecord | undefined = agent;
          while (cursor?.parentId) cursor = agents.get(cursor.parentId);
          return cursor?.id === rootId;
        });
      },
      async requireIdleChild(parentId, id) {
        log.push(`child:${parentId}:${id}`);
        const agent = agents.get(id);
        if (!agent || agent.parentId !== parentId || agent.status !== "idle") throw new Error("not an owned idle child");
        return agent;
      },
    }, "sessions"),
  };
  const ports: EditReviewPorts = { async recover(id, journalId) {
    log.push(`recover-port:${journalId}`);
    await hooks.recover?.();
    const transaction = transactions.get(journalId)!;
    return runtime.workspace.withPublishLock(transaction.plan.targetId, async () => {
      await runtime.workspace.applyOrRecover(transaction);
      await runtime.journal.commitAndUpdateReviewBaseline(id, journalId, { rebaseStagedDraft: transaction.plan.kind === "undo" });
      return transactions.get(journalId)!;
    });
  } };
  function newTaskEdit(id = "root") {
    const proposal = proposals.get(id)!;
    proposals.set(id, { ...proposal, revision: `${proposal.revision}+task`, changes: [...proposal.changes, textChange(`new-${proposal.revision}`, `task-${proposal.revision}.txt`)] });
  }
  return { runtime, newTaskEdit, channel: base.channel, log, hooks, copies, proposals, agents, transactions, prepared, commits, addAgent, ports };
}
