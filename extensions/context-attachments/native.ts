import { randomUUID } from "node:crypto";
import type { NativeRegistration, ExtensionContext } from "../../core/pi/index.ts";
import type { HarnessRuntime } from "../../core/runtime/index.ts";
import type { NativeHostPorts } from "../../core/runtime/native-services.ts";
import type { DraftReference, PreparedAttachments } from "../../core/attachments/index.ts";
import { createAttachmentComposer, referenceStatus, sendIds, sendMarker, visiblePart, withoutSendMarkers } from "./composer.ts";
import type { AttachmentAutocompleteProvider, AttachmentSendManifest, AttachmentVisiblePart } from "./composer.ts";
import { renderAttachmentContext } from "./service.ts";
import { parseInlineReferences } from "./inline.ts";
import { nativeEntryFingerprint, readNativePersistenceProof } from "./native-persistence.ts";
import { createAttachmentPicker, displaySafe, parseTrigger } from "./picker.ts";
import { markBareAtFirst, mergeWithLeadingRows, scopedAutocomplete } from "../../core/pi/scoped-autocomplete.ts";
import type { AttachmentPicker, DraftFence } from "./picker.ts";
import { registerGeneratedDraftEditor } from "../../core/pi/attachment-draft.ts";
import { FETCH_TIMEOUT_MS, FetchContextError, fetchContextPage, parseTarget, raceAbort, redactUrl } from "./fetch.ts";
import type { FetchContextOptions } from "./fetch.ts";
import { registerSendMarkerDisplay } from "./display.ts";

export const NATIVE_SEND_ENTRY_TYPE = "context-attachments.native-send.v1";
export const NATIVE_REJECTED_ENTRY_TYPE = "context-attachments.native-rejected.v1";
/** Durable "already auto-restored" marks: rejected-draft IDs (older sessions may also hold send IDs). */
export const NATIVE_RESTORED_ENTRY_TYPE = "context-attachments.native-restored.v1";
const BUDGET = { maxBytes: 128 * 1024, maxTokens: 24000 };
interface NativeSend {
  readonly version: 1;
  readonly sessionId: string;
  readonly manifest: AttachmentSendManifest;
  readonly visibleReferences: readonly string[];
}
interface NativeRestored { readonly version: 1; readonly sessionId: string; readonly ids: readonly string[] }
interface RejectedInput { readonly id: string; readonly receivingId: string; readonly text: string }
const textContent = (content: string | readonly { readonly type: string; readonly text?: string }[]): string =>
  typeof content === "string" ? content : content.filter((part) => part.type === "text").map((part) => part.text ?? "").join("\n");
const referenceKey = (reference: DraftReference): string => JSON.stringify(reference);

function createNativeController(runtime: HarnessRuntime, host: NativeHostPorts, restored: Set<string>, notifiedLegacySessions: Set<string>) {
  const receivingId = runtime.scope.agentId;
  const composer = createAttachmentComposer({ receivingId, workspace: runtime.workspace, transcripts: runtime.transcripts,
    attachments: runtime.attachments, budget: BUDGET, queueMode: "until-persisted", signal: host.signal });
  const manifests = new Map<string, AttachmentSendManifest>();
  const statuses = new Map<string, readonly string[]>();
  const owners = new Map<string, string>();
  const acknowledged = new Map<string, string>();
  /** Send ID → first durable user entry whose ledger acknowledgement failed (binding-local). */
  const failures = new Map<string, string>();
  let sequence: Promise<void> = Promise.resolve();
  let disposed = false;
  let notices: readonly string[] = [];
  /** Interactive TUI root only; RPC/headless keep the legacy composer/text flow unchanged. */
  const interactive = host.context.mode === "tui" && host.context.hasUI;
  function notifyLegacyOmission(manifest: AttachmentSendManifest, prepared: PreparedAttachments): void {
    if (!interactive || !live() || notifiedLegacySessions.has(host.binding.id)) return;
    if (!prepared.skipReasons?.some(({ index, reason }) => reason === "legacy-prior-root" && prepared.skipped?.includes(index) && manifest.references[index]?.kind === "thread")) return;
    notifiedLegacySessions.add(host.binding.id);
    try { host.context.ui.notify("An earlier Pi session attachment was omitted. To attach it again, recapture it via @ → Threads. Saved text is unchanged.", "warning"); }
    catch { /* UI notification failure must not withhold the remaining authorized attachments. */ }
  }
  const picker: AttachmentPicker | undefined = interactive ? createAttachmentPicker({
    // The request signal stays local: the workspace call is not cancellable across the worker broker.
    // Native interactive suggestions hide dot-prefixed files/folders; other callers keep the default.
    // Typed `@[path]` uses the exact-identity mode; suggestions stay fuzzy.
    completePaths: (query, limit, options) => runtime.workspace.completeReadablePaths(receivingId, query, limit, { match: options?.match ?? "name-or-path", hidden: "exclude", ...(options?.kind ? { kind: options.kind } : {}) }),
    // One metadata call bound to Pi's canonical cwd; adapters without the hook show no preview.
    previewFiles: async (preferred, limit, signal) => await runtime.workspace.previewReadableFiles?.(receivingId, { cwd: host.binding.cwd, preferred, limit, signal, hidden: "exclude" }) ?? [],
    // Metadata-only copy ID for pick confirmation and exact lookups; legacy adapters fall back.
    currentCopyId: async () => runtime.workspace.currentWorkingCopyId ? await runtime.workspace.currentWorkingCopyId(receivingId) : (await runtime.workspace.currentWorkingCopy(receivingId)).id,
    async findThreads(query, limit, signal) {
      // The transcript broker call is not cancellable; the signal bounds publication on both sides.
      signal?.throwIfAborted();
      const threads = await runtime.transcripts.findVisibleThreads(receivingId, query, limit);
      signal?.throwIfAborted();
      return threads.filter((thread) => thread.agentId !== receivingId);
    },
    async threadRestriction() {
      return runtime.transcripts.threadRestriction?.(receivingId);
    },
    async captureThread(sourceId) {
      requireActive();
      const snapshot = await runtime.attachments.captureThread(receivingId, sourceId, BUDGET);
      requireActive();
      return { kind: "thread", snapshotId: snapshot.id };
    },
    skills: () => host.pi.getCommands().filter((command) => command.source === "skill" && command.name.startsWith("skill:"))
      .map((command) => command.name.slice("skill:".length)).filter(Boolean),
    openFetch: (fence) => openFetch(fence),
    draftFence: () => draftFence(),
    async choose(title, options) {
      if (!live()) return undefined;
      const choice = await host.context.ui.select(title, [...options], { signal: host.signal });
      return live() ? choice : undefined;
    },
    live,
    report: (error, flow) => { if (!disposed) host.context.ui.notify(`${flow ?? "Attachment"} failed: ${safeError(error)}`, "error"); },
  }) : undefined;
  /** Same binding, same session ID/file: dialogs re-check this after every await. */
  function live(): boolean {
    return !disposed && !host.signal.aborted && host.history.sessionManager.getSessionId() === host.binding.id && host.history.sessionManager.getSessionFile() === host.binding.file;
  }
  function bindingUnchanged(): void {
    requireActive();
    if (host.history.sessionManager.getSessionId() !== host.binding.id || host.history.sessionManager.getSessionFile() !== host.binding.file) throw new Error("Session binding changed");
  }
  /** Current root/trust/profile policy and copy; fetch consent never bypasses network policy. */
  /** Synchronous part of the Fetch gate: binding, trust and the single network capability. */
  function fetchGate(): void {
    bindingUnchanged();
    if (!host.context.isProjectTrusted()) throw new Error("Project is not trusted");
    if (runtime.native?.contextFetchAllowed?.() !== true) throw new Error("Network access is not approved for this session: attachment Fetch is disabled for this launch (PI_CONTEXT_FETCH=0) or unavailable outside a trusted interactive session (shell networking unchanged)");
  }
  async function fetchAuthority(): Promise<{ copyId: string; copyRevision: string; policyRevision: string }> {
    fetchGate();
    const [copy, policy] = await Promise.all([runtime.workspace.currentWorkingCopy(receivingId), runtime.policy.effective(receivingId)]);
    // Everything can change while awaiting: recheck binding and trust afterwards too.
    bindingUnchanged();
    if (!host.context.isProjectTrusted()) throw new Error("Project is not trusted");
    // Network: the composition port is the single mandatory gate (on by default; PI_CONTEXT_FETCH=0 opts out).
    // Shell command networking never grants or bypasses it.
    if (policy.agentId !== receivingId) throw new Error("Fetch authority changed; try again");
    fetchGate();
    return { copyId: copy.id, copyRevision: copy.revision, policyRevision: policy.revision };
  }
  /** Invalidated synchronously by every interactive submission: async results never reach a newer/sent draft. */
  let inputEpoch = 0;
  /**
   * Fence acquired synchronously: binding + input epoch now; `capture()` pins the exact draft
   * (public getEditorText; may expand paste markers). Insertion pastes at the live caret only
   * while all three are unchanged; a newer/sent draft is never touched. The token is always
   * surrounded by spaces (caret position is not public), so it never glues to adjacent words.
   */
  function draftFence(): DraftFence | undefined {
    if (!live() || !interactive) return undefined;
    const epoch = inputEpoch;
    const ui = host.context.ui;
    let captured: string | undefined;
    const valid = (): boolean => live() && epoch === inputEpoch && captured !== undefined && ui.getEditorText() === captured;
    return {
      capture() { if (captured === undefined && live() && epoch === inputEpoch) captured = ui.getEditorText(); },
      valid,
      insert(token) {
        if (!valid()) return false;
        ui.pasteToEditor(` ${token} `);
        const after = ui.getEditorText();
        // Stock editors may silently ignore a paste (e.g. no focused editor): success only if the
        // exact token is now in the draft. Never rewrite the whole draft as a fallback.
        if (after === captured || !after.includes(token)) return false;
        captured = after;
        // Pi's `pasteToEditor` feeds the editor directly (no terminal-dispatch repaint), so an
        // async insertion stays invisible until the next keystroke. Clearing an unused status
        // key is a public no-op that always requests a render. Best-effort: a repaint failure
        // never fails or revokes the already-present token.
        try { ui.setStatus("context-attachments:editor-redraw", undefined); } catch { /* repaint is cosmetic */ }
        return true;
      },
    };
  }
  async function openFetch(fence: DraftFence): Promise<void> {
    const ui = host.context.ui;
    if (!live()) return;
    const raw = await ui.input("Fetch URL", "https://example.com/page", { signal: host.signal });
    if (!live()) return;
    if (raw !== undefined && !raw.trim()) { ui.notify("Fetch not attached: no URL entered.", "warning"); return; }
    if (!raw?.trim()) return;
    // Fail-closed fence only up to the field's return (e.g. a session switch while it was open).
    if (!fence.valid()) { ui.notify("Fetch not attached: the draft changed or was sent meanwhile.", "warning"); return; }
    // Synchronous checks before anything is inserted: public-HTTPS URL rules and the Fetch gate.
    const url = parseTarget(raw);
    fetchGate();
    if (!picker) return;
    // Pending inline token, pasted now (before any await). It is bound to a promise that resolves
    // only to the stored page; failure rejects it (tombstone: token stays inert prose). After the
    // insert, the draft is the user's: it is never compared, rewritten or relabelled again.
    let commit!: (reference: DraftReference) => void, revoke!: (error: Error) => void;
    const reference = new Promise<DraftReference>((resolve, reject) => { commit = resolve; revoke = reject; });
    const token = picker.bindTyped("fetch", redactUrl(url.href), reference);
    if (!token) throw new Error("Too many attachment references in this session");
    let inserted = false;
    try { inserted = fence.insert(token); }
    finally { if (!inserted) revoke(new Error("Fetch token was not inserted")); }
    // Refused paste: no request, no silent attachment.
    if (!inserted) { ui.notify("Fetch not started: the editor did not accept the attachment token.", "warning"); return; }
    // Submitting the field is consent for exactly this one request; no preview or second approval.
    // The whole pending work (authority, transport, storage) shares one bound and the binding's signal.
    const controller = new AbortController();
    const onAbort = () => controller.abort(new FetchContextError("Fetch cancelled."));
    if (host.signal.aborted) onAbort(); else host.signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(new FetchContextError(`Fetch timed out: ${displaySafe(redactUrl(url.href), 120)}`)), FETCH_TIMEOUT_MS);
    const bounded = <T>(work: Promise<T>): Promise<T> => raceAbort(work, controller.signal, () => controller.signal.reason instanceof Error ? controller.signal.reason : new FetchContextError("Fetch cancelled."));
    try {
      const before = await bounded(fetchAuthority());
      const same = async (): Promise<void> => {
        const now = await fetchAuthority();
        if (now.copyId !== before.copyId || now.copyRevision !== before.copyRevision || now.policyRevision !== before.policyRevision) throw new Error("Policy or working copy changed during fetch");
      };
      // Fit the body to the send budget (byte-conservative: the default token counter counts bytes),
      // which is also within the store's generated maximum; larger bodies would be truncated at send anyway.
      const maxTextBytes = Math.min(BUDGET.maxBytes, BUDGET.maxTokens);
      const page = await fetchContextPage(url.href, { signal: controller.signal, authorize: same, maxTextBytes, timeoutMs: FETCH_TIMEOUT_MS, ...fetchTransports.get(runtime) });
      await bounded(same());
      const shown = displaySafe(redactUrl(page.url), 120);
      // Truncation is recorded in the stored title/body (the early token cannot know it).
      const stored = await bounded(runtime.attachments.storeGenerated({ ownerId: receivingId, title: `Fetched ${shown}${page.truncated ? " (truncated)" : ""}`, text: page.text,
        source: { producer: "context-fetch", copyId: before.copyId, revision: before.copyRevision, policyRevision: before.policyRevision } }));
      // Exact binding (ID/file), not only abort: no late activation after reload/session switch.
      if (!live() || controller.signal.aborted) throw new FetchContextError("Fetch cancelled.");
      // Pinned body: send/retry/replay reauthorize the stored attachment and never re-fetch.
      commit({ kind: "generated", attachmentId: stored.id });
    } catch (error) {
      revoke(error instanceof Error ? error : new Error(String(error)));
      if (live()) ui.notify(`Fetch failed: ${safeError(error)}. ${displaySafe(token, 200)} stays in the draft as plain text and attaches nothing.`, "warning");
    } finally {
      clearTimeout(timer);
      host.signal.removeEventListener("abort", onAbort);
    }
  }
  /** Strict unless this exact persisted manifest was created as a partial (picker) send. */
  function sendOptions(manifest: AttachmentSendManifest): { signal: AbortSignal; skipUnavailable?: boolean } {
    return { signal: host.signal, ...(manifest.skipUnavailable === true ? { skipUnavailable: true } : {}) };
  }
  function requireActive(): void {
    if (disposed || host.signal.aborted) throw new Error("Native attachment binding is stale");
  }
  function readManifests(): ReturnType<ExtensionContext["sessionManager"]["getEntries"]> {
    const entries = host.history.sessionManager.getEntries();
    for (const entry of entries) {
      if (entry.type !== "custom" || entry.customType !== NATIVE_SEND_ENTRY_TYPE || !entry.data || typeof entry.data !== "object") continue;
      const record = entry.data as NativeSend;
      if (record.version !== 1 || record.sessionId !== host.binding.id) continue;
      const manifest = record.manifest;
      if (!manifest || manifest.version !== 1 || manifest.receivingId !== receivingId || manifest.inputId !== undefined ||
        !Array.isArray(manifest.references) || manifest.references.length > 128 || !manifest.budget ||
        !Array.isArray(manifest.visibleParts) || !Array.isArray(manifest.queuedDraftIds) || !Array.isArray(manifest.queuedReferences) ||
        !Array.isArray(record.visibleReferences) || record.visibleReferences.length !== manifest.references.length || record.visibleReferences.some((reference) => typeof reference !== "string" || !reference)) {
        throw new Error("Invalid native attachment manifest");
      }
      sendMarker(manifest.sendId);
      for (const part of manifest.visibleParts) {
        if (typeof part !== "string" && (!part || !Number.isSafeInteger(part.referenceIndex) || part.referenceIndex < 0 || part.referenceIndex >= manifest.references.length ||
          (part.inline !== undefined && (typeof part.inline !== "string" || !part.inline.startsWith("@["))))) throw new Error("Invalid native attachment reference layout");
      }
      if (manifest.skipUnavailable !== undefined && manifest.skipUnavailable !== true) throw new Error("Invalid native attachment skip mode");
      if (manifest.recoveredFrom !== undefined) {
        if (typeof manifest.recoveredFrom !== "string" || manifest.recoveredFrom === manifest.sendId) throw new Error("Invalid native attachment recovery lineage");
        sendMarker(manifest.recoveredFrom);
      }
      for (const queued of manifest.queuedReferences) {
        if (!queued || !manifest.queuedDraftIds.includes(queued.draftId) || !Number.isSafeInteger(queued.referenceIndex) || queued.referenceIndex < 0 || queued.referenceIndex >= manifest.references.length) throw new Error("Invalid native queued reference");
      }
      const previous = manifests.get(manifest.sendId);
      if (previous && JSON.stringify(previous) !== JSON.stringify(manifest)) throw new Error("Conflicting native attachment send key");
      manifests.set(manifest.sendId, structuredClone(manifest));
      statuses.set(manifest.sendId, [...record.visibleReferences]);
    }
    return entries;
  }
  function reconcile(): Promise<void> {
    const action = async (): Promise<void> => {
      const entries = readManifests();
      // Only these entries' fingerprints are ever compared; the proof still parses and validates all.
      const requested = new Set<string>();
      let pending = false;
      for (const entry of entries) {
        if (entry.type === "custom" && entry.customType === NATIVE_SEND_ENTRY_TYPE) requested.add(entry.id);
        else if (entry.type === "message" && entry.message.role === "user") {
          const ids = sendIds(textContent(entry.message.content));
          if (ids.length) requested.add(entry.id);
          if (ids.some((id) => manifests.has(id) && !acknowledged.has(id))) pending = true;
        }
      }
      if (!pending) return;
      const proof = await readNativePersistenceProof({ file: host.binding.file, sessionId: host.binding.id, ids: requested, async authorize() {
        requireActive();
        if (receivingId !== host.binding.rootAgentId || runtime.scope.rootAgentId !== receivingId ||
          host.history.sessionManager.getSessionId() !== host.binding.id || host.history.sessionManager.getSessionFile() !== host.binding.file) throw new Error("Native persistence binding changed");
        const root = await runtime.sessions.requireAgent(receivingId);
        const policy = await runtime.policy.effective(receivingId);
        if (root.id !== receivingId || root.session.id !== host.binding.id || root.session.file !== host.binding.file || policy.agentId !== receivingId) throw new Error("Native persistence root is not authorized");
        requireActive();
      } });
      if (!proof) return;
      const byId = new Map(entries.map((entry) => [entry.id, entry]));
      const persistedManifests = new Set<string>();
      for (const entry of entries) {
        if (entry.type === "custom" && entry.customType === NATIVE_SEND_ENTRY_TYPE && proof.get(entry.id) === nativeEntryFingerprint(entry)) {
          const record = entry.data as NativeSend;
          if (record.sessionId === host.binding.id) persistedManifests.add(record.manifest.sendId);
        }
      }
      // Pi mutates getEntries() before _persist(), which can fail or buffer indefinitely.
      // Only a complete, matching on-disk manifest AND user entry can own/consume a queue.
      // Iterate file order so the first actually written user wins, not the first in memory.
      // Send-local ledger failures are isolated: the send stays unacknowledged and is recorded
      // against its first durable entry; only that same entry is retried by later passes (a later
      // user with the same marker never acknowledges it). The pass resolves so other sends and
      // new input continue; rendering/restoring that one send fails closed. Global proof failure
      // and abort/dispose still reject or acknowledge nothing.
      const attempted = new Set<string>();
      for (const [entryId, fingerprint] of proof) {
        const entry = byId.get(entryId);
        if (!entry || entry.type !== "message" || entry.message.role !== "user" || nativeEntryFingerprint(entry) !== fingerprint) continue;
        for (const sendId of sendIds(textContent(entry.message.content))) {
          const manifest = manifests.get(sendId);
          if (!manifest || !persistedManifests.has(sendId)) continue;
          if (acknowledged.has(sendId) || attempted.has(sendId)) continue;
          attempted.add(sendId);
          const failed = failures.get(sendId);
          if (failed && failed !== entry.id) continue;
          for (const draftId of manifest.queuedDraftIds ?? []) if (!owners.has(draftId)) owners.set(draftId, sendId);
          try {
            requireActive();
            await runtime.attachments.acknowledgeSend(receivingId, sendId, entry.id);
            await runtime.attachments.consumeDraftReferences?.(receivingId, sendId, manifest.queuedDraftIds ?? []);
            requireActive();
          } catch (error) {
            if (disposed || host.signal.aborted) throw error;
            failures.set(sendId, entry.id);
            continue;
          }
          failures.delete(sendId);
          acknowledged.set(sendId, entry.id);
          // Only proof of the exact persisted manifest + user entry removes that send's snapshot.
        }
      }
    };
    const result = sequence.then(action);
    sequence = result.catch(() => {});
    return result;
  }
  /**
   * Inline (new-format) manifests: removes exactly one `\n\n[context-attachments send:<id>]` (the
   * separator only if present) and keeps every other byte, including text after the marker.
   */
  function stripSendMarker(text: string, sendId: string): string {
    const marker = sendMarker(sendId);
    const at = text.indexOf(marker);
    if (at < 0) return text;
    const start = text.startsWith("\n\n", at - 2) && at >= 2 ? at - 2 : at;
    return text.slice(0, start) + text.slice(at + marker.length);
  }
  function visibleText(manifest: AttachmentSendManifest, references: readonly string[]): string {
    if (references.length !== manifest.references.length) throw new Error("Native attachment status is incomplete");
    return manifest.visibleParts!.map((part) => visiblePart(part, references)).join("");
  }
  /**
   * Rebuilds an explicit recovery's layout from the (possibly edited) restored text. Legacy list
   * references that the user no longer shows are re-displayed (their selection is retained);
   * inline `@[...]` references exist only while their token is in the text, so a deleted inline
   * token drops that reference (indices are remapped; queued references stay legacy).
   */
  function restoredManifest(text: string, original: AttachmentSendManifest): Pick<AttachmentSendManifest, "references" | "visibleParts" | "queuedReferences"> {
    const labels = statuses.get(original.sendId)!;
    const inlineFormat = (original.visibleParts ?? []).some((part) => typeof part !== "string" && part.inline !== undefined);
    // Inline manifests: strip only the marker (and its join separator); every other byte is authored.
    const plain = inlineFormat ? stripSendMarker(text, original.sendId) : withoutSendMarkers(text);
    // Inline tokens: exact, syntactically valid `@[...]` spans only (an escaped/glued/edited token
    // drops its reference). Legacy list labels remain substring needles.
    const needles: { index: number; text: string; inline?: string }[] = [];
    const inlineIndexes = new Set<number>();
    const byToken = new Map<string, number>();
    for (const part of original.visibleParts ?? []) {
      if (typeof part === "string") continue;
      if (part.inline !== undefined) { inlineIndexes.add(part.referenceIndex); if (!byToken.has(part.inline)) byToken.set(part.inline, part.referenceIndex); }
    }
    for (const [index, label] of labels.entries()) if (!inlineIndexes.has(index)) needles.push({ index, text: label });
    const parts: AttachmentVisiblePart[] = [];
    const present = new Set<number>();
    const spans: { start: number; end: number; index: number; inline?: string }[] = [];
    for (const token of parseInlineReferences(plain)) {
      const index = byToken.get(token.token);
      if (index === undefined) continue;
      spans.push({ start: token.start, end: token.end, index, inline: token.token });
    }
    let offset = 0;
    const nextSpan = (from: number) => spans.find((span) => span.start >= from);
    while (offset < plain.length) {
      let best: (typeof needles)[number] | undefined;
      let next = -1;
      const span = nextSpan(offset);
      for (const needle of needles) {
        if (!needle.text) continue;
        const position = plain.indexOf(needle.text, offset);
        if (position >= 0 && (span === undefined || position + needle.text.length <= span.start) && (next < 0 || position < next || (position === next && needle.text.length > best!.text.length))) { next = position; best = needle; }
      }
      if (best) {
        parts.push(plain.slice(offset, next), { referenceIndex: best.index });
        present.add(best.index);
        offset = next + best.text.length;
        continue;
      }
      if (!span) break;
      parts.push(plain.slice(offset, span.start), { referenceIndex: span.index, inline: span.inline! });
      present.add(span.index);
      offset = span.end;
    }
    parts.push(plain.slice(offset));
    // A restored marker retains its legacy selections even if the user edited a displayed label.
    for (const index of original.references.keys()) if (!present.has(index) && !inlineIndexes.has(index)) { parts.push("\n", { referenceIndex: index }); present.add(index); }
    const remap = new Map<number, number>();
    const references: DraftReference[] = [];
    for (const index of original.references.keys()) if (present.has(index)) { remap.set(index, references.length); references.push(original.references[index]!); }
    return {
      references,
      visibleParts: parts.map((part) => typeof part === "string" ? part : { ...part, referenceIndex: remap.get(part.referenceIndex)! }),
      queuedReferences: (original.queuedReferences ?? []).filter((queued) => remap.has(queued.referenceIndex)).map((queued) => ({ ...queued, referenceIndex: remap.get(queued.referenceIndex)! })),
    };
  }
  function persist(manifest: AttachmentSendManifest, prepared: PreparedAttachments): string {
    requireActive();
    host.history.appendMetadata(NATIVE_SEND_ENTRY_TYPE, { version: 1, sessionId: host.binding.id, manifest, visibleReferences: prepared.visibleReferences } satisfies NativeSend);
    manifests.set(manifest.sendId, structuredClone(manifest));
    statuses.set(manifest.sendId, [...prepared.visibleReferences]);
    notices = prepared.visibleReferences.filter((reference) => /\((?:omitted|truncated):/.test(reference));
    return `${visibleText(manifest, prepared.visibleReferences)}\n\n${sendMarker(manifest.sendId)}`;
  }
  /** Synchronous append: never overwrites newer editor text. Returns whether text was already present. */
  function appendToEditor(ctx: ExtensionContext, text: string): boolean {
    const current = ctx.ui.getEditorText();
    ctx.ui.setEditorText(current ? `${current}\n${text}` : text);
    return !!current;
  }
  /** In-memory first (dedupe within this process), then best-effort durable (dedupe across reload/restart). */
  function markRestored(ids: readonly string[]): void {
    const fresh = ids.filter((id) => !restored.has(id));
    if (!fresh.length) return;
    for (const id of fresh) restored.add(id);
    try { host.history.appendMetadata(NATIVE_RESTORED_ENTRY_TYPE, { version: 1, sessionId: host.binding.id, ids: fresh } satisfies NativeRestored); } catch { /* in-memory mark still prevents repeats in this process */ }
  }
  function loadRestored(entries: ReturnType<ExtensionContext["sessionManager"]["getEntries"]>): void {
    for (const entry of entries) {
      if (entry.type !== "custom" || entry.customType !== NATIVE_RESTORED_ENTRY_TYPE || !entry.data || typeof entry.data !== "object") continue;
      const record = entry.data as NativeRestored;
      if (record.version === 1 && record.sessionId === host.binding.id && Array.isArray(record.ids)) for (const id of record.ids) if (typeof id === "string") restored.add(id);
    }
  }
  /** Send IDs whose user message exists in Pi's (in-memory) history: they were actually submitted. */
  function submittedSendIds(entries: ReturnType<ExtensionContext["sessionManager"]["getEntries"]>): Set<string> {
    const ids = new Set<string>();
    for (const entry of entries) if (entry.type === "message" && entry.message.role === "user") for (const id of sendIds(textContent(entry.message.content))) ids.add(id);
    return ids;
  }
  /** Ancestors of a disk-acknowledged recovered descendant are no longer recovery candidates. */
  function supersededSendIds(): Set<string> {
    const superseded = new Set<string>();
    for (const sendId of acknowledged.keys()) {
      const seen = new Set<string>();
      for (let ancestor = manifests.get(sendId)?.recoveredFrom; ancestor && !seen.has(ancestor) && seen.size < 256; ancestor = manifests.get(ancestor)?.recoveredFrom) {
        seen.add(ancestor);
        superseded.add(ancestor);
      }
    }
    return superseded;
  }
  async function prepareInteractive(text: string, ctx: ExtensionContext): Promise<string | undefined | null> {
    // Inline `@[...]` tokens present in this exact text are the only inline sources.
    const { slots, unresolved } = await picker!.inlineSlots(text, host.signal);
    requireActive();
    if (unresolved.length) ctx.ui.notify(displaySafe(`Not attached (no single readable match; sent as text): ${unresolved.join(", ")}`, 400), "warning");
    const result = await composer.prepareSelected(text, [], slots);
    requireActive();
    if (!result) return undefined;
    const skipped = new Set(result.prepared.skipped ?? []);
    const usable = result.manifest.references.some((_reference, index) => !skipped.has(index));
    if (!usable && !text.trim()) {
      ctx.ui.notify("Nothing to send: every selected attachment is unavailable.", "warning");
      return null;
    }
    const output = persist(result.manifest, result.prepared);
    if (skipped.size) {
      // Skipped indices refer to the deduplicated manifest: map them by stable reference identity.
      const labels = [...skipped].sort((a, b) => a - b).map((index) => {
        const key = referenceKey(result.manifest.references[index]!);
        const owners = [...new Set(slots.filter((slot) => referenceKey(slot.reference) === key).map((slot) => slot.token))];
        return owners.length ? owners.join(" / ") : "queued generated attachment";
      });
      ctx.ui.notify(displaySafe(`Skipped unavailable attachment${labels.length > 1 ? "s" : ""}: ${labels.join("; ")}`, 400), "warning");
    }
    return output;
  }
  const controller = {
    runtime, host, composer, reconcile, picker,
    active: () => !disposed && !host.signal.aborted,
    /** Exact binding: not disposed/aborted and the same session ID/file. */
    live,
    /** TUI: insert an editable typed token at the caret; false when no picker. */
    /** Fenced typed insertion (acquire before any await). Stale: nothing bound or pasted. */
    fence(): DraftFence | undefined {
      const fence = picker ? draftFence() : undefined;
      fence?.capture();
      return fence;
    },
    /** Reserves a pending token; `start` runs only after a successful fenced paste, else it is revoked. */
    insertTyped(fence: DraftFence, namespace: "thread" | "generated", label: string, start: () => Promise<DraftReference>): boolean {
      if (!picker) return false;
      return picker.tryInsertTyped(fence, namespace, label, start);
    },
    async prepare(text: string, source?: string, ctx?: ExtensionContext): Promise<string | undefined> {
      // Synchronous, before any await: pending async insertions can no longer reach this/newer drafts.
      if (source === "interactive") inputEpoch++;
      requireActive();
      // Interactive TUI drafts: only the inline tokens present in this exact text are sources.
      const interactiveDraft = !!picker && source === "interactive" && !!ctx && !sendIds(text).length;
      await reconcile();
      requireActive();
      if (interactiveDraft) {
        const output = await prepareInteractive(text, ctx!);
        if (output === null) throw new SkipSend();
        return output;
      }
      const markers = sendIds(text);
      if (markers.length) {
        if (markers.length !== 1) throw new Error("Select one restored attachment send at a time");
        const original = manifests.get(markers[0]!);
        if (!original) throw new Error("Unknown native attachment send reference");
        if (failures.has(original.sendId)) throw new Error("This attachment send failed acknowledgement; it cannot be restored here");
        // The public input event is an invocation, not a native submission ID. Give every
        // invocation a fresh extension key, even if a cancelled/restored prompt kept its marker.
        const manifest: AttachmentSendManifest = { ...structuredClone(original), sendId: randomUUID(), ...restoredManifest(text, original), recoveredFrom: original.sendId };
        if (!manifest.references.length) {
          // Every (inline) reference was deleted from the restored draft: plain prose.
          const plain = original.visibleParts?.some((part) => typeof part !== "string" && part.inline !== undefined) ? stripSendMarker(text, original.sendId) : withoutSendMarkers(text);
          if (!plain.trim()) throw new SkipSend();
          return plain;
        }
        const prepared = await runtime.attachments.prepareForSend(receivingId, manifest.sendId, manifest.references, manifest.budget, sendOptions(manifest));
        const output = persist(manifest, prepared);
        return output;
      }
      const result = await composer.prepareInput(text);
      requireActive();
      return result ? persist(result.manifest, result.prepared) : undefined;
    },
    async render(text: string, seen: Set<string>, requestQueues: Set<string>): Promise<string> {
      requireActive();
      const ids = sendIds(text);
      if (ids.length !== 1) throw new Error("Invalid native attachment send reference");
      const sendId = ids[0]!;
      const manifest = manifests.get(sendId);
      if (!manifest) throw new Error("Native attachment reference has no manifest");
      if (failures.has(sendId)) throw new Error("Native attachment send acknowledgement failed");
      if (seen.has(sendId)) return `${withoutSendMarkers(text)}\n[Attachment context already included for this send in this request.]`;
      seen.add(sendId);
      // Reauthorize every source on every request, including references whose queued delivery
      // has already been claimed elsewhere. Never serve a cached prepared body without checks.
      const prepared = await runtime.attachments.prepareForSend(receivingId, sendId, manifest.references, manifest.budget,
        { ...sendOptions(manifest), skipLegacyPriorRoots: true });
      requireActive();
      const excluded = new Set<string>();
      // Partial (picker) sends: report sources unavailable now; valid ones are still included.
      const consumed: string[] = (prepared.skipped ?? []).map((index) => displaySafe(`${prepared.visibleReferences[index] ?? "attachment"} (skipped: unavailable)`, 300));
      for (const queued of manifest.queuedReferences ?? []) {
        const owner = owners.get(queued.draftId);
        if (owner && owner !== sendId) {
          excluded.add(referenceKey(manifest.references[queued.referenceIndex]!));
          consumed.push(`${prepared.visibleReferences[queued.referenceIndex]} (queued reference claimed by an earlier persisted send)`);
        } else if (requestQueues.has(queued.draftId)) {
          excluded.add(referenceKey(manifest.references[queued.referenceIndex]!));
          consumed.push(`${prepared.visibleReferences[queued.referenceIndex]} (queued context already included in this request; unconfirmed delivery is retained)`);
        } else if (prepared.blocks.some((block) => referenceKey(block.reference) === referenceKey(manifest.references[queued.referenceIndex]!))) {
          // This is only request-local deduplication, never a persistence receipt/reservation.
          requestQueues.add(queued.draftId);
        }
      }
      const blocks = prepared.blocks.filter((block) => !excluded.has(referenceKey(block.reference)));
      const inline = manifest.visibleParts?.some((part) => typeof part !== "string" && part.inline !== undefined);
      if (inline) {
        // Model-only in-situ expansion. The canonical user text must be exactly this manifest's
        // layout; anything else withholds (no guessing where a body belongs).
        const labels = statuses.get(sendId);
        const canonical = stripSendMarker(text, sendId);
        if (!labels || canonical !== visibleText(manifest, labels)) throw new Error("Inline attachment layout does not match the persisted message");
        const skipped = new Set(prepared.skipped ?? []);
        const expanded = new Set<number>();
        const placed = new Set<string>();
        const inlineIndexes = new Set(manifest.visibleParts!.flatMap((part) => typeof part !== "string" && part.inline !== undefined ? [part.referenceIndex] : []));
        const model = manifest.visibleParts!.map((part) => {
          if (typeof part === "string") return part;
          // Legacy/queued (non-inline) parts keep their visible label; bodies stay appended below.
          if (part.inline === undefined) return prepared.visibleReferences[part.referenceIndex]!;
          const index = part.referenceIndex;
          const status = referenceStatus(manifest.references[index]!, prepared.visibleReferences[index] ?? "").trim();
          if (skipped.has(index)) return `${part.inline} (skipped: unavailable)`;
          if (expanded.has(index)) return `${part.inline} (attached above)`;
          expanded.add(index);
          const key = referenceKey(manifest.references[index]!);
          const block = blocks.find((candidate) => referenceKey(candidate.reference) === key);
          if (!block) return status ? `${part.inline} ${status}` : part.inline;
          placed.add(key);
          // The envelope names the path itself; the token is replaced, surrounding prose is untouched.
          return `\n${status ? `${status}\n` : ""}${renderAttachmentContext([block])}\n`;
        }).join("");
        const rest = renderAttachmentContext(blocks.filter((block) => !placed.has(referenceKey(block.reference))));
        const others = [...(prepared.skipped ?? []).filter((index) => !inlineIndexes.has(index)).map((index) => displaySafe(`${prepared.visibleReferences[index] ?? "attachment"} (skipped: unavailable)`, 300)),
          ...consumed.slice((prepared.skipped ?? []).length)];
        notifyLegacyOmission(manifest, prepared);
        return `${model}${others.length ? `\n${others.join("\n")}` : ""}${rest ? `\n\n${rest}` : ""}`;
      }
      const content = renderAttachmentContext(blocks);
      notifyLegacyOmission(manifest, prepared);
      return `${withoutSendMarkers(text)}${consumed.length ? `\n${consumed.join("\n")}` : ""}${content ? `\n\n${content}` : ""}`;
    },
    async widget(ctx: ExtensionContext): Promise<void> {
      if (!ctx.hasUI || disposed || host.signal.aborted) return;
      const queued = await composer.queuedDrafts();
      if (disposed || host.signal.aborted) return;
      if (picker) {
        // Compact list below the stock editor; hidden when nothing is selected or pending.
        // Only the legacy external generated queue and last-send status remain as a list.
        const lines = [...queued.map(() => "• generated attachment (queued)"), ...notices.map((notice) => `! ${displaySafe(notice, 100)}`)];
        const shown = lines.length > 6 ? [...lines.slice(0, 5), `… ${lines.length - 5} more`] : lines;
        ctx.ui.setWidget("context-attachments", lines.length ? ["Attachments · delete an @[…] reference to remove it", ...shown] : undefined, { placement: "belowEditor" });
        return;
      }
      const drafts = composer.drafts(ctx.ui.getEditorText());
      const labels = [...drafts.map((draft) => `${draft.token} ${draft.label}`), ...queued.map((draft) => `${draft.id} queued until confirmed Pi persistence`), ...notices.map((notice) => `Last send: ${notice}`)];
      ctx.ui.setWidget("context-attachments", labels.length ? ["Attachments — delete a token to remove it", ...labels] : undefined);
    },
    /** Records only successful scoped read/edit/write results of this root session. */
    noteToolResult(event: { toolName: string; isError: boolean; input: Record<string, unknown>; parentToolCallId?: string }, cwd: string): void {
      if (!picker || disposed || event.isError || !/^(read|edit|write)$/.test(event.toolName)) return;
      const raw = event.input.path ?? event.input.file_path;
      if (typeof raw !== "string" || !raw || raw.includes("\0")) return;
      const base = cwd.endsWith("/") ? cwd : `${cwd}/`;
      const path = raw.startsWith("/") ? (raw.startsWith(base) ? raw.slice(base.length) : undefined) : raw.replace(/^\.\//, "");
      // Display re-scopes every recent through the workspace broker; out-of-scope paths never show.
      if (path && !path.split("/").includes("..")) picker.noteRecent(path);
    },
    /**
     * Rejected by this extension: the stock editor was already cleared on submit, so the draft is
     * appended back automatically (never replacing newer text). Saved durably first for crash safety;
     * the restored mark prevents a second restore on reload/restart.
     */
    reject(text: string, error: unknown, ctx: ExtensionContext): void {
      if (disposed || host.signal.aborted) return;
      const draft: RejectedInput = { id: randomUUID(), receivingId, text };
      try { host.history.appendMetadata(NATIVE_REJECTED_ENTRY_TYPE, draft); } catch { /* restored below; only crash recovery is lost */ }
      if (!ctx.hasUI) { ctx.ui.notify(`Attachment input rejected: ${safeError(error)}.`, "error"); return; }
      const kept = appendToEditor(ctx, text);
      markRestored([draft.id]);
      ctx.ui.notify(`Attachment input not sent: ${safeError(error)}. Your draft was restored to the editor${kept ? " below your newer text" : ""}.`, "warning");
    },
    /**
     * Session start: at most the latest persisted, never-restored rejected draft (e.g.
     * after a crash) is appended once; every older candidate is marked handled so legacy history is
     * never dumped into the editor.
     */
    recoverPersisted(ctx: ExtensionContext): void {
      if (!live() || !ctx.hasUI) return;
      const entries = host.history.sessionManager.getEntries();
      loadRestored(entries);
      const submitted = submittedSendIds(entries);
      const superseded = supersededSendIds();
      const candidates: { id: string; text: string }[] = [];
      for (const entry of entries) {
        if (entry.type !== "custom" || !entry.data || typeof entry.data !== "object") continue;
        if (entry.customType === NATIVE_REJECTED_ENTRY_TYPE) {
          const draft = entry.data as RejectedInput;
          if (draft.receivingId === receivingId && typeof draft.id === "string" && typeof draft.text === "string" && !restored.has(draft.id)) candidates.push({ id: draft.id, text: draft.text });
        }
      }
      const latest = candidates.at(-1);
      if (!latest) return;
      const kept = appendToEditor(ctx, latest.text);
      markRestored(candidates.map((candidate) => candidate.id));
      ctx.ui.notify(`Restored an unsent attachment draft from this session to the editor${kept ? " below your current text" : ""}.`, "warning");
    },
    /** Old durable generated-attachment queue: removed once per binding, with one notice. */
    async clearLegacyQueue(ctx: ExtensionContext): Promise<void> {
      if (!runtime.attachments.removeDraftReference) return;
      const queued = await composer.queuedDrafts();
      let removed = 0;
      for (const draft of queued) {
        if (!live()) return;
        try { await composer.removeQueuedDraft(draft.id); removed++; } catch { /* leave it; retried next session start */ }
      }
      if (removed && live()) ctx.ui.notify(`Removed ${removed} old queued generated attachment${removed === 1 ? "" : "s"}.`, "info");
    },
    dispose(): void {
      disposed = true;
      picker?.dispose();
      composer.dispose();
    },
  };
  return controller;
}
class SkipSend extends Error {}
/**
 * Mirrors Pi's idle-prompt preflight (agent-session `_preparePrompt`): a model must be selected and
 * its provider must have auth. Checked before transforming so a failing send is rejected (and its
 * draft restored) by this extension instead of being silently dropped by Pi after preparation.
 */
async function idlePreflight(ctx: ExtensionContext): Promise<void> {
  const model = ctx.model;
  if (!model) throw new Error("No model selected");
  const registry = ctx.modelRegistry;
  if (registry.hasConfiguredAuth(model)) return;
  // Pi checks `ModelRuntime.checkAuth`; the registry wraps that runtime privately (Pi 1.6).
  const runtime = (registry as unknown as { readonly runtime?: { checkAuth?(provider: string): Promise<unknown> } }).runtime;
  let authed: boolean;
  try {
    authed = typeof runtime?.checkAuth === "function"
      ? (await runtime.checkAuth(model.provider)) !== undefined
      : (await registry.getProviderAuth(model.provider)) !== undefined;
  } catch { authed = false; }
  if (!authed) throw new Error(`No API key or authentication found for provider "${displaySafe(model.provider, 80)}"`);
}
const safeError = (error: unknown): string => displaySafe(error instanceof Error ? error.message : String(error), 200);
type FetchTransport = Pick<FetchContextOptions, "lookup" | "transport">;
const fetchTransports = new WeakMap<object, FetchTransport>();
/**
 * Offline test seam bound to one exact runtime object (not exported from `index.ts`). It replaces
 * only DNS lookup/transport; `fetch.ts` still enforces URL/public-address rules and this binding's
 * `authorize` checks. A replacement binding has a new runtime and never sees it.
 */
export function setNativeFetchTransportForTests(runtime: HarnessRuntime, transport: FetchTransport | undefined): void {
  if (transport) fetchTransports.set(runtime, { ...transport }); else fetchTransports.delete(runtime);
}

type Controller = ReturnType<typeof createNativeController>;
type SlashItem = Parameters<AttachmentAutocompleteProvider["applyCompletion"]>[3];
/** Command token: `/`, `/name`, `/skill:x`, `/prompt:x`, letters/digits/`._:-`; never a path. */
const SLASH_NAME = /^\/(?:[A-Za-z0-9][A-Za-z0-9._:-]*)?$/;
/**
 * Exact safe branch contract for delegating to Pi's stock `CombinedAutocompleteProvider`
 * (verified against Pi 1.6 `getSuggestions`): the base checks `extractAtPrefix` first (fuzzy FS
 * walk, reachable even with `force:false`), then, when `!force && textBeforeCursor.trimStart()`
 * starts with `/`, returns from its command branch only: names (no space) or the named command's
 * own `getArgumentCompletions` (after a space), else `null`. Path completion is only reached past
 * that branch. So we delegate only when: cursor on line 0; optional leading spaces/tabs (stock
 * `trimStart` accepts them and its `applyCompletion` keeps `beforePrefix`); a `/` command token of
 * letters/digits/`._:-` (covers `skill:x`, `prompt:x`; rejects `/usr/...`, `/./x`, `\`); no `@`
 * anywhere before the cursor; and the caller always passes `force:false`.
 */
export function slashCommandContext(lines: readonly string[], line: number, col: number): "name" | "argument" | undefined {
  if (line !== 0) return undefined;
  const before = (lines[0] ?? "").slice(0, col).replace(/^[ \t]+/, "");
  if (!before.startsWith("/") || before.includes("@")) return undefined;
  const space = before.indexOf(" ");
  const token = space === -1 ? before : before.slice(0, space);
  if (!SLASH_NAME.test(token)) return undefined;
  if (space === -1) return "name";
  return token.length > 1 ? "argument" : undefined;
}
/** Synchronous ordinary-Pi registration. No managed ALS, private root/session, or native ID guesses. */
export const registerNativeContextAttachments: NativeRegistration = (pi, native) => {
  let current: Controller | undefined;
  /** IDs (rejected drafts) already auto-restored in this process. */
  const restoredIds = new Set<string>();
  const notifiedLegacySessions = new Set<string>();
  const installed = new WeakSet<object>();
  // Display-only: hide the trailing internal send marker in the native user transcript (Pi ≥ 1.6).
  registerSendMarkerDisplay(pi);
  function requireCurrent(ctx: ExtensionContext): Controller {
    const runtime = native.requireRuntime(ctx);
    if (!current?.active() || current.runtime !== runtime) throw new Error("Native attachment services are unavailable");
    return current;
  }
  // Interactive TUI roots use the explicit picker; RPC/headless keep the legacy text composer.
  const active = (binding: Controller | undefined) => binding?.active() ? binding.picker?.provider ?? binding.composer.provider : undefined;
  // Pi re-runs every registered wrapper factory whenever it rebuilds its stock provider (fresh
  // command inventory/callbacks), so each wrapper closes over its own stock instance and only
  // accepts slash items that this same wrapper obtained from that instance.
  const wrap = (stock: AttachmentAutocompleteProvider): AttachmentAutocompleteProvider => {
  const delegated = new WeakMap<SlashItem, { prefix: string; kind: "name" | "argument" }>();
  const scoped = new WeakMap<SlashItem, { prefix: string; binding: Controller }>();
  // Scoped (subagent handle) rows belong to exactly the controller/session they were listed for.
  const owns = (binding: Controller | undefined): binding is Controller => !!binding && current === binding && binding.live();
  return markBareAtFirst<AttachmentAutocompleteProvider>({
    triggerCharacters: ["@", "/", '"'],
    shouldTriggerFileCompletion(lines, line, col) {
      if (slashCommandContext(lines, line, col) === "name") return false;
      return active(current)?.shouldTriggerFileCompletion?.(lines, line, col) ?? false;
    },
    async getSuggestions(lines, line, col, options) {
      const kind = slashCommandContext(lines, line, col);
      if (kind) {
        // Never forward `force`: a forced base lookup could reach native path completion.
        try {
          const result = await stock.getSuggestions(lines, line, col, { signal: options.signal, force: false });
          if (!result || options.signal.aborted) return null;
          for (const item of result.items) delegated.set(item, { prefix: result.prefix, kind });
          return result;
        } catch { return null; }
      }
      const binding = current;
      const selected = active(binding);
      // Explicit local-only contributions (e.g. subagent `@handle`s) from the wrapped provider's
      // advertised port; its ordinary `getSuggestions` is never called. Plain `@token` only.
      const port = scopedAutocomplete(stock);
      const before = (lines[line] ?? "").slice(0, col);
      let trigger: ReturnType<typeof parseTrigger>;
      // Malformed ranges (`:0`, `:4-2`) throw; that just means no scoped contribution.
      try { trigger = port && line === 0 ? parseTrigger(before) : undefined; } catch { trigger = undefined; }
      // Started together: both observe the same request signal and swallow their own failures,
      // so neither can cancel or reorder the other; merge rules below are unchanged.
      const localWork = trigger?.category === "file" && !trigger.range
        ? port!.getSuggestions(lines, line, col, { signal: options.signal, force: false }).catch(() => null) : null;
      const selectedWork = selected ? (async () => {
        try {
          const found = await selected.getSuggestions(lines, line, col, options);
          return current !== binding || !binding!.active() ? null : found;
        } catch { return null; }
      })() : null;
      const [local, settled] = await Promise.all([localWork, selectedWork]);
      let result: Awaited<ReturnType<AttachmentAutocompleteProvider["getSuggestions"]>> = settled;
      if (result && (current !== binding || !binding!.active())) result = null;
      if (!local?.items.length || options.signal.aborted || (result && result.prefix !== local.prefix)) return result;
      // Re-check after the awaits: a binding/session change never publishes handle rows.
      if (!owns(binding)) return null;
      for (const item of local.items) scoped.set(item, { prefix: local.prefix, binding });
      // Bare `@`: recents, first-level rows and categories stay first; otherwise handles lead the typed match.
      const rows = result?.items ?? [];
      return { prefix: local.prefix, items: local.prefix === "@" ? [...rows, ...local.items] : mergeWithLeadingRows(local.items, rows) };
    },
    applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
      const origin = delegated.get(item);
      const kind = slashCommandContext(lines, cursorLine, cursorCol);
      if (origin || kind) {
        // Only this wrapper's own items, with the exact prefix and context they were listed for;
        // stale items from a rebuilt wrapper or foreign items in slash context are a no-op.
        if (origin && origin.prefix === prefix && kind === origin.kind) {
          return stock.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
        }
        return { lines, cursorLine, cursorCol };
      }
      const owner = scoped.get(item);
      if (owner !== undefined) {
        // Provenance-checked local-only apply (inserts text only; never attaches or sends).
        const port = scopedAutocomplete(stock);
        return owner.prefix === prefix && owns(owner.binding) && port ? port.applyCompletion(lines, cursorLine, cursorCol, item, prefix) : { lines, cursorLine, cursorCol };
      }
      return active(current)?.applyCompletion(lines, cursorLine, cursorCol, item, prefix) ?? { lines, cursorLine, cursorCol };
    },
  });
  };
  // Explicit producer attach (e.g. repository map): exact live controller/runtime/session only.
  registerGeneratedDraftEditor(pi, (runtime, context) => {
    const binding = current;
    if (!binding?.live() || binding.runtime !== runtime || !binding.picker || runtime.scope.agentId !== runtime.scope.rootAgentId) return undefined;
    if (context.sessionManager.getSessionId() !== binding.host.binding.id || context.sessionManager.getSessionFile() !== binding.host.binding.file) return undefined;
    const fence = binding.fence();
    if (!fence) return undefined;
    return (reference, label) => current === binding && binding.live() && reference?.kind === "generated" && typeof reference.attachmentId === "string" &&
      binding.insertTyped(fence, "generated", label, async () => ({ kind: "generated", attachmentId: reference.attachmentId }));
  });
  native.onLifecycle({
    async ready(runtime, host) {
      const binding = createNativeController(runtime, host, restoredIds, notifiedLegacySessions);
      current = binding;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let unsubscribe: (() => void) | undefined;
      try {
        await binding.reconcile();
        host.signal.throwIfAborted();
        // Once per binding: drop the retired durable generated queue, then recover (once, appended)
        // the latest unsent draft persisted by an earlier process.
        await binding.clearLegacyQueue(host.context);
        host.signal.throwIfAborted();
        binding.recoverPersisted(host.context);
        if (host.context.hasUI) {
          if (!installed.has(host.context.ui)) {
            // Pi 1.4 has no provider-removal API. Keep one inertable wrapper, never fall
            // through to native path enumeration on cleanup or a restricted/no-match query. The
            // stock base is consulted only for verified first-line slash commands (see above).
            host.context.ui.addAutocompleteProvider(wrap);
            installed.add(host.context.ui);
          }
          // Per-keystroke refresh: at most one in flight plus one trailing rerun (latest state).
          let running = false, again = false;
          const refresh = (): void => {
            if (running) { again = true; return; }
            running = true;
            void binding.widget(host.context).catch(() => {}).finally(() => {
              running = false;
              if (again) { again = false; refresh(); }
            });
          };
          unsubscribe = host.context.ui.onTerminalInput(() => {
            if (timer) clearTimeout(timer);
            timer = setTimeout(refresh, 0);
            return undefined;
          });
          await binding.widget(host.context);
        }
      } catch (error) {
        unsubscribe?.();
        if (timer) clearTimeout(timer);
        binding.dispose();
        if (current === binding) current = undefined;
        throw error;
      }
      return async () => {
        unsubscribe?.();
        if (timer) clearTimeout(timer);
        binding.dispose();
        if (current === binding) {
          current = undefined;
          if (host.context.hasUI) {
            try { host.context.ui.setWidget("context-attachments", undefined); } catch { /* UI teardown must not skip ledger reconciliation. */ }
          }
        }
        // No Pi metadata writes or reconciliation here: the binding is disposed and its history
        // port invalidated. Unconfirmed queues/manifests stay for the next active binding to prove.
      };
    },
  });
  pi.on("input", async (event, ctx) => {
    if (native.isMemoryOnly(ctx)) return { action: "continue" };
    let binding: Controller | undefined;
    try {
      binding = requireCurrent(ctx);
      // Idle (not queued) submission: Pi drops it without any event if its own preflight fails
      // after this handler, so mirror that preflight first and reject (restoring the draft) here.
      let idle = false;
      try { idle = event.streamingBehavior === undefined && ctx.isIdle(); } catch { idle = false; }
      const text = await binding.prepare(event.text, event.source, ctx);
      if (current !== binding || !binding.active()) return { action: "handled" };
      // Only attachment-bearing sends need this; plain prompts keep Pi's own preflight error.
      if (idle && text !== undefined && sendIds(text).length) await idlePreflight(ctx);
      if (current !== binding || !binding.active()) return { action: "handled" };
      void binding.widget(ctx).catch(() => {});
      return text === undefined ? { action: "continue" } : { action: "transform", text, ...(event.images ? { images: event.images } : {}) };
    } catch (error) {
      if (error instanceof SkipSend) return { action: "handled" };
      if (binding) binding.reject(event.text, error, ctx);
      else ctx.ui.notify(`Native attachments unavailable: ${safeError(error)}`, "error");
      return { action: "handled" };
    }
  });
  pi.on("context", async (event, ctx) => {
    const seen = new Set<string>();
    const requestQueues = new Set<string>();
    let binding: Controller | undefined;
    try { binding = requireCurrent(ctx); await binding.reconcile(); }
    catch { binding = undefined; /* Withhold reference-backed bodies while reconciliation is unavailable. */ }
    const messages = [];
    for (const message of event.messages) {
      if (message.role !== "user") { messages.push(message); continue; }
      const original = textContent(message.content);
      if (!sendIds(original).length) { messages.push(message); continue; }
      let text: string;
      try {
        if (!binding || current !== binding) throw new Error("Native attachment binding is unavailable");
        text = await binding.render(original, seen, requestQueues);
      } catch { text = `${withoutSendMarkers(original)}\n[Attachment context withheld: authorization, source or lifecycle validation failed.]`; }
      const images = typeof message.content === "string" ? [] : message.content.filter((part) => part.type === "image");
      messages.push({ ...message, content: [{ type: "text" as const, text }, ...images] });
    }
    return { messages };
  });
  pi.on("message_start", async (event, ctx) => { if (!native.isMemoryOnly(ctx) && event.message.role === "assistant") await requireCurrent(ctx).reconcile(); });
  pi.on("tool_result", (event, ctx) => {
    // Root-session tools only: nested calls (parentToolCallId) and subagents never feed recents.
    if (event.parentToolCallId) return;
    try { requireCurrent(ctx).noteToolResult(event, ctx.cwd); } catch { /* No binding: no recents. */ }
  });
  pi.on("agent_settled", async (_event, ctx) => {
    if (native.isMemoryOnly(ctx)) return;
    const binding = requireCurrent(ctx);
    await binding.reconcile();
    await binding.widget(ctx);
  });
};
