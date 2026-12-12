import type { AgentSessionConfig, SessionManager } from "@earendil-works/pi-coding-agent";
import type { HarnessRuntime } from "../runtime/index.ts";
import type { PolicySnapshot } from "../policy/index.ts";
import { isPolicyAttenuated, validatePolicy } from "../policy/rules.ts";
import type { FileIdentity } from "../types.ts";
import { fingerprintJson } from "../policy/bindings.ts";
import { VISIBLE_USER_ENTRY } from "./transcripts.ts";

export const RUN_PROVENANCE_ENTRY = "managed-run-provenance-v1";
export const VISIBLE_ASSISTANT_ENTRY = "managed-visible-assistant-v1";
const withheld = "[Historical attachment context withheld: bodies are not replayed; attach sources again to authorize fresh context.]";
type Message = AgentSessionConfig["agent"]["state"]["messages"][number];
interface Provenance { version: 1; agentId: string; sessionId: string; copyId: string; policy: PolicySnapshot; files: FileIdentity[] }
const trusted = new WeakSet<object>();
export interface ManagedHistoryProjection {
  readonly original: SessionManager;
  readonly manager: SessionManager;
  readonly visible: readonly { role: "user" | "assistant"; text: string }[];
  revalidate(): Promise<void>;
}
export function isManagedHistoryProjection(value: ManagedHistoryProjection, original: SessionManager): boolean {
  return trusted.has(value) && value.original === original;
}
function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
function denied(): never { throw new Error("Managed history rejected: missing/unsupported provenance or narrowed historical read access."); }
function readWithin(prior: PolicySnapshot, current: PolicySnapshot): boolean {
  // Only confidentiality is relevant to replaying visible text. A write/tool reduction
  // must not resurrect tools, but need not discard already visible conversation text.
  if (prior.toolIds.includes("thread-read") && !current.toolIds.includes("thread-read")) return false;
  // A consumed per-operation read grant is not a permanent replay grant.
  if (prior.read.some((rule) => rule.effect === "prompt")) return false;
  return isPolicyAttenuated({ ...current, read: prior.read }, current);
}

/** Record authority, not credentials or file bodies, before a run/tool can observe workspace data. */
export async function recordRunProvenance(runtime: HarnessRuntime, manager: Pick<SessionManager, "appendCustomEntry">): Promise<string> {
  const agent = await runtime.sessions.requireAgent(runtime.scope.agentId);
  const policy = await runtime.policy.effective(agent.id);
  const copy = await runtime.workspace.currentWorkingCopy(agent.id);
  if (copy.id !== agent.workingCopyId || copy.agentId !== agent.id || policy.revision !== agent.policyRevision) denied();
  const files = (await runtime.workspace.listReadableFiles(agent.id, copy.id)).map((entry) => entry.file);
  if (files.length > 20000) throw new Error("Managed history provenance exceeds its file budget.");
  return manager.appendCustomEntry(RUN_PROVENANCE_ENTRY, { version: 1, agentId: agent.id, sessionId: agent.session.id, copyId: copy.id, policy, files });
}

/** A projection over the original append-only manager, never a fork or a replacement transcript. */
export async function createManagedHistoryProjection(runtime: HarnessRuntime, original: SessionManager, liveProvenanceId?: string): Promise<ManagedHistoryProjection> {
  const agent = await runtime.sessions.requireAgent(runtime.scope.agentId);
  if (original.getSessionId() !== agent.session.id) denied();
  const branch = original.getBranch();
  const historicalIds = new Set(original.getEntries().map((entry) => entry.id));
  const selectedIds = new Set(branch.map((entry) => entry.id));
  // A pre-restart result may be appended later by the feature's safe-boundary
  // delivery ledger. Keep its receipt/display, not its unreauthorized old body.
  const historicalResults = new Set((await runtime.sessions.pendingResults(agent.id)).map((result) => result.outcome.runId));
  const projected = new Map<string, Message[]>();
  const authorities: Provenance[] = [];
  const visible: { role: "user" | "assistant"; text: string }[] = [];
  const threadSnapshots = new Set<string>();
  const attachmentFiles = new Set<string>();
  const manifests = new Map<string, Record<string, unknown>>();
  for (const entry of branch) if (entry.type === "custom" && entry.customType === "context-attachments.send.v1" && record(entry.data) && typeof entry.data.sendId === "string") manifests.set(entry.data.sendId, entry.data);
  const originals = new Map<string, { text: string; provenanceId: string; messageHash: string }>();
  const assistants = new Map<string, { provenanceId: string; messageHash: string }>();
  const provenance = new Map<string, Provenance>();
  for (const entry of branch) if (entry.type === "custom" && [VISIBLE_USER_ENTRY, VISIBLE_ASSISTANT_ENTRY].includes(entry.customType)) {
    if (!record(entry.data) || typeof entry.data.entryId !== "string" || typeof entry.data.provenanceId !== "string" || typeof entry.data.messageHash !== "string") denied();
    if (entry.customType === VISIBLE_USER_ENTRY) {
      if (typeof entry.data.inputId !== "string" || typeof entry.data.text !== "string" || originals.has(entry.data.entryId)) denied();
      originals.set(entry.data.entryId, { text: entry.data.text, provenanceId: entry.data.provenanceId, messageHash: entry.data.messageHash });
    } else {
      if (assistants.has(entry.data.entryId)) denied();
      assistants.set(entry.data.entryId, { provenanceId: entry.data.provenanceId, messageHash: entry.data.messageHash });
    }
  }
  let bytes = 0;
  for (const entry of branch) {
    if (["compaction", "branch_summary", "context_edit"].includes(entry.type)) denied();
    if (entry.type === "custom" && entry.customType === RUN_PROVENANCE_ENTRY) {
      const data = entry.data;
      if (!record(data) || data.version !== 1 || data.agentId !== agent.id || data.sessionId !== agent.session.id || data.copyId !== agent.workingCopyId || !Array.isArray(data.files)) denied();
      try { validatePolicy(data.policy); } catch { denied(); }
      if (data.policy.agentId !== agent.id || data.files.length > 20000 || data.files.some((file: unknown) => !record(file) || typeof file.workspaceId !== "string" || typeof file.rootId !== "string" || typeof file.path !== "string")) denied();
      const authority = structuredClone(data) as unknown as Provenance;
      provenance.set(entry.id, authority);
    }
    if (entry.type === "custom_message") {
      // Result receipts remain in the original transcript for append-before-ack
      // reconciliation. Their arbitrary summary/error bodies are never historical context.
      if (entry.customType !== "subagents.result.v1" || !record(entry.details) || entry.details.parentId !== agent.id || typeof entry.details.agentId !== "string" || typeof entry.details.runId !== "string" || entry.details.deliveryId !== `result:${entry.details.runId}`) denied();
      if ((await runtime.sessions.requireAgent(entry.details.agentId)).parentId !== agent.id) denied();
      continue;
    }
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role !== "user" && message.role !== "assistant") {
      if (!["system", "toolResult", "bashExecution"].includes(message.role)) denied();
      continue;
    }
    let text: string;
    let safe: Message;
    if (message.role === "user") {
      const receipt = originals.get(entry.id);
      if (!receipt || receipt.messageHash !== fingerprintJson(message) || !provenance.has(receipt.provenanceId)) denied();
      authorities.push(provenance.get(receipt.provenanceId)!);
      text = receipt.text;
      const sends = [...JSON.stringify(message.content).matchAll(/\[context-attachments send:([a-zA-Z0-9-]+)\]/g)].map((match) => match[1]!);
      for (const sendId of sends) {
        const manifest = manifests.get(sendId);
        if (!manifest || manifest.receivingId !== agent.id || !Array.isArray(manifest.references)) denied();
        for (const reference of manifest.references) {
          if (!record(reference)) denied();
          if (reference.kind === "thread") {
            if (typeof reference.snapshotId !== "string") denied();
            threadSnapshots.add(reference.snapshotId);
          } else if (reference.kind === "file") {
            if (!record(reference.file) || reference.copyId !== agent.workingCopyId) denied();
            attachmentFiles.add(fingerprintJson(reference.file));
          } else if (reference.kind !== "generated") denied();
        }
      }
      if (sends.length) text += `\n\n${withheld}`;
      safe = { role: "user", content: [{ type: "text", text }], timestamp: message.timestamp };
    } else {
      if (["aborted", "error"].includes(message.stopReason)) continue;
      if (!Array.isArray(message.content)) denied();
      text = message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
      if (!text) continue;
      const receipt = assistants.get(entry.id);
      if (!receipt || receipt.messageHash !== fingerprintJson(message) || !provenance.has(receipt.provenanceId)) denied();
      authorities.push(provenance.get(receipt.provenanceId)!);
      safe = { role: "assistant", content: [{ type: "text", text }], api: message.api, provider: message.provider, model: message.model,
        usage: structuredClone(message.usage), stopReason: "stop", timestamp: message.timestamp };
    }
    bytes += Buffer.byteLength(text);
    if (bytes > 2 * 1024 * 1024) throw new Error("Managed history exceeds its replay budget.");
    projected.set(entry.id, [safe]); visible.push({ role: message.role, text });
  }
  if (liveProvenanceId !== undefined) {
    if (!provenance.has(liveProvenanceId)) denied();
    // Intermediate tool reads can contribute to an assistant reply before it has a persisted receipt.
    for (const prior of provenance.values()) authorities.push(prior);
  }
  const revalidate = async (): Promise<void> => {
    if (!authorities.length) return;
    const currentAgent = await runtime.sessions.requireAgent(agent.id);
    const copy = await runtime.workspace.currentWorkingCopy(agent.id);
    if (currentAgent.session.id !== agent.session.id || currentAgent.session.file !== agent.session.file || currentAgent.workingCopyId !== agent.workingCopyId || copy.id !== agent.workingCopyId || copy.agentId !== agent.id) denied();
    const current = await runtime.policy.effective(agent.id);
    const ceiling = await runtime.workspace.policyFor(agent.id);
    const parent = await runtime.sessions.parentPermissionCeiling(agent.id);
    if (!isPolicyAttenuated(current, ceiling) || (agent.parentId && (!parent || !isPolicyAttenuated(current, parent)))) denied();
    const readable = new Set((await runtime.workspace.listReadableFiles(agent.id, copy.id)).map((entry) => fingerprintJson(entry.file)));
    for (const prior of authorities) if (!readWithin(prior.policy, current) || prior.files.some((file) => !readable.has(fingerprintJson(file)))) denied();
    if ([...attachmentFiles].some((file) => !readable.has(file))) denied();
    for (const snapshot of threadSnapshots) {
      try { await runtime.attachments.readAuthorizedSnapshot(agent.id, snapshot, { maxBytes: 1024 * 1024, maxTokens: 65536 }); } catch { denied(); }
    }
  };
  await revalidate();
  const manager = new Proxy(original, {
    get(target, key) {
      if (key === "buildSessionProjection" || key === "buildSessionContext") return () => {
        const native = target.buildSessionProjection();
        const entries = native.entries.map((entry) => {
          const source = entry.sourceEntry;
          if (historicalIds.has(source.id) && !selectedIds.has(source.id)) denied();
          const oldResult = source.type === "custom_message" && source.customType === "subagents.result.v1" && record(source.details) && typeof source.details.runId === "string" && historicalResults.has(source.details.runId);
          return historicalIds.has(source.id) || oldResult ? { ...entry, messages: structuredClone(projected.get(source.id) ?? []) } : entry;
        });
        return { ...native, entries, messages: entries.flatMap((entry) => entry.messages) };
      };
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const projection: ManagedHistoryProjection = { original, manager, visible, revalidate };
  trusted.add(projection);
  return projection;
}

/** Fixed direct-parent ORIGINAL-USER-INPUT projection for child context inheritance.
 * The caller supplies only the CHILD id; the parent is derived from the broker record.
 * The parent's replay authority is revalidated (createManagedHistoryProjection). Only user
 * entries backed by a host-recorded VISIBLE_USER_ENTRY receipt (pre-attachment-expansion
 * text bound to the persisted message hash and a run provenance) are returned.
 * Assistant text, tool results, result receipts, attachment bodies and hidden/custom
 * entries are NEVER returned: assistant replies can echo dependencies (attachments, tool
 * output, inherited context, skills) that cannot be re-authorized for the child. */
export async function readManagedParentVisibleText(runtime: HarnessRuntime, childId: string, openParent: (parent: import("../sessions/index.ts").AgentRecord) => Promise<SessionManager>): Promise<{ parentId: string; provenance: string; entries: { entryId: string; role: "user"; text: string }[] }> {
  const child = await runtime.sessions.requireAgent(childId);
  if (!child.parentId || child.childOptions?.inheritContext !== true) throw new Error("Child context inheritance was not requested for this agent.");
  const parent = await runtime.sessions.requireAgent(child.parentId);
  const childPolicy = await runtime.policy.effective(child.id);
  const parentPolicy = await runtime.policy.effective(parent.id);
  if (childPolicy.revision !== child.policyRevision || parentPolicy.revision !== parent.policyRevision || !isPolicyAttenuated(childPolicy, parentPolicy)) denied();
  const manager = await openParent(parent);
  if (manager.getSessionId() !== parent.session.id) denied();
  const parentScope = { ...runtime.scope, agentId: parent.id, ...(parent.parentId ? { parentId: parent.parentId } : {}), workingCopyId: parent.workingCopyId, policyRevision: parent.policyRevision };
  const projection = await createManagedHistoryProjection({ ...runtime, scope: parentScope }, manager);
  const receipts = new Set<string>();
  for (const entry of manager.getBranch()) if (entry.type === "custom" && entry.customType === VISIBLE_USER_ENTRY && record(entry.data) && typeof entry.data.entryId === "string") receipts.add(entry.data.entryId);
  const entries: { entryId: string; role: "user"; text: string }[] = [];
  for (const projected of projection.manager.buildSessionProjection().entries) {
    if (projected.sourceEntry.type !== "message" || !receipts.has(projected.sourceEntry.id)) continue;
    for (const message of projected.messages) {
      if (message.role !== "user") continue;
      const text = typeof message.content === "string" ? message.content : message.content.filter((part) => part.type === "text").map((part) => (part as { text: string }).text).join("\n");
      if (text) entries.push({ entryId: projected.sourceEntry.id, role: "user", text });
    }
  }
  await projection.revalidate();
  const after = await runtime.sessions.requireAgent(parent.id);
  if (after.session.id !== parent.session.id || after.policyRevision !== parent.policyRevision || after.workingCopyId !== parent.workingCopyId ||
      (await runtime.policy.effective(child.id)).revision !== childPolicy.revision) denied();
  return { parentId: parent.id, provenance: fingerprintJson({ session: parent.session.id, copy: parent.workingCopyId, policy: parent.policyRevision, child: child.policyRevision }), entries };
}
