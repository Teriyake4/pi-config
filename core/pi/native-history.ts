import { requireSessionFile } from "../types.ts";
import { parseSessionEntries, SessionManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { lstat, readFile, stat } from "node:fs/promises";
import type { SessionSupervisor } from "../sessions/index.ts";
import { createManagedHistoryProjection } from "./history.ts";
import { privateFile } from "./private.ts";
import type { HarnessRuntime } from "../runtime/index.ts";
import type { NativeHostPorts } from "../runtime/native-services.ts";
import { UnreadableThreadError, type TranscriptEntry, type TranscriptSource } from "../sessions/transcripts.ts";
import { fingerprintJson } from "../policy/bindings.ts";
import { isPolicyAttenuated, validatePolicy } from "../policy/rules.ts";
import type { PolicySnapshot } from "../policy/index.ts";
import type { FileIdentity } from "../types.ts";
import type { AgentRecord, VisibleThread } from "../sessions/index.ts";
import type { ThreadSnapshotAuthority } from "../attachments/index.ts";
import { WorkspacePermissionError } from "../workspace/paths.ts";
import { isPriorNativeRoot, NATIVE_ENTRY_LIMIT, PRIOR_ROOT_LIST_LIMIT, priorRootManager, readPriorRootFile } from "./native-prior-roots.ts";
import type { PriorRootContext } from "./native-prior-roots.ts";
export { nativeRootIdFor } from "./native-prior-roots.ts";


export const NATIVE_VISIBLE_ASSISTANT = "harness.native-visible-assistant.v1";
interface NativeAuthority { policy: PolicySnapshot; files: FileIdentity[]; copyId: string }
function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }

type Branch = ReturnType<ExtensionContext["sessionManager"]["getBranch"]>;
type ReceiptOwner = { sessionId: string; agentId: string; copyId: string };
type NativeReceipt = { entryId: string; hash: string; authority: NativeAuthority };
type ReadAuthority = { policy: PolicySnapshot; readable: Set<string> };

function prefixThrough(branch: Branch, through?: string): Branch {
  if (branch.length > NATIVE_ENTRY_LIMIT) throw new Error("Native transcript exceeds its entry budget.");
  if (through === undefined) return branch;
  const end = branch.findIndex(entry => entry.id === through);
  if (end < 0) throw new UnreadableThreadError();
  return branch.slice(0, end + 1);
}

// A receipt can be written after its message (including after the endpoint).
function assistantReceipts(branch: Branch, owner: ReceiptOwner, receiver: ReadAuthority, source?: ReadAuthority, selected?: ReadonlySet<string>, identityOnly?: string) {
  const receipts = new Map<string, NativeReceipt>();
  for (const entry of branch) {
    if (entry.type !== "custom" || entry.customType !== NATIVE_VISIBLE_ASSISTANT || !record(entry.data)) continue;
    const data = entry.data;
    if (selected && (typeof data.entryId !== "string" || !selected.has(data.entryId))) continue;
    if (data.sessionId !== owner.sessionId || typeof data.entryId !== "string" || typeof data.messageHash !== "string" || !record(data.authority) || receipts.has(data.entryId)) throw new Error("Invalid native transcript provenance.");
    validatePolicy(data.authority.policy);
    const authority = data.authority as unknown as NativeAuthority;
    if (authority.policy.agentId !== owner.agentId || authority.copyId !== owner.copyId || !Array.isArray(authority.files) || authority.files.length > 20000 ||
        (data.entryId !== identityOnly && (authority.policy.read.some(rule => rule.effect === "prompt") ||
        !isPolicyAttenuated({ ...receiver.policy, read: authority.policy.read }, receiver.policy) ||
        (source && !isPolicyAttenuated({ ...source.policy, read: authority.policy.read }, source.policy)) ||
        authority.files.some(file => {
          const fingerprint = fingerprintJson(file);
          return !receiver.readable.has(fingerprint) || (source !== undefined && !source.readable.has(fingerprint));
        })))) throw new WorkspacePermissionError("Native visible history is withheld after narrowed source access.");
    receipts.set(data.entryId, { entryId: entry.id, hash: data.messageHash, authority });
  }
  return receipts;
}

function completedAssistant(entry: Branch[number] | undefined) {
  if (entry?.type !== "message" || entry.message.role !== "assistant" || ["error", "aborted"].includes(entry.message.stopReason)) return undefined;
  return entry.message;
}

/** Unmarked native user input can contain host-expanded resources; it is never projected. */
function receiptedAssistantEntries(branch: Branch, owner: ReceiptOwner, receiver: ReadAuthority, source?: ReadAuthority, through?: string) {
  const prefix = prefixThrough(branch, through);
  const assistants = assistantReceipts(branch, owner, receiver, source, through === undefined ? undefined : new Set(prefix.map(entry => entry.id)));
  const entries: TranscriptEntry[] = [];
  const receipts = new Map<string, NativeReceipt>();
  let bytes = 0;
  for (const entry of prefix) {
    const message = completedAssistant(entry), receipt = assistants.get(entry.id);
    if (!message || !receipt || receipt.hash !== fingerprintJson(message)) continue;
    const text = message.content.filter(part => part.type === "text").map(part => part.text).join("\n");
    if (!text) continue;
    bytes += Buffer.byteLength(text);
    if (bytes > 2 * 1024 * 1024) throw new Error("Native visible history exceeds its byte budget.");
    entries.push({ entryId: entry.id, role: "assistant", visible: true, completed: true, blocks: [{ kind: "text", text }] });
    receipts.set(entry.id, receipt);
  }
  return { entries, receipts };
}

/** Resolve an earlier root using persisted metadata only; callers authorize before opening its transcript. */
export async function requirePriorNativeRoot(sessions: Pick<SessionSupervisor, "requireAgent">, context: PriorRootContext, id: string): Promise<{ agent: AgentRecord; current: AgentRecord }> {
  const current = await sessions.requireAgent(context.currentRootId);
  let agent: AgentRecord;
  try { agent = await sessions.requireAgent(id); } catch { throw new WorkspacePermissionError("Earlier Pi session is unavailable."); }
  if (!isPriorNativeRoot(agent, context, current.workspaceId)) throw new WorkspacePermissionError("Thread is not an earlier session of this workspace.");
  return { agent, current };
}

/** Root history remains entirely Pi-owned. This is a read-only attachment source,
 * not a replacement SessionManager or a model-context replay implementation.
 */
export function createNativeTranscriptSource(options: {
  host: NativeHostPorts;
  sessions: SessionSupervisor;
  runtime(): HarnessRuntime;
  privateStoreDirectory: string;
  /** Enables earlier same-project native roots. Absent means current tree only. */
  priorRoots?: { context: PriorRootContext; listAgents(): Promise<readonly AgentRecord[]> };

}): TranscriptSource {
  const rootId = options.host.binding.rootAgentId;
  const sparseCopy = async (id: string): Promise<boolean> => {
    const workspace = options.runtime().workspace;
    if (!workspace.currentWorkingCopyMetadata) return false;
    try { return (await workspace.currentWorkingCopyMetadata(id)).liveBacking === "sparse-v1"; }
    catch (error) { throw new WorkspacePermissionError("Native root history authority is unavailable.", { cause: error }); }
  };
  const assertHistoryAvailable = async (receivingId: string, sourceId: string): Promise<"root" | "child" | "prior"> => {
    const denied = () => new UnreadableThreadError();
    if (receivingId === rootId || sourceId === rootId) hostBound();
    let currentChildren: readonly AgentRecord[];
    try { currentChildren = await options.sessions.listAgents(rootId); }
    catch { throw denied(); }
    const receiverInTree = receivingId === rootId || currentChildren.some(agent => agent.id === receivingId);
    if (!receiverInTree) throw denied();
    if (sourceId !== rootId && currentChildren.some(agent => agent.id === sourceId)) return "child";
    if (sourceId === rootId) {
      if (await sparseCopy(rootId)) throw denied();
      return "root";
    }
    if (!options.priorRoots || receivingId !== rootId) throw denied();
    let source: AgentRecord, current: AgentRecord;
    try { [source, current] = await Promise.all([options.sessions.requireAgent(sourceId), options.sessions.requireAgent(rootId)]); }
    catch { throw denied(); }
    if (!isPriorNativeRoot(source, options.priorRoots.context, current.workspaceId)) throw denied();
    try { if (await sparseCopy(rootId) || await sparseCopy(sourceId)) throw denied(); }
    catch { throw denied(); }
    return "prior";
  };
  const threadRestriction = async (receivingId: string): Promise<string | undefined> => {
    if (receivingId !== rootId) return undefined;
    hostBound();
    if (await sparseCopy(rootId)) return "Native root history is unavailable for sparse live copies; managed child threads remain available.";
    return undefined;
  };
  const authorityScope = async (id: string) => {
    const { policy, workspace } = options.runtime();
    const copy = await (workspace.currentWorkingCopyMetadata ? workspace.currentWorkingCopyMetadata(id) : workspace.currentWorkingCopy(id));
    if (copy.liveBacking === "sparse-v1") throw new UnreadableThreadError();
    return { policy: await policy.effective(id), copy };
  };
  const readableFiles = async (id: string, copyId: string) => {
    if (await sparseCopy(id)) throw new UnreadableThreadError();
    return new Set((await options.runtime().workspace.listReadableFiles(id, copyId)).map(entry => fingerprintJson(entry.file)));
  };
  const hostBound = () => {
    options.host.signal.throwIfAborted();
    const manager = options.host.context.sessionManager;
    if (manager.getSessionId() !== options.host.binding.id || manager.getSessionFile() !== options.host.binding.file) throw new WorkspacePermissionError("Native session binding changed.");
  };
  const priorScope = async (context: PriorRootContext, id: string) => {
    hostBound();
    const { agent, current: receiverRecord } = await requirePriorNativeRoot(options.sessions, context, id);
    const source = await authorityScope(agent.id);
    const receiver = await authorityScope(rootId);
    if (source.policy.agentId !== agent.id || source.policy.revision !== agent.policyRevision || source.copy.id !== agent.workingCopyId || source.copy.agentId !== agent.id ||
        source.copy.workspaceId !== agent.workspaceId || receiver.copy.id !== receiverRecord.workingCopyId || receiver.copy.workspaceId !== receiverRecord.workspaceId ||
        receiver.copy.agentId !== rootId || receiver.policy.agentId !== rootId || receiver.policy.revision !== receiverRecord.policyRevision ||
        receiverRecord.session.id !== options.host.binding.id || receiverRecord.session.file !== options.host.binding.file ||
        !receiver.policy.toolIds.includes("thread-read") ||
        !isPolicyAttenuated({ ...receiver.policy, read: source.policy.read }, receiver.policy)) throw new WorkspacePermissionError("Earlier Pi session authority is unavailable.");
    return { agent, receiverRecord, source, receiver, fingerprint: fingerprintJson({ agent, receiverRecord, source, receiver }) };
  };
  const fileVersion = async (file: string) => {
    const info = await lstat(file, { bigint: true }).catch(error => { throw new WorkspacePermissionError("Earlier Pi session file is unavailable.", { cause: error }); });
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  };
  const priorBinding = async (context: PriorRootContext, id: string) => {
    try {
      const before = await priorScope(context, id);
      const file = requireSessionFile(before.agent.session);
      const sourceReadable = await readableFiles(id, before.source.copy.id);
      const receiverReadable = await readableFiles(rootId, before.receiver.copy.id);
      const version = await fileVersion(file);
      const manager = priorRootManager(await readPriorRootFile(before.agent, context));
      const sourceAfter = await readableFiles(id, before.source.copy.id);
      const receiverAfter = await readableFiles(rootId, before.receiver.copy.id);
      const after = await priorScope(context, id);
      if (after.fingerprint !== before.fingerprint || await fileVersion(file) !== version) throw new WorkspacePermissionError("Earlier Pi session or its authority changed during validation.");
      hostBound();
      const stillReadable = (first: Set<string>, last: Set<string>) => new Set([...first].filter(file => last.has(file)));
      return { agent: after.agent, receiverRecord: after.receiverRecord, manager,
        source: { policy: after.source.policy, readable: stillReadable(sourceReadable, sourceAfter) },
        receiver: { policy: after.receiver.policy, readable: stillReadable(receiverReadable, receiverAfter) } };
    } catch (error) {
      if (error instanceof WorkspacePermissionError) throw error;
      throw new WorkspacePermissionError("Earlier Pi session authority is unavailable.", { cause: error });
    }
  };
  type PriorBinding = Awaited<ReturnType<typeof priorBinding>>;
  const receiptOwner = (binding: PriorBinding) => ({ sessionId: binding.agent.session.id, agentId: binding.agent.id, copyId: binding.agent.workingCopyId });
  const snapshotIdentity = ({ agent, receiverRecord }: PriorBinding) => ({ workspaceId: agent.workspaceId,
    source: { id: agent.id, session: agent.session, copyId: agent.workingCopyId },
    receiver: { id: receiverRecord.id, session: receiverRecord.session, copyId: receiverRecord.workingCopyId } });
  const snapshotFingerprint = (identity: ReturnType<typeof snapshotIdentity>, through: string, endpointReceipt: string, contentSha256: string, receipts: readonly (readonly [string, string])[]) =>
    fingerprintJson({ kind: "native-prior-root-v3", identity, through, endpointReceipt, contentSha256, receipts });
  const priorEntries = (binding: PriorBinding, through?: string) =>
    receiptedAssistantEntries(binding.manager.getBranch(), receiptOwner(binding), binding.receiver, binding.source, through);
  return {
    async preflightRead(receivingId, sourceId) { await assertHistoryAvailable(receivingId, sourceId); },
    async threadRestriction(receivingId) { return threadRestriction(receivingId); },
    async authorizeRead(receivingId, sourceId) {
      const kind = await assertHistoryAvailable(receivingId, sourceId);
      if (kind === "root") hostBound();
      if (kind === "prior") {
        try { await priorBinding(options.priorRoots!.context, sourceId); }
        catch { throw new UnreadableThreadError(); }
      }
    },
    async readSnapshotEntries(receivingId, sourceId, through) {
      if (await assertHistoryAvailable(receivingId, sourceId) !== "prior") return undefined;
      try {
        const binding = await priorBinding(options.priorRoots!.context, sourceId);
        const { entries, receipts } = priorEntries(binding, through);
        const endpoint = entries.at(-1)?.entryId;
        if (through !== undefined && endpoint !== through) throw new UnreadableThreadError();
        const identity = snapshotIdentity(binding);
        return { entries, bindAuthority(capturedThrough, contributors, contentSha256): ThreadSnapshotAuthority {
          const endpointReceipt = receipts.get(capturedThrough);
          if (capturedThrough !== endpoint || !endpointReceipt) throw new UnreadableThreadError();
          const capturedReceipts = contributors.map(id => {
            const receipt = receipts.get(id);
            if (!receipt) throw new UnreadableThreadError();
            return [id, fingerprintJson(receipt)] as const;
          });
          return { kind: "native-prior-root-v3", contributors: [...contributors], fingerprint: snapshotFingerprint(identity, capturedThrough, fingerprintJson(endpointReceipt), contentSha256, capturedReceipts) };
        } };
      } catch { throw new UnreadableThreadError(); }
    },
    async authorizeSnapshot(receivingId, { sourceId, through, authority, content }) {
      if (await assertHistoryAvailable(receivingId, sourceId) !== "prior") return false;
      // Known older bindings do not prove both the endpoint receipt and the payload contributors.
      const kind: unknown = authority?.kind;
      if (authority === undefined || kind === "native-prior-root-v1" || kind === "native-prior-root-v2") {
        throw new UnreadableThreadError(undefined, "legacy-prior-root");
      }
      if (authority?.kind !== "native-prior-root-v3" || !Array.isArray(authority.contributors) || authority.contributors.length > NATIVE_ENTRY_LIMIT ||
          !authority.contributors.every(id => typeof id === "string" && id.length > 0) ||
          typeof authority.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(authority.fingerprint)) throw new UnreadableThreadError();
      const selected = new Set(authority.contributors);
      if (selected.size !== authority.contributors.length) throw new UnreadableThreadError();
      try {
        const binding = await priorBinding(options.priorRoots!.context, sourceId);
        const branch = binding.manager.getBranch();
        const prefix = prefixThrough(branch, through);
        const endpoint = completedAssistant(prefix.at(-1));
        // A noncontributing endpoint anchors identity, not access to its omitted text.
        const receipts = assistantReceipts(branch, receiptOwner(binding), binding.receiver, binding.source, new Set([...selected, through]), selected.has(through) ? undefined : through);
        const endpointReceipt = receipts.get(through);
        if (!endpoint || !endpointReceipt || endpointReceipt.hash !== fingerprintJson(endpoint)) throw new UnreadableThreadError();
        const capturedReceipts: [string, string][] = [];
        for (const entry of prefix) {
          if (!selected.has(entry.id)) continue;
          const message = completedAssistant(entry), receipt = receipts.get(entry.id);
          if (entry.id !== authority.contributors[capturedReceipts.length] || !message || !receipt || receipt.hash !== fingerprintJson(message)) throw new UnreadableThreadError();
          capturedReceipts.push([entry.id, fingerprintJson(receipt)]);
        }
        if (capturedReceipts.length !== selected.size || snapshotFingerprint(snapshotIdentity(binding), through, fingerprintJson(endpointReceipt), content.sha256, capturedReceipts) !== authority.fingerprint) throw new UnreadableThreadError();
        return true;
      } catch { throw new UnreadableThreadError(); }
    },
    async listThreads(receivingId, canRead) {
      const sparseReceiver = await sparseCopy(rootId);
      const current: VisibleThread[] = (await options.sessions.listAgents(rootId))
        .filter(agent => !sparseReceiver || agent.id !== rootId)
        .map(agent => ({ agentId: agent.id, title: agent.task, workspaceId: agent.workspaceId, status: agent.status }));
      if (receivingId !== rootId || sparseReceiver || !options.priorRoots) return current;
      const { context } = options.priorRoots;
      const root = await options.sessions.requireAgent(rootId);
      const candidates = (await options.priorRoots.listAgents()).filter(agent => isPriorNativeRoot(agent, context, root.workspaceId))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
      const prior: VisibleThread[] = [];
      for (const agent of candidates.slice(0, PRIOR_ROOT_LIST_LIMIT)) {
        options.host.signal.throwIfAborted();
        try {
          if (await sparseCopy(agent.id) || !canRead || !await canRead(receivingId, agent.id)) continue;
          const binding = await priorBinding(context, agent.id);
          const name = binding.manager.getSessionName()?.trim();
          prior.push({ agentId: agent.id, title: name || `Earlier Pi session (${agent.updatedAt.slice(0, 16).replace("T", " ")})`, workspaceId: agent.workspaceId, status: agent.status });
        } catch { /* Ineligible provenance is omitted, never shown from raw JSONL. */ }
      }
      return [...current, ...prior];
    },
    async readEntries(id) {
      const kind = await assertHistoryAvailable(rootId, id);
      if (kind === "root") {
        hostBound();
        const { policy, copy } = await authorityScope(id);
        const readable = await readableFiles(id, copy.id);
        hostBound();
        return receiptedAssistantEntries(options.host.history.sessionManager.getBranch(), { sessionId: options.host.binding.id, agentId: id, copyId: copy.id }, { policy, readable }).entries;
      }
      if (kind === "prior") return priorEntries(await priorBinding(options.priorRoots!.context, id)).entries;
      {
        const runtime = options.runtime(), source = await options.sessions.requireAgent(id);
        if (!(await options.sessions.listAgents(rootId)).some(agent => agent.id === id)) throw new Error("Child transcript is outside the current native tree.");
        await privateFile(options.privateStoreDirectory, requireSessionFile(source.session));
        if ((await stat(requireSessionFile(source.session))).size > 32 * 1024 * 1024) throw new Error("Child transcript exceeds its read budget.");
        const manager = SessionManager.inMemory(undefined, undefined, parseSessionEntries(await readFile(requireSessionFile(source.session), "utf8")));
        const projection = await createManagedHistoryProjection({ ...runtime, scope: { ...runtime.scope, agentId: id, ...(source.parentId ? { parentId: source.parentId } : {}), workingCopyId: source.workingCopyId, policyRevision: source.policyRevision } }, manager);
        const entries: TranscriptEntry[] = [];
        for (const projected of projection.manager.buildSessionProjection().entries) for (const message of projected.messages) {
          if (message.role !== "user" && message.role !== "assistant") continue;
          const text = typeof message.content === "string" ? message.content : message.content.filter(part => part.type === "text").map(part => part.text).join("\n");
          if (text) entries.push({ entryId: projected.sourceEntry.id, role: message.role, visible: true, completed: true, blocks: [{ kind: "text", text }] });
        }
        await projection.revalidate();
        return entries;
      }
    },
  };
}

export async function captureNativeAuthority(runtime: Pick<HarnessRuntime, "policy" | "workspace">, id: string): Promise<NativeAuthority | undefined> {
  const policy = await runtime.policy.effective(id);
  // Sparse live copies cannot enumerate the checkout to produce a per-turn file
  // authority receipt. Do not record assistant history without that receipt.
  if (runtime.workspace.currentWorkingCopyMetadata) {
    const copy = await runtime.workspace.currentWorkingCopyMetadata(id);
    if (copy.liveBacking === "sparse-v1") return undefined;
  }
  // Metadata-only copy id: the revision of a full scan was never used here, and
  // listReadableFiles enforces ownership/copy-id binding itself.
  const copyId = runtime.workspace.currentWorkingCopyId
    ? await runtime.workspace.currentWorkingCopyId(id)
    : (await runtime.workspace.currentWorkingCopy(id)).id;
  const files = (await runtime.workspace.listReadableFiles(id, copyId)).map(entry => entry.file);
  if (files.length > 20000) throw new Error("Native transcript authority exceeds its file budget.");
  return { policy, copyId, files };
}

/** Reconcile public message objects only after Pi persists them. In particular an
 * extension message_end handler runs BEFORE appendMessage, even across a microtask.
 */
export function nativeAssistantRecorder(host: NativeHostPorts) {
  const pending = new Map<object, NativeAuthority>();
  return {
    ended(message: object, authority: NativeAuthority | undefined) { if (authority) pending.set(message, authority); },
    reconcile(context: ExtensionContext = host.context) {
      const branch = context.sessionManager.getBranch();
      for (const [message, authority] of pending) {
        const entry = branch.findLast(candidate => candidate.type === "message" && candidate.message === message);
        if (!entry) continue;
        host.history.appendMetadata(NATIVE_VISIBLE_ASSISTANT, { sessionId: host.binding.id, entryId: entry.id, messageHash: fingerprintJson(message), authority });
        pending.delete(message);
      }
    },
  };
}

/** Fixed direct-parent inheritance endpoint for native children (CHILD id only).
 * A controlled-child parent uses the managed receipt-verified original-user projection.
 * A native ROOT parent has no trustworthy pre-expansion user receipt: Pi's public `input`
 * event is transformable by other extensions (attachments, mentions) in unspecified
 * order and carries no persisted entry binding, and assistant text cannot be re-authorized.
 * So the root parent returns an explicit `unavailable` marker and no text (fail-safe). */
export async function readNativeParentVisibleText(options: { host: NativeHostPorts; runtime: HarnessRuntime; privateStoreDirectory: string }, childId: string): Promise<{ parentId: string; provenance: string; entries: { entryId: string; role: "user"; text: string }[]; unavailable?: string }> {
  const { runtime, host } = options;
  host.signal.throwIfAborted();
  const child = await runtime.sessions.requireAgent(childId);
  if (!child.parentId || child.childOptions?.inheritContext !== true) throw new WorkspacePermissionError("Child context inheritance was not requested for this agent.");
  const rootId = host.binding.rootAgentId;
  if (child.parentId !== rootId) {
    const { readManagedParentVisibleText } = await import("./history.ts");
    return readManagedParentVisibleText(runtime, childId, async (parent) => {
      await privateFile(options.privateStoreDirectory, requireSessionFile(parent.session));
      if ((await stat(requireSessionFile(parent.session))).size > 32 * 1024 * 1024) throw new Error("Parent transcript exceeds its read budget.");
      return SessionManager.inMemory(undefined, undefined, parseSessionEntries(await readFile(requireSessionFile(parent.session), "utf8")));
    });
  }
  const root = await runtime.sessions.requireAgent(rootId);
  if (root.session.id !== host.binding.id) throw new WorkspacePermissionError("Native parent binding changed.");
  return { parentId: rootId, provenance: fingerprintJson({ session: host.binding.id, nativeRoot: true }), entries: [],
    unavailable: "the native Pi root records no verifiable original user input, and parent replies are never inherited" };
}
