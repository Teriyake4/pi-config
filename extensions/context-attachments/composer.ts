import { randomUUID } from "node:crypto";
import type { AttachmentService, DraftReference, PreparedAttachments } from "../../core/attachments/index.ts";
import { sendIds, sendMarker, withoutSendMarkers } from "../../core/attachments/send-markers.ts";
import type { ExtensionContext } from "../../core/pi/index.ts";
import type { TranscriptIndex } from "../../core/sessions/index.ts";
import type { Budget, LineRange } from "../../core/types.ts";
import type { PathCompletion, WorkspaceService } from "../../core/workspace/index.ts";
import { renderAttachmentContext, validateRange, visibleReference } from "./service.ts";

export { sendIds, sendMarker, withoutSendMarkers } from "../../core/attachments/send-markers.ts";

type ProviderFactory = Parameters<ExtensionContext["ui"]["addAutocompleteProvider"]>[0];
export type AttachmentAutocompleteProvider = ReturnType<ProviderFactory>;
type Item = Parameters<AttachmentAutocompleteProvider["applyCompletion"]>[3];
/**
 * `inline` (additive, native TUI only): the exact readable `@[path]` token this occurrence had in
 * the draft. Visible/canonical chat shows exactly the token; only the model
 * context replaces it in situ with the authorized body. Absent: legacy appended reference label.
 */
export type AttachmentVisiblePart = string | { readonly referenceIndex: number; readonly inline?: string };
export interface InlineSlot { readonly start: number; readonly end: number; readonly token: string; readonly reference: DraftReference }
/** Status suffix (`(truncated: …)`, `(unavailable; omitted)`, …) the service appended to a label. */
export function referenceStatus(reference: DraftReference, label: string): string {
  const base = visibleReference(reference);
  return label.startsWith(base) ? label.slice(base.length) : "";
}
/** Visible text of one part: the exact inline token, or the legacy full label. Inline status stays model-only. */
export function visiblePart(part: AttachmentVisiblePart, labels: readonly string[]): string {
  if (typeof part === "string") return part;
  return part.inline === undefined ? labels[part.referenceIndex]! : part.inline;
}

export interface AttachmentSendManifest {
  readonly version: 1;
  readonly receivingId: string;
  readonly sendId: string;
  /** Supplied only by the managed host adapter, never inferred from prompt text. */
  readonly inputId?: string;
  readonly references: readonly DraftReference[];
  readonly budget: Budget;
  readonly queuedDraftIds?: readonly string[];
  readonly queuedReferences?: readonly { readonly draftId: string; readonly referenceIndex: number }[];
  readonly visibleParts?: readonly AttachmentVisiblePart[];
  /** Additive: set only by explicit picker sends. Absent means strict (legacy/managed/RPC). */
  readonly skipUnavailable?: true;
  /** Additive native recovery lineage: the send key this explicit recovery was rebuilt from. */
  readonly recoveredFrom?: string;
}
export interface AttachmentComposerOptions {
  readonly receivingId: string;
  readonly workspace: Pick<WorkspaceService, "currentWorkingCopy" | "completeReadablePaths">;
  readonly transcripts: Pick<TranscriptIndex, "findVisibleThreads">;
  readonly attachments: AttachmentService;
  readonly budget: Budget;
  readonly id?: () => string;
  readonly onDraftsChanged?: () => void;
  /** Native Pi has no observable preflight failure/cancel receipt: never reserve implicitly. */
  readonly queueMode?: "exclusive" | "until-persisted";
  readonly signal?: AbortSignal;
}
interface Draft { token: string; label: string; reference: Promise<DraftReference> }
type Candidate = { kind: "file"; path: PathCompletion; range?: LineRange } | { kind: "thread"; sourceId: string };
const draftPattern = /\[\[attach:([a-zA-Z0-9-]+)\]\](?::(\d+)(?:-(\d*))?)?/g;
export const SEND_ENTRY_TYPE = "context-attachments.send.v1";
export const REJECTED_ENTRY_TYPE = "context-attachments.rejected.v1";
export const ABANDONED_ENTRY_TYPE = "context-attachments.abandoned.v1";
function rangeSuffix(input: string): { path: string; range?: LineRange } {
  const match = /:(\d+)(?:-(\d*))?$/.exec(input);
  if (!match) return { path: input };
  const range: LineRange = { startLine: Number(match[1]), ...(match[2] ? { endLine: Number(match[2]) } : {}) };
  validateRange(range);
  return { path: input.slice(0, match.index), range };
}
function unquote(path: string): string {
  if (!path.startsWith('"')) return path;
  return JSON.parse(path.endsWith('"') && path.length > 1 ? path : path + '"') as string;
}
function prefixAt(before: string, force: boolean): { prefix: string; query: string; kind: "file" | "thread"; range?: LineRange } | undefined {
  const thread = /(?:^|\s)(@thread(?::|\s+)?([^\n]*))$/.exec(before);
  if (thread) return { prefix: thread[1]!, query: thread[2]!.trim(), kind: "thread" };
  const match = /(?:^|\s)(@"(?:[^"\\]|\\.)*(?:"(?::\d+(?:-\d*)?)?)?|@[^\s]*|"[^"]*|[^\s]*)$/.exec(before);
  if (!match || (!force && !match[1]!.startsWith("@"))) return undefined;
  const prefix = match[1]!;
  const parsed = rangeSuffix(prefix.replace(/^@/, ""));
  return { prefix, query: unquote(parsed.path), kind: "file", ...(parsed.range ? { range: parsed.range } : {}) };
}

/** No native provider calls: even its forced bare-path fallback can enumerate the host filesystem. */
export function createAttachmentComposer(options: AttachmentComposerOptions) {
  const id = options.id ?? randomUUID;
  const drafts = new Map<string, Draft>();
  const candidates = new Map<string, Candidate>();
  const manifests = new Map<string, AttachmentSendManifest>();
  const reservedDraftIds = new Map<string, string>();
  const managedInputs = new Map<string, string>();
  const cancelledInputs = new Set<string>();
  const acknowledgedSends = new Set<string>();
  const abandonedSends = new Set<string>();
  let disposed = false;
  const active = (): boolean => !disposed && !options.signal?.aborted;
  function requireActive(): void { if (!active()) throw new Error("Attachment composer binding is stale"); }
  function releaseReservations(sendId: string): void {
    for (const [draftId, owner] of reservedDraftIds) if (owner === sendId) reservedDraftIds.delete(draftId);
  }
  function requireUncancelled(inputId: string | undefined): void {
    requireActive();
    if (inputId && cancelledInputs.has(inputId)) throw new Error("Managed attachment input was cancelled; retry with a new input ID");
  }
  function addDraft(label: string, reference: Promise<DraftReference>): string {
    requireActive();
    const key = id();
    if (!/^[a-zA-Z0-9-]+$/.test(key)) throw new Error("Invalid draft ID");
    const token = `[[attach:${key}]]`;
    // Selection starts capture immediately; a failed capture is reported when the draft is sent.
    void reference.catch(() => {});
    drafts.set(key, { token, label, reference });
    options.onDraftsChanged?.();
    return token;
  }
  function addReference(reference: DraftReference, label = visibleReference(reference)): string {
    return addDraft(label, Promise.resolve(structuredClone(reference)));
  }
  function captureThread(sourceId: string): string {
    requireActive();
    return addDraft(`thread ${sourceId} (immutable snapshot)`, options.attachments.captureThread(options.receivingId, sourceId, options.budget)
      .then((snapshot): DraftReference => { requireActive(); return { kind: "thread", snapshotId: snapshot.id }; }));
  }
  const provider: AttachmentAutocompleteProvider = {
    triggerCharacters: ["@", "/", '"'],
    shouldTriggerFileCompletion(lines, line, col) {
      try { return Boolean(prefixAt((lines[line] ?? "").slice(0, col), true)); }
      catch { return false; }
    },
    async getSuggestions(lines, line, col, request) {
      if (!active() || request.signal.aborted) return null;
      let parsed: ReturnType<typeof prefixAt>;
      try { parsed = prefixAt((lines[line] ?? "").slice(0, col), request.force ?? false); }
      catch { return null; }
      if (!parsed) return null;
      if (candidates.size > 512) candidates.clear();
      const items: Item[] = [];
      if (parsed.kind === "thread") {
        const threads = await options.transcripts.findVisibleThreads(options.receivingId, parsed.query, 40);
        for (const thread of threads) {
          const value = `thread-${id()}`;
          candidates.set(value, { kind: "thread", sourceId: thread.agentId });
          items.push({ value, label: thread.title, description: `${thread.workspaceId} · ${thread.status} · ${thread.agentId}` });
        }
      } else {
        const paths = await options.workspace.completeReadablePaths(options.receivingId, parsed.query, 40);
        for (const path of paths) {
          const value = `file-${id()}`;
          candidates.set(value, { kind: "file", path, ...(parsed.range ? { range: parsed.range } : {}) });
          items.push({ value, label: path.display, description: path.directory ? "directory" : `${path.file.rootId}${parsed.range ? ` · lines ${parsed.range.startLine}-${parsed.range.endLine ?? "EOF"}` : ""}` });
        }
      }
      if (!active() || request.signal.aborted) return null;
      return { items, prefix: parsed.prefix };
    },
    applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
      if (!active()) return { lines, cursorLine, cursorCol };
      const candidate = candidates.get(item.value);
      if (!candidate) return { lines, cursorLine, cursorCol };
      let replacement: string;
      if (candidate.kind === "thread") replacement = captureThread(candidate.sourceId) + " ";
      else if (candidate.path.directory) replacement = `@${JSON.stringify(candidate.path.file.path.endsWith("/") ? candidate.path.file.path : candidate.path.file.path + "/")}`;
      else {
        // Resolve the copy asynchronously without blocking Pi's synchronous completion application.
        const reference = options.workspace.currentWorkingCopy(options.receivingId).then((copy): DraftReference => ({
          kind: "file", file: candidate.path.file, copyId: copy.id, ...(candidate.range ? { range: candidate.range } : {}),
        }));
        replacement = addDraft(`file ${JSON.stringify(candidate.path.file.path)}${candidate.range ? `:${candidate.range.startLine}-${candidate.range.endLine ?? "EOF"}` : ""}`, reference) + " ";
      }
      const updated = [...lines];
      const original = lines[cursorLine] ?? "";
      updated[cursorLine] = original.slice(0, cursorCol - prefix.length) + replacement + original.slice(cursorCol);
      return { lines: updated, cursorLine, cursorCol: cursorCol - prefix.length + replacement.length };
    },
  };
  return {
    dispose(): void {
      disposed = true;
      candidates.clear();
      drafts.clear();
      reservedDraftIds.clear();
    },
    provider,
    addReference,
    captureThread,
    drafts(text: string): readonly { token: string; label: string }[] {
      return [...text.matchAll(draftPattern)].map((match) => {
        const draft = drafts.get(match[1]!);
        return { token: match[0], label: draft?.label ?? "unknown draft (reselect attachment)" };
      });
    },
    remove(text: string, token: string): string { return text.replace(token, ""); },
    remember(manifest: AttachmentSendManifest): void {
      if (abandonedSends.has(manifest.sendId)) return;
      if (manifest.version !== 1 || manifest.receivingId !== options.receivingId || !Array.isArray(manifest.references)) throw new Error("Invalid attachment send manifest");
      sendMarker(manifest.sendId);
      const existing = manifests.get(manifest.sendId);
      if (existing && JSON.stringify(existing) !== JSON.stringify(manifest)) throw new Error("Conflicting attachment send manifest");
      if (manifest.inputId !== undefined) {
        if (!manifest.inputId || typeof manifest.inputId !== "string") throw new Error("Invalid managed attachment input ID");
        const prior = managedInputs.get(manifest.inputId);
        if (prior && prior !== manifest.sendId) throw new Error("Managed input ID is bound to another attachment send");
        managedInputs.set(manifest.inputId, manifest.sendId);
      }
      manifests.set(manifest.sendId, structuredClone(manifest));
    },
    async queuedDrafts() {
      return options.attachments.draftReferences ? options.attachments.draftReferences(options.receivingId) : [];
    },
    async removeQueuedDraft(draftId: string): Promise<void> {
      await options.attachments.removeDraftReference?.(options.receivingId, draftId);
      reservedDraftIds.delete(draftId);
    },
    async acknowledge(manifest: AttachmentSendManifest, entryId: string): Promise<void> {
      await options.attachments.acknowledgeSend(options.receivingId, manifest.sendId, entryId);
      acknowledgedSends.add(manifest.sendId);
      await options.attachments.consumeDraftReferences?.(options.receivingId, manifest.sendId, manifest.queuedDraftIds ?? []);
      releaseReservations(manifest.sendId);
    },
    releasePrepared(manifest: AttachmentSendManifest): void {
      if (acknowledgedSends.has(manifest.sendId)) return;
      releaseReservations(manifest.sendId);
      manifests.delete(manifest.sendId);
      if (manifest.inputId && managedInputs.get(manifest.inputId) === manifest.sendId) managedInputs.delete(manifest.inputId);
    },
    abandonPrepared(manifest: AttachmentSendManifest): void {
      if (acknowledgedSends.has(manifest.sendId)) return;
      abandonedSends.add(manifest.sendId);
      releaseReservations(manifest.sendId);
      manifests.delete(manifest.sendId);
      // Cleanup belongs to this captured send, not whichever attempt now uses its InputId.
      if (manifest.inputId && managedInputs.get(manifest.inputId) === manifest.sendId) {
        managedInputs.delete(manifest.inputId);
        cancelledInputs.delete(manifest.inputId);
      }
    },
    cancelInput(inputId: string, persistedSendIds: readonly string[] = []): void {
      const sendId = managedInputs.get(inputId);
      // An unrelated/retired cancellation cannot create a tombstone for a future attempt.
      if (!sendId || abandonedSends.has(sendId)) return;
      cancelledInputs.add(inputId);
      if (!acknowledgedSends.has(sendId) && !persistedSendIds.includes(sendId)) releaseReservations(sendId);
    },
    async prepareInput(text: string, identity?: { readonly inputId: string }): Promise<{ text: string; manifest: AttachmentSendManifest; prepared: PreparedAttachments } | undefined> {
      const inputId = identity?.inputId;
      requireUncancelled(inputId);
      if (inputId !== undefined && (!inputId || managedInputs.has(inputId))) throw new Error("Managed attachment input ID is invalid or already prepared");
      // With no managed context, this fresh send token identifies only this invocation, not its text.
      const sendId = id();
      if (inputId) managedInputs.set(inputId, sendId);
      try {
      if (sendIds(text).length) throw new Error("Attachment send markers are reserved; retry the original draft with a stable host send ID");
      const references: DraftReference[] = [];
      // Parse original text once, never parse @ characters inside rendered provenance a second time.
      const pattern = /\[\[attach:([a-zA-Z0-9-]+)\]\](?::(\d+)(?:-(\d*))?)?|(^|\s)(@"(?:[^"\\]|\\.)*"(?::\d+(?:-\d*)?)?|@[^\s]+)/g;
      const parts: (string | { readonly referenceIndex: number })[] = [];
      let offset = 0;
      for (const match of text.matchAll(pattern)) {
        let reference: DraftReference;
        if (match[1]) {
          const draft = drafts.get(match[1]);
          if (!draft) throw new Error("Unknown attachment draft; reselect it");
          reference = await draft.reference;
          if (match[2]) {
            if (reference.kind !== "file") throw new Error("Line ranges apply only to files");
            const range = { startLine: Number(match[2]), ...(match[3] ? { endLine: Number(match[3]) } : {}) };
            validateRange(range);
            reference = { ...reference, range };
          }
        } else {
          const raw = match[5]!;
          if (raw.startsWith("@thread")) throw new Error("Select an @thread suggestion to capture its endpoint");
          const parsed = rangeSuffix(raw.slice(1));
          const path = unquote(parsed.path);
          const matches = (await options.workspace.completeReadablePaths(options.receivingId, path, 100))
            .filter((candidate) => !candidate.directory && candidate.file.path === path);
          if (matches.length !== 1) throw new Error("Attachment path is inaccessible or ambiguous; select a scoped suggestion");
          const copy = await options.workspace.currentWorkingCopy(options.receivingId);
          reference = { kind: "file", file: matches[0]!.file, copyId: copy.id, ...(parsed.range ? { range: parsed.range } : {}) };
        }
        parts.push(text.slice(offset, match.index) + (match[4] ?? ""), { referenceIndex: references.length });
        references.push(reference);
        offset = match.index + match[0].length;
      }
      parts.push(text.slice(offset));
      const queued = options.attachments.draftReferences ? await options.attachments.draftReferences(options.receivingId) : [];
      const selected = queued.filter((draft) => options.queueMode === "until-persisted" || !reservedDraftIds.has(draft.id));
      const queuedReferences: { draftId: string; referenceIndex: number }[] = [];
      for (const draft of selected) {
        if (!references.some((reference) => JSON.stringify(reference) === JSON.stringify(draft.reference))) {
          parts.push("\n", { referenceIndex: references.length });
          queuedReferences.push({ draftId: draft.id, referenceIndex: references.length });
          references.push(draft.reference);
        }
      }
      if (!references.length) {
        if (inputId) managedInputs.delete(inputId);
        return undefined;
      }
      requireUncancelled(inputId);
      const manifest: AttachmentSendManifest = { version: 1, receivingId: options.receivingId, sendId, ...(inputId ? { inputId } : {}), references, budget: structuredClone(options.budget), queuedDraftIds: selected.map((draft) => draft.id), queuedReferences, visibleParts: parts };
      sendMarker(sendId);
      // Claim before awaiting preparation; concurrent preflights cannot reserve the same queued map.
      if (options.queueMode !== "until-persisted") selected.forEach((draft) => reservedDraftIds.set(draft.id, sendId));
      const prepared = await options.attachments.prepareForSend(options.receivingId, sendId, references, options.budget);
      requireUncancelled(inputId);
      if (prepared.visibleReferences.length !== references.length) throw new Error("Attachment service returned incomplete visible reference status");
      const rendered = parts.map((part) => typeof part === "string" ? part : prepared.visibleReferences[part.referenceIndex]!).join("");
      manifests.set(sendId, manifest);
      return { text: `${rendered}\n\n${sendMarker(sendId)}`, manifest: structuredClone(manifest), prepared };
      } catch (error) {
        releaseReservations(sendId);
        if (inputId && managedInputs.get(inputId) === sendId) managedInputs.delete(inputId);
        throw error;
      }
    },
    /**
     * Interactive native flow: references come only from explicit picker DTOs, never from
     * parsing `text`. Typed/pasted mentions stay prose. Unavailable ordinary sources are
     * skipped by the service (`skipped` indices); integrity/lifecycle errors still throw.
     */
    async prepareSelected(text: string, selected: readonly DraftReference[], inline: readonly InlineSlot[] = []): Promise<{ text: string; manifest: AttachmentSendManifest; prepared: PreparedAttachments } | undefined> {
      requireActive();
      if (sendIds(text).length) throw new Error("Attachment send markers are reserved");
      if (selected.length > 128 || inline.length > 128) throw new Error("Too many selected attachments");
      const sendId = id();
      const references: DraftReference[] = [];
      const parts: AttachmentVisiblePart[] = [];
      // Inline slots: split the draft at each explicit token; identical references share one index
      // (so one body), every occurrence keeps its own readable token.
      let offset = 0;
      for (const slot of [...inline].sort((a, b) => a.start - b.start)) {
        if (slot.start < offset || slot.end > text.length || text.slice(slot.start, slot.end) !== slot.token) throw new Error("Invalid inline attachment layout");
        let index = references.findIndex((other) => JSON.stringify(other) === JSON.stringify(slot.reference));
        if (index < 0) { index = references.length; references.push(structuredClone(slot.reference)); }
        parts.push(text.slice(offset, slot.start), { referenceIndex: index, inline: slot.token });
        offset = slot.end;
      }
      parts.push(text.slice(offset));
      for (const reference of selected) {
        if (references.some((other) => JSON.stringify(other) === JSON.stringify(reference))) continue;
        parts.push("\n", { referenceIndex: references.length });
        references.push(structuredClone(reference));
      }
      const queued = options.attachments.draftReferences ? await options.attachments.draftReferences(options.receivingId) : [];
      requireActive();
      const queuedReferences: { draftId: string; referenceIndex: number }[] = [];
      for (const draft of queued) {
        if (references.some((reference) => JSON.stringify(reference) === JSON.stringify(draft.reference))) continue;
        parts.push("\n", { referenceIndex: references.length });
        queuedReferences.push({ draftId: draft.id, referenceIndex: references.length });
        references.push(draft.reference);
      }
      if (!references.length) return undefined;
      if (references.length > 128) throw new Error("Too many attachments for one send");
      sendMarker(sendId);
      const manifest: AttachmentSendManifest = { version: 1, receivingId: options.receivingId, sendId, references, budget: structuredClone(options.budget),
        queuedDraftIds: queued.map((draft) => draft.id), queuedReferences, visibleParts: parts, skipUnavailable: true };
      const prepared = await options.attachments.prepareForSend(options.receivingId, sendId, references, options.budget, { ...(options.signal ? { signal: options.signal } : {}), skipUnavailable: true });
      requireActive();
      if (prepared.visibleReferences.length !== references.length || (prepared.skipped ?? []).some((index) => !Number.isSafeInteger(index) || index < 0 || index >= references.length)) {
        throw new Error("Attachment service returned incomplete visible reference status");
      }
      const rendered = parts.map((part) => visiblePart(part, prepared.visibleReferences)).join("");
      manifests.set(sendId, manifest);
      return { text: `${rendered}\n\n${sendMarker(sendId)}`, manifest: structuredClone(manifest), prepared };
    },
    async contextFor(text: string): Promise<string> {
      const ids = sendIds(text);
      if (!ids.length) return text;
      if (ids.length !== 1) throw new Error("A user entry must have exactly one attachment send key");
      const manifest = manifests.get(ids[0]!);
      if (!manifest) throw new Error("Missing attachment send manifest; refusing unreconciled context");
      const prepared = await options.attachments.prepareForSend(options.receivingId, manifest.sendId, manifest.references, manifest.budget);
      const context = renderAttachmentContext(prepared.blocks);
      return `${withoutSendMarkers(text)}${context ? `\n\n${context}` : ""}`;
    },
  };
}
