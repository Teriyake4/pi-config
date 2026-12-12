import { randomUUID } from "node:crypto";

import { registerGeneratedDraftEditor } from "../../core/pi/attachment-draft.ts";
import { currentManagedInput, registerManagedInputAbandon } from "../../core/pi/input-context.ts";
import type { ExtensionContext, ManagedRegistration } from "../../core/pi/index.ts";
import { createAttachmentComposer, SEND_ENTRY_TYPE, REJECTED_ENTRY_TYPE, ABANDONED_ENTRY_TYPE, sendIds, withoutSendMarkers } from "./composer.ts";
import type { AttachmentSendManifest } from "./composer.ts";


const DEFAULT_BUDGET = { maxBytes: 128 * 1024, maxTokens: 24000 };

interface AbandonedSend {
  readonly version: 1;
  readonly receivingId: string;
  readonly sendId: string;
}
interface RejectedDraft {
  readonly version: 1;
  readonly id: string;
  readonly receivingId: string;
  readonly inputId?: string;
  readonly text: string;
  readonly reason: string;
}

interface RestoredDrafts {
  readonly version: 1;
  readonly receivingId: string;
  readonly ids: readonly string[];
}
/** Durable "already auto-restored" marks for rejected drafts (prevents double restore on restart). */
export const RESTORED_ENTRY_TYPE = "context-attachments.restored.v1";

const legacyQueueCleared = new WeakSet<object>();

export const registerManagedContextAttachments: ManagedRegistration = (pi, runtime) => {
  const receivingId = runtime.scope.agentId;
  const composer = createAttachmentComposer({
    receivingId, workspace: runtime.workspace, transcripts: runtime.transcripts,
    attachments: runtime.attachments, budget: DEFAULT_BUDGET,
  });
  let inputSubscription: (() => void) | undefined;
  let widgetTimer: ReturnType<typeof setTimeout> | undefined;
  let installed = false;
  const manifests = new Map<string, AttachmentSendManifest>();
  const abandonedSendIds = new Set<string>();
  const restoredIds = new Set<string>();
  let currentContext: ExtensionContext | undefined;
  let budgetNotices: readonly string[] = [];
  // Fence: increments on every lifecycle change so previously acquired inserters go dead.
  let generation = 0;
  // Bumped synchronously on every submission so a pending producer cannot insert into a sent draft.
  let inputEpoch = 0;
  let live = false;
  let unregisterDraftEditor: (() => void) | undefined;
  interface SessionIdentity { readonly ui: ExtensionContext["ui"]; readonly sessionManager: ExtensionContext["sessionManager"]; readonly sessionId: string | undefined; readonly sessionFile: string | undefined; readonly cwd: string | undefined }
  // Pi's createContext()/createCommandContext() return fresh wrapper objects per call, but expose the
  // runner's same ui and sessionManager instances; bind to those plus the session's public IDs.
  function identityOf(ctx: ExtensionContext): SessionIdentity | undefined {
    try {
      if (!ctx.hasUI) return undefined;
      const sessionManager = ctx.sessionManager;
      return {
        ui: ctx.ui, sessionManager,
        sessionId: typeof sessionManager.getSessionId === "function" ? sessionManager.getSessionId() : undefined,
        sessionFile: typeof sessionManager.getSessionFile === "function" ? sessionManager.getSessionFile() : undefined,
        cwd: typeof ctx.cwd === "string" ? ctx.cwd : undefined,
      };
    } catch { return undefined; }
  }
  function sameIdentity(a: SessionIdentity, b: SessionIdentity | undefined): boolean {
    return Boolean(b) && a.ui === b!.ui && a.sessionManager === b!.sessionManager && a.sessionId === b!.sessionId && a.sessionFile === b!.sessionFile && a.cwd === b!.cwd;
  }
  /** Synchronously insert a removable inline token; caret position is unknown, so pad both sides. */
  function insertToken(ui: ExtensionContext["ui"], token: string): void {
    if (typeof ui.pasteToEditor === "function") ui.pasteToEditor(` ${token} `);
    else ui.setEditorText(`${ui.getEditorText()} ${token} `);
  }
  function insertGenerated(ui: ExtensionContext["ui"], attachmentId: string, label?: string): string {
    const token = composer.addReference({ kind: "generated", attachmentId }, ...(label ? [label] : []));
    insertToken(ui, token);
    return token;
  }
  /** Synchronous append after any newer editor text; marks the draft restored (in memory and durably). */
  function restoreDraft(ctx: ExtensionContext, draft: RejectedDraft): void {
    if (restoredIds.has(draft.id)) return;
    restoredIds.add(draft.id);
    const current = ctx.ui.getEditorText();
    ctx.ui.setEditorText(current ? `${current}\n${draft.text}` : draft.text);
    try { pi.appendEntry<RestoredDrafts>(RESTORED_ENTRY_TYPE, { version: 1, receivingId, ids: [draft.id] }); } catch { /* in-memory mark still prevents repeats */ }
  }
  /** Session start: once, append only the latest never-restored persisted draft; mark all handled. */
  function recoverPersisted(ctx: ExtensionContext): void {
    if (!ctx.hasUI) return;
    const entries = ctx.sessionManager.getEntries();
    for (const entry of entries) {
      if (entry.type !== "custom" || entry.customType !== RESTORED_ENTRY_TYPE || !entry.data || typeof entry.data !== "object") continue;
      const record = entry.data as RestoredDrafts;
      if (record.version === 1 && record.receivingId === receivingId && Array.isArray(record.ids)) for (const id of record.ids) if (typeof id === "string") restoredIds.add(id);
    }
    const pending: RejectedDraft[] = [];
    for (const entry of entries) {
      if (entry.type !== "custom" || entry.customType !== REJECTED_ENTRY_TYPE || !entry.data || typeof entry.data !== "object") continue;
      const draft = entry.data as RejectedDraft;
      if (draft.version === 1 && draft.receivingId === receivingId && typeof draft.id === "string" && typeof draft.text === "string" && !restoredIds.has(draft.id)) pending.push(draft);
    }
    const latest = pending.at(-1);
    if (!latest) return;
    restoreDraft(ctx, latest);
    for (const older of pending.slice(0, -1)) restoredIds.add(older.id);
    if (pending.length > 1) {
      try { pi.appendEntry<RestoredDrafts>(RESTORED_ENTRY_TYPE, { version: 1, receivingId, ids: pending.slice(0, -1).map((draft) => draft.id) }); } catch { /* best effort */ }
    }
    ctx.ui.notify("Restored an unsent attachment draft from this session to the editor.", "warning");
  }
  /** Retired durable generated queue: cleared once with a single notice. */
  async function clearLegacyQueue(ctx: ExtensionContext): Promise<void> {
    // Once per attachment service (survives managed re-registration on reload).
    if (legacyQueueCleared.has(runtime.attachments) || !runtime.attachments.removeDraftReference) return;
    legacyQueueCleared.add(runtime.attachments);
    const queued = await composer.queuedDrafts();
    let removed = 0;
    for (const draft of queued) { try { await composer.removeQueuedDraft(draft.id); removed++; } catch { /* retried next process */ } }
    if (removed) ctx.ui.notify(`Removed ${removed} old queued generated attachment${removed === 1 ? "" : "s"}.`, "info");
  }
  function persistedUserSends(ctx: ExtensionContext): readonly { sendId: string; entryId: string }[] {
    return ctx.sessionManager.getEntries().flatMap((entry) => {
      if (entry.type !== "message" || entry.message.role !== "user") return [];
      const text = typeof entry.message.content === "string" ? entry.message.content
        : entry.message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
      return sendIds(text).map((sendId) => ({ sendId, entryId: entry.id }));
    });
  }
  const unsubscribeCancelled = runtime.events.subscribe("input.changed", (event) => {
    if (event.agentId !== receivingId || event.state !== "cancelled") return;
    // The event's host InputId is authoritative. Inspect native persistence synchronously,
    // before a retry can claim the released draft; message text is never the identity.
    const persisted = currentContext ? persistedUserSends(currentContext).map((entry) => entry.sendId) : [];
    composer.cancelInput(event.inputId, persisted);
    if (currentContext) {
      const ctx = currentContext;
      void reconcile(ctx).then(() => updateWidget(ctx)).catch((error: unknown) => ctx.ui.notify(`Attachment cancellation reconciliation failed: ${String(error)}`, "error"));
    }
  });
  async function updateWidget(ctx: ExtensionContext): Promise<void> {
    if (!ctx.hasUI) return;
    try {
      const drafts = composer.drafts(ctx.ui.getEditorText());
      const queued = await composer.queuedDrafts();
      const labels = [...drafts.map((draft) => `${draft.token} ${draft.label}`), ...queued.map((draft) => `${draft.id} queued: ${JSON.stringify(draft.reference)}`), ...budgetNotices.map((notice) => `Last send: ${notice}`)];
      ctx.ui.setWidget("context-attachments", labels.length
        ? ["Attachments — delete a token from the editor to remove it", ...labels]
        : undefined);
    } catch { ctx.ui.setWidget("context-attachments", undefined); }
  }
  async function reconcile(ctx: ExtensionContext): Promise<void> {
    const entries = ctx.sessionManager.getEntries();
    // Load tombstones before manifests, regardless of their order in Pi's history.
    for (const entry of entries) {
      if (entry.type !== "custom" || entry.customType !== ABANDONED_ENTRY_TYPE || !entry.data || typeof entry.data !== "object") continue;
      const abandoned = entry.data as AbandonedSend;
      if (abandoned.version === 1 && abandoned.receivingId === receivingId && typeof abandoned.sendId === "string") abandonedSendIds.add(abandoned.sendId);
    }
    // Pi's message_start/message_end carry no entry ID; message_end precedes persistence.
    for (const entry of entries) {
      if (entry.type === "custom" && entry.customType === SEND_ENTRY_TYPE) {
        const manifest = entry.data as AttachmentSendManifest;
        if (abandonedSendIds.has(manifest.sendId)) {
          composer.abandonPrepared(manifest);
          manifests.delete(manifest.sendId);
          continue;
        }
        composer.remember(manifest);
        manifests.set(manifest.sendId, manifest);
      }
    }
    for (const entry of persistedUserSends(ctx)) {
      const manifest = manifests.get(entry.sendId);
      if (!manifest) throw new Error("Persisted attachment send is missing its manifest");
      await composer.acknowledge(manifest, entry.entryId);
    }
  }
  pi.on("session_start", async (_event, ctx) => {
    currentContext = ctx;
    generation++;
    live = false;
    unregisterDraftEditor?.();
    unregisterDraftEditor = undefined;
    await reconcile(ctx);
    await clearLegacyQueue(ctx);
    if (currentContext === ctx) recoverPersisted(ctx);
    const bound = currentContext === ctx ? identityOf(ctx) : undefined;
    if (bound) {
      live = true;
      const acquiredAt = generation;
      const valid = (requested: ExtensionContext): boolean => live && generation === acquiredAt && sameIdentity(bound, identityOf(requested));
      unregisterDraftEditor = registerGeneratedDraftEditor(pi, (requestedRuntime, requestedContext) => {
        if (requestedRuntime !== runtime || !valid(requestedContext)) return undefined;
        const epoch = inputEpoch;
        let snapshot: string;
        try { snapshot = bound.ui.getEditorText(); } catch { return undefined; }
        return (reference, label) => {
          // Never queue: refuse unless still the same live session/UI, unsent, unchanged draft.
          if (inputEpoch !== epoch || !valid(requestedContext)) return false;
          try { if (bound.ui.getEditorText() !== snapshot) return false; } catch { return false; }
          if (reference?.kind !== "generated" || typeof reference.attachmentId !== "string" || !reference.attachmentId) return false;
          try { insertGenerated(bound.ui, reference.attachmentId, label); }
          catch { return false; }
          void updateWidget(ctx);
          return true;
        };
      });
    }
    if (ctx.hasUI && !installed) {
      // Do not delegate: CombinedAutocompleteProvider can read filesystem metadata even for Tab.
      ctx.ui.addAutocompleteProvider(() => composer.provider);
      inputSubscription = ctx.ui.onTerminalInput(() => {
        if (widgetTimer) clearTimeout(widgetTimer);
        widgetTimer = setTimeout(() => { void updateWidget(ctx); }, 0);
        return undefined;
      });
      installed = true;
    }
    await updateWidget(ctx);
  });
  pi.on("input", async (event, ctx) => {
    inputEpoch++;
    currentContext = ctx;
    const managedInput = currentManagedInput();
    let preparedManifest: AttachmentSendManifest | undefined;
    try {
      if (managedInput && managedInput.agentId !== receivingId) throw new Error("Managed attachment input agent mismatch");
      const result = await composer.prepareInput(event.text, managedInput ? { inputId: managedInput.id } : undefined);
      if (!result) return { action: "continue" };
      preparedManifest = result.manifest;
      if (managedInput) {
        const captured = result.manifest;
        registerManagedInputAbandon(async () => {
          const persisted = persistedUserSends(ctx).find((entry) => entry.sendId === captured.sendId);
          if (persisted) {
            await composer.acknowledge(captured, persisted.entryId);
            return;
          }
          if (!abandonedSendIds.has(captured.sendId)) {
            // Persist before releasing the identity: a restart must not resurrect this
            // failed native preflight from its already-appended reference manifest.
            pi.appendEntry<AbandonedSend>(ABANDONED_ENTRY_TYPE, { version: 1, receivingId, sendId: captured.sendId });
            abandonedSendIds.add(captured.sendId);
          }
          composer.abandonPrepared(captured);
          manifests.delete(captured.sendId);
          await updateWidget(ctx);
        });
      }
      // Only a reference/ledger key is persisted in Pi, never attachment bodies.
      pi.appendEntry(SEND_ENTRY_TYPE, result.manifest);
      manifests.set(result.manifest.sendId, result.manifest);
      budgetNotices = result.prepared.visibleReferences.filter((reference) => /\((?:omitted|truncated):/.test(reference));
      void updateWidget(ctx);
      return { action: "transform", text: result.text, ...(event.images ? { images: event.images } : {}) };
    } catch (error) {
      if (preparedManifest) composer.releasePrepared(preparedManifest);
      const rejected: RejectedDraft = { version: 1, id: randomUUID(), receivingId, ...(managedInput?.agentId === receivingId ? { inputId: managedInput.id } : {}), text: event.text, reason: error instanceof Error ? error.message : String(error) };
      try { pi.appendEntry(REJECTED_ENTRY_TYPE, rejected); } catch { /* restored below; only crash recovery is lost */ }
      // Restore automatically, appended after any newer text (never overwritten). Tokens stay
      // inert unless this composer still holds their selection, exactly as before.
      if (ctx.hasUI) {
        restoreDraft(ctx, rejected);
        ctx.ui.notify(`Attachment send not sent: ${rejected.reason}. Your draft was restored to the editor.`, "warning");
      } else ctx.ui.notify(`Attachment send rejected: ${rejected.reason}.`, "error");
      return { action: "handled" };
    }
  });
  pi.on("context", async (event, ctx) => {
    await reconcile(ctx);
    const messages = await Promise.all(event.messages.map(async (message) => {
      if (message.role !== "user") return message;
      const original = typeof message.content === "string" ? message.content
        : message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
      if (!sendIds(original).length) return message;
      let text: string;
      try { text = await composer.contextFor(original); }
      catch (error) {
        // Fail closed on restored/revoked/stale context; never leave an old attachment body in it.
        text = `${withoutSendMarkers(original)}\n\n[Attachment context withheld: authorization or source validation failed.]`;
        ctx.ui.notify(`Attachment context withheld: ${error instanceof Error ? error.message : String(error)}`, "warning");
      }
      const images = typeof message.content === "string" ? [] : message.content.filter((part) => part.type === "image");
      return { ...message, content: [{ type: "text" as const, text }, ...images] };
    }));
    return { messages };
  });
  // These boundaries occur after native user persistence. Reconciliation also runs on restart.
  pi.on("message_start", async (event, ctx) => { if (event.message.role === "assistant") await reconcile(ctx); });
  pi.on("agent_settled", async (_event, ctx) => { await reconcile(ctx); await updateWidget(ctx); });
  pi.on("session_shutdown", async (_event, ctx) => {
    generation++;
    live = false;
    unregisterDraftEditor?.();
    unregisterDraftEditor = undefined;
    inputSubscription?.();
    unsubscribeCancelled();
    if (widgetTimer) clearTimeout(widgetTimer);
    await reconcile(ctx);
  });
};
