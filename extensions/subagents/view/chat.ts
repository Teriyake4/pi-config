import { randomUUID } from "node:crypto";
import { CustomEditor, getMarkdownTheme, getSelectListTheme } from "@earendil-works/pi-coding-agent";
import type { HarnessRuntime } from "../../../core/runtime/index.ts";
import type { AgentRecord, InputIntent } from "../../../core/sessions/index.ts";
import { stopChild } from "../../../core/sessions/child-controls.ts";
import { isNoVisibleMessagesError } from "../../../core/sessions/transcripts.ts";
import { clickOn, keyLabel, native, oneLine, safeText, stillDisplayed, unclaimedKeys, type Keys, type MouseEvent, type Theme, type Tui } from "./chat-native.ts";

/** One transcript block. Text is already sanitized; only assistant text is Markdown. */
interface Entry { label: string; text: string; markdown: boolean }
type Hit = { kind: "back" | "latest"; generation: number; rows: number; columns: number; height: number; y: number; width: number; text: string };

/** Pi-native Markdown when the host theme is initialized; plain wrapping otherwise. */
function renderEntryText(entry: Entry, width: number): string[] {
  if (entry.markdown) {
    try {
      return new native.Markdown(entry.text, 0, 0, getMarkdownTheme()).render(width).map(line => line.trimEnd());
    } catch { /* theme unavailable outside Pi: fall through */ }
  }
  return entry.text.split("\n").flatMap(line => native.wrapTextWithAnsi(line, width));
}

export interface ChildChatOptions {
  id: string;
  runtime: HarnessRuntime;
  tui: Tui;
  theme: Theme;
  keys: Keys;
  back(): void;
  changed(): void;
  readDraft(id: string): string | undefined;
  saveDraft(id: string, text: string): void;
  isCurrent(): boolean;
  /** The root session binding; unlike the custom view lifetime it survives Back. */
  draftLifetime?: AbortSignal;
  readOnly?: boolean;
}

interface RecoveredSpan { id: string; start: number; end: number }
interface DraftRevision { text: string; spans: readonly RecoveredSpan[] }
interface ActiveSend { target: OwnedChild; runId: string; abort: AbortController }
interface PendingSend { active: ActiveSend | undefined; awaitingReceipt: boolean; expected: DraftRevision; recoveredAfterSend: DraftRevision }
interface ComposerFrame { terminalRows: number; terminalColumns: number; viewportRows: number }
interface DraftState {
  seen: Set<string>;
  revision: DraftRevision | undefined;
  session: AgentRecord["session"] | undefined;
  sending: PendingSend | undefined;
  view: ChildChat | undefined;
}
const emptyDraft: DraftRevision = { text: "", spans: [] };
const drafts = new WeakMap<object, Map<string, DraftState>>();

function draftState({ runtime, id, draftLifetime }: ChildChatOptions): DraftState {
  const lifetime = draftLifetime ?? runtime.native?.signal ?? runtime;
  let byChild = drafts.get(lifetime);
  if (!byChild) { byChild = new Map(); drafts.set(lifetime, byChild); }
  let state = byChild.get(id);
  if (!state) { state = { seen: new Set(), revision: undefined, session: undefined, sending: undefined, view: undefined }; byChild.set(id, state); }
  return state;
}

const errorText = (error: unknown) => oneLine(error instanceof Error ? error.message : String(error));

function appendDraft(before: DraftRevision, after: DraftRevision): DraftRevision {
  if (!before.text) return after;
  if (!after.text) return before;
  const offset = before.text.length + 1;
  return { text: `${before.text}\n${after.text}`, spans: [...before.spans, ...after.spans.map(({ id, start, end }) => ({ id, start: start + offset, end: end + offset }))] };
}

function trackEdit(draft: DraftRevision, text: string): DraftRevision {
  if (text === draft.text) return draft;
  if (!draft.spans.length) return { text, spans: [] };
  const old = draft.text;
  const common = Math.min(old.length, text.length);
  let prefix = 0, suffix = 0;
  while (prefix < common && old[prefix] === text[prefix]) prefix++;
  while (suffix < common && old[old.length - 1 - suffix] === text[text.length - 1 - suffix]) suffix++;
  // Keep only ranges outside every placement of the native splice. If repeated text makes
  // the change ambiguous, drop its provenance rather than attributing it to a different ID.
  const stablePrefix = Math.min(prefix, common - suffix);
  const stableSuffixStart = old.length - Math.min(suffix, common - prefix);
  const shift = text.length - old.length;
  const spans = draft.spans.flatMap(span => {
    if (span.end <= stablePrefix) return [span];
    if (span.start >= stableSuffixStart) return [{ ...span, start: span.start + shift, end: span.end + shift }];
    return [];
  }).filter(({ start, end }) => (start === 0 || text[start - 1] === "\n") &&
    (end === text.length || text[end - 1] === "\n" || text[end] === "\n"));
  return { text, spans };
}

function submittedIds(draft: DraftRevision, text: string): string[] {
  const trimmed = text !== draft.text;
  if (trimmed && text !== draft.text.trim()) return [];
  const from = trimmed ? draft.text.length - draft.text.trimStart().length : 0;
  const to = from + text.length;
  return draft.spans.filter(({ start, end }) => start < to && end > from &&
    draft.text.slice(Math.max(start, from), Math.min(end, to)).trim()).map(({ id }) => id);
}

interface OwnedChild { agent: AgentRecord; chain: Map<string, AgentRecord> }

async function readOwnedChild(runtime: HarnessRuntime, id: string): Promise<OwnedChild> {
  if (id === runtime.scope.agentId) throw new Error("Use the root chat for this agent.");
  const agent = await runtime.sessions.requireAgent(id);
  if (agent.id !== id) throw new Error("Child identity changed.");
  const chain = new Map([[id, agent]]);
  let cursor = agent;
  while (cursor.id !== runtime.scope.agentId) {
    const parent = cursor.parentId;
    if (!parent || chain.has(parent)) throw new Error("Child is outside your ownership subtree.");
    cursor = await runtime.sessions.requireAgent(parent);
    if (cursor.id !== parent) throw new Error("Child ownership identity changed.");
    chain.set(parent, cursor);
  }
  return { agent, chain };
}

export async function requireOwnedChild(runtime: HarnessRuntime, id: string): Promise<AgentRecord> {
  return (await readOwnedChild(runtime, id)).agent;
}

function sameSavedIdentity(a: AgentRecord, b: AgentRecord): boolean {
  return a.id === b.id && a.parentId === b.parentId && a.session?.id === b.session?.id && a.session?.file === b.session?.file &&
    a.workspaceId === b.workspaceId && a.workingCopyId === b.workingCopyId;
}

export function sameChildIdentity(a: AgentRecord, b: AgentRecord): boolean {
  return sameSavedIdentity(a, b) && a.policyRevision === b.policyRevision &&
    a.model?.provider === b.model?.provider && a.model?.id === b.model?.id;
}

function sameAuthority(a: OwnedChild, b: OwnedChild, same = sameChildIdentity): boolean {
  return a.chain.size === b.chain.size && [...a.chain].every(([id, agent]) => {
    const current = b.chain.get(id);
    return current !== undefined && same(agent, current);
  });
}

/** Replaces internal identifiers (agent, run, session, workspace) with neutral text. */
export function redactIds(text: string, ids: Iterable<string | undefined>): string {
  let out = text;
  for (const id of [...new Set(ids)].filter((id): id is string => typeof id === "string" && id.length >= 4).sort((a, b) => b.length - a.length)) {
    out = out.split(id).join("[id]");
  }
  return out;
}

/**
 * The exact run's outcome summary, read under the same transcript authorization and
 * pre/post ownership checks the viewer uses. Undefined unless every check holds.
 */
export async function readOwnedRunSummary(runtime: HarnessRuntime, childId: string, runId: string, stillCurrent: () => boolean): Promise<string | undefined> {
  const before = await readOwnedChild(runtime, childId);
  await runtime.transcripts.requireReadable(runtime.scope.agentId, childId);
  if (!stillCurrent()) return undefined;
  const outcome = await runtime.sessions.latestOutcome?.(childId);
  const after = await readOwnedChild(runtime, childId);
  await runtime.transcripts.requireReadable(runtime.scope.agentId, childId);
  if (!stillCurrent() || !sameAuthority(before, after) || !sameRun(before.agent, after.agent)) return undefined;
  if (outcome?.agentId !== childId || outcome.runId !== runId || typeof outcome.summary !== "string" || !outcome.summary) return undefined;
  const ids = [runId, ...[...after.chain.values()].flatMap(agent => [agent.id, agent.activeRunId, agent.lastRunId, agent.session?.id, agent.workspaceId, agent.workingCopyId])];
  return redactIds(outcome.summary, ids);
}

function sameRun(a: AgentRecord, b: AgentRecord): boolean {
  return a.activeRunId === b.activeRunId && a.lastRunId === b.lastRunId;
}

/** Crops the rendered (unframed) composer window around Pi's caret; never rewrites the draft. */
function cropComposer(lines: string[], rows: number): string[] {
  if (lines.length <= rows) return lines;
  if (rows <= 0) return [];
  const caret = lines.findIndex(line => line.includes(native.CURSOR_MARKER));
  const start = Math.max(0, Math.min(caret - Math.floor(rows / 2), lines.length - rows));
  return lines.slice(start, start + rows);
}

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export function clock(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

/** `─ name ──── status · model · elapsed ─`: public name only, never an internal ID. */
export function titleRule(width: number, agent: AgentRecord | undefined, metrics?: { startedAt: number; endedAt?: number }, statusText?: string): string {
  const name = oneLine(agent?.name ?? "agent");
  const status = statusText ?? (agent ? agent.status === "waiting-approval" ? "needs approval" : agent.status : "loading");
  const model = agent?.model?.id && statusText === undefined ? ` · ${oneLine(agent.model.id)}` : "";
  const time = metrics ? ` · ${clock((metrics.endedAt ?? Date.now()) - metrics.startedAt)}` : "";
  const left = `─ ${name} `;
  const right = ` ${status}${model}${time} ─`;
  const fill = width - native.visibleWidth(left) - native.visibleWidth(right);
  return native.truncateToWidth(fill >= 1 ? `${left}${"─".repeat(fill)}${right}` : `${left}${right}`, Math.max(1, width));
}

export class ChildChat {
  get focused(): boolean { return this.#focused; }
  set focused(value: boolean) { if (!value) this.#stopArmed = undefined; this.#focused = value; this.input.focused = value && this.#composing && !this.options.readOnly; }
  readonly input: CustomEditor;
  readonly options: ChildChatOptions;
  #closed = false;
  #busy = false;
  #refreshing = false;
  #historyDirty = false;
  #liveDirty = false;
  #draftDirty = false;
  #generation = 0;
  #snapshot: OwnedChild | undefined;
  #chainIds: Set<string>;
  #history: Entry[] = [];
  #outcome: Entry | undefined;
  #live: Entry | undefined;
  #rendered = new Map<string, string[]>();
  #placeholder = "Loading child transcript…";
  #notice = "";
  #backHit: Hit | undefined;
  #latestHit: Hit | undefined;
  #draftVisible = false;
  /** The composer is hidden until Enter opens it; the transcript is read-only by default. */
  #composing = false;
  /** `x` arms a stop; a second `x` stops, any other key disarms. */
  /** Stop confirmation bound to the run and view generation painted when `x` was first pressed. */
  #stopArmed: { run: string; generation: number } | undefined;
  #paintedRun: string | undefined;
  #metrics: { runId: string; startedAt: number; endedAt?: number; activity: string; toolUses: number } | undefined;
  #focused = true;
  #composerFrame: ComposerFrame | undefined;
  #internalEdit = false;
  #editorChanges: { texts: string[]; preserveSpans: boolean } | undefined;
  readonly #draft: DraftState;
  #lines: string[] = [];
  #top = 0;
  #height = 1;
  #following = true;
  readonly #unsubscribe: (() => void)[] = [];
  readonly #backKey: string | undefined;
  /** Shown key first; an unclaimed F-key remains an undisplayed compatibility alias. */
  readonly #backKeys: string[];
  readonly #pageKeys: { up: string[]; down: string[]; label: string | undefined; downLabel: string | undefined };

  constructor(options: ChildChatOptions) {
    this.options = options;
    const { tui, theme, keys, runtime, id, readOnly } = options;
    this.#draft = draftState(options);
    this.input = new CustomEditor(tui, { borderColor: text => theme.fg("border", text), selectList: getSelectListTheme() }, keys);
    this.input.focused = false;
    if (!readOnly && this.#current()) this.#draft.view = this;
    this.input.onChange = () => {
      if (this.#internalEdit || !this.#editable()) return;
      const text = this.input.getExpandedText();
      if (this.#editorChanges) this.#editorChanges.texts.push(text);
      else this.#storeDraft({ text, spans: [] });
    };
    this.input.onSubmit = text => {
      if (!this.#editable()) return;
      // Pi reports its automatic clear before onSubmit. Track any preceding edits (such as
      // deleting the legacy backslash), then restore the actual draft until a receipt arrives.
      this.#editorChanges?.texts.pop();
      this.#flushEditorChanges();
      this.#setEditorText(this.#draft.revision?.text ?? "");
      this.#setComposing(false);
      void this.#send("steer", text);
    };
    this.input.onEscape = () => { this.#cancelComposer(); };
    this.input.onAction("app.message.followUp", () => { this.#setComposing(false); void this.send("followUp"); });
    // Prefer laptop-friendly Shift+arrows; never take a key the user bound to a Pi action.
    const free = unclaimedKeys(keys, ["shift+left", "shift+up", "shift+down", "f10", "f9", "f8", "f7", "f6", "f5", "f4", "f3", "f2", "f1", "f11", "f12"]);
    const candidates: string[] = [...free];
    this.#backKeys = [...candidates.filter(key => key === "shift+left"), ...candidates.filter(key => key.startsWith("f")).slice(0, 1)];
    this.#backKey = this.#backKeys[0];
    const shiftPaging = free.has("shift+up") && free.has("shift+down");
    // Legacy page keys stay aliases unless a non-paging action (e.g. a remapped undo) claims them.
    const pagingActions = ["tui.editor.pageUp", "tui.editor.pageDown", "tui.select.pageUp", "tui.select.pageDown", "tui.altScreen.pageUp", "tui.altScreen.pageDown"];
    const legacy = unclaimedKeys(keys, ["pageup", "pagedown"], pagingActions);
    const up = [...shiftPaging ? ["shift+up"] : [], ...legacy.has("pageup") ? ["pageUp"] : []];
    const down = [...shiftPaging ? ["shift+down"] : [], ...legacy.has("pagedown") ? ["pageDown"] : []];
    this.#pageKeys = { up, down,
      label: shiftPaging ? "Shift+↑/↓" : legacy.size === 2 ? "PgUp/PgDn" : undefined,
      downLabel: shiftPaging ? "Shift+↓" : legacy.has("pagedown") ? "PgDn" : undefined };
    this.#chainIds = new Set([id, runtime.scope.agentId]);
    this.#unsubscribe.push(runtime.events.subscribe("agent.changed", event => {
      const prior = this.#snapshot?.chain.get(event.id);
      if (!prior) { if (this.#chainIds.has(event.id)) this.#requestHistory(); return; }
      if (!sameChildIdentity(prior, event) || (event.id === id && !sameRun(prior, event))) this.#invalidateSnapshot();
      else if (event.id === id && prior.status !== event.status) this.#requestHistory();
    }));
    this.#unsubscribe.push(runtime.events.subscribe("policy.changed", event => {
      if (this.#chainIds.has(event.agentId)) this.#invalidateSnapshot();
    }));
    this.#unsubscribe.push(runtime.events.subscribe("transcript.changed", event => {
      if (event.agentId === id) this.#requestHistory(true);
    }));
    this.#unsubscribe.push(runtime.events.subscribe("run.settled", event => {
      const agent = this.#snapshot?.agent;
      if (event.agentId === id && (!agent || event.runId === (agent.activeRunId ?? agent.lastRunId))) this.#requestHistory(true);
    }));
    this.#unsubscribe.push(runtime.events.subscribe("draft.restored", event => {
      if (!readOnly && event.agentId === id) { this.#draftDirty = true; this.#scheduleRefresh(); }
    }));
    this.#unsubscribe.push(runtime.events.subscribe("child.live.changed", event => {
      if (!readOnly && event.agentId === id && event.runId === this.#snapshot?.agent.activeRunId) {
        this.#liveDirty = true;
        this.#scheduleRefresh();
      }
    }));
    this.#unsubscribe.push(runtime.events.subscribe("child.metrics.changed", event => {
      if (event?.agentId !== id || typeof event.runId !== "string" || !this.#current()) return;
      const agent = this.#snapshot?.agent;
      if (agent && event.runId !== (agent.activeRunId ?? agent.lastRunId)) return;
      if (this.#metrics?.runId === event.runId && this.#metrics.endedAt !== undefined && event.endedAt === undefined) return;
      this.#metrics = { runId: event.runId, startedAt: event.startedAt, ...(event.endedAt === undefined ? {} : { endedAt: event.endedAt }),
        activity: event.activity === "tool" && event.toolName ? `using ${oneLine(event.toolName).slice(0, 32)}…` : event.activity === "idle" ? "" : `${event.activity}…`,
        toolUses: event.toolUses };
      options.changed();
    }));
    this.#unsubscribe.push(runtime.events.subscribe("input.changed", event => {
      if (event.agentId !== options.id || !this.#current()) return;
      this.#notice = `Input ${event.state}.`;
      options.changed();
    }));
    runtime.native?.signal.addEventListener("abort", this.#onAbort, { once: true });
    options.draftLifetime?.addEventListener("abort", this.#onAbort, { once: true });
    this.requestRefresh();
  }

  #lifetimeCurrent(): boolean { return !this.options.draftLifetime?.aborted && !this.options.runtime.native?.signal.aborted; }
  #current(): boolean { return !this.#closed && this.#lifetimeCurrent() && this.options.isCurrent(); }
  #editable(): boolean { return this.#current() && this.#draft.view === this && this.#draftVisible; }
  #onAbort = (): void => { this.dispose(); };
  invalidate(): void { this.#stopArmed = undefined; this.#composerFrame = undefined; this.input.invalidate(); }

  get composing(): boolean { return this.#composing; }
  #setComposing(value: boolean): void {
    this.#composing = value && !this.options.readOnly;
    this.input.focused = this.#focused && this.#composing;
    if (!this.#composing) this.#composerFrame = undefined;
    this.options.changed();
  }
  /** Esc in the composer drops an unsent draft (recovered inputs stay) and hides the composer. */
  #cancelComposer(): void {
    if (this.#editable() && !this.#draft.sending && !this.#draft.revision?.spans.length && this.#draft.revision?.text) {
      this.#setEditorText("");
      this.#storeDraft(emptyDraft);
    }
    this.#setComposing(false);
  }
  #running(): boolean {
    const agent = this.#snapshot?.agent;
    return !!agent?.activeRunId || ["starting", "running", "waiting-approval", "stopping"].includes(agent?.status ?? "");
  }

  #setEditorText(text: string): string {
    this.#internalEdit = true;
    try { this.input.setText(text); return this.input.getExpandedText(); }
    finally { this.#internalEdit = false; }
  }

  #storeDraft(draft: DraftRevision): void {
    this.#draft.revision = draft;
    this.options.saveDraft(this.options.id, draft.text);
  }

  #flushEditorChanges(): void {
    const changes = this.#editorChanges;
    if (!this.#editable() || !changes?.texts.length) return;
    const before = this.#draft.revision ?? emptyDraft;
    let next = before;
    for (const text of changes.texts.splice(0)) {
      next = changes.preserveSpans ? trackEdit(next, text) : { text, spans: [] };
    }
    if (next !== before) this.#storeDraft(next);
  }

  #showDraft(agent: AgentRecord): void {
    if (this.#draft.view !== this || this.#draftVisible) return;
    const { session } = this.#draft;
    if (session && (session.id !== agent.session.id || session.file !== agent.session.file)) {
      this.#notice = "Draft is bound to another child session.";
      return;
    }
    this.#draft.session = agent.session;
    const stored = this.options.readDraft(this.options.id) ?? "";
    const text = this.#setEditorText(stored);
    if (this.#draft.revision?.text !== text || text !== stored) this.#storeDraft({ text, spans: [] });
    this.#draftVisible = true;
    this.#draftDirty = true;
  }

  #hideDraft(): void {
    if (!this.#draftVisible) return;
    this.#draftVisible = false;
    this.#setEditorText("");
  }
  dispose(): void {
    if (this.#closed) return;
    if (this.#draft.view === this) this.#draft.view = undefined;
    this.#closed = true;
    this.#generation++;
    this.#clearSnapshot("");
    for (const unsubscribe of this.#unsubscribe.splice(0)) unsubscribe();
    this.options.runtime.native?.signal.removeEventListener("abort", this.#onAbort);
    this.options.draftLifetime?.removeEventListener("abort", this.#onAbort);
  }
  #back(): void { if (this.#current()) this.options.back(); }

  requestRefresh(): void {
    if (!this.options.readOnly) this.#draftDirty = true;
    this.#requestHistory();
  }

  #requestHistory(boundary = false): void {
    if (!this.#current()) return;
    this.#historyDirty = true;
    if (boundary && this.#live !== undefined) { this.#live = undefined; this.options.changed(); }
    this.#scheduleRefresh();
  }

  #clearSnapshot(placeholder: string): void {
    this.#hideDraft();
    this.#snapshot = undefined;
    this.#history = [];
    this.#outcome = undefined;
    this.#live = undefined;
    this.#rendered.clear();
    this.#placeholder = placeholder;
  }

  #invalidateSnapshot(): void {
    if (!this.#current()) return;
    this.#generation++;
    this.#stopArmed = undefined;
    if (!this.options.readOnly) this.#draftDirty = true;
    this.#clearSnapshot("Refreshing child transcript…");
    this.options.changed();
    this.#requestHistory();
  }

  #scheduleRefresh(): void {
    if (!this.#current() || this.#refreshing) return;
    this.#refreshing = true;
    queueMicrotask(() => { void this.#refresh(); });
  }

  async #recover(generation: number): Promise<void> {
    const displayed = this.#snapshot;
    if (!displayed || !this.#editable()) return;
    const { runtime, id } = this.options;
    const inputs = await runtime.sessions.readDraft(id).catch(error => {
      if (this.#refreshCurrent(generation)) this.#notice = `Recovered draft unavailable: ${errorText(error)}`;
      return undefined;
    });
    if (!inputs || !this.#refreshCurrent(generation)) return;
    const fresh = inputs.filter(input => !this.#draft.seen.has(input.id));
    if (!fresh.length) return;
    const current = await this.#readableChild();
    if (!this.#refreshCurrent(generation) || !this.#editable()) return;
    if (!sameAuthority(displayed, current) || !sameRun(displayed.agent, current.agent)) { this.#invalidateSnapshot(); return; }
    const before = this.#draft.revision ?? emptyDraft;
    const suffixStart = before.text.length ? before.text.length + 1 : 0;
    const spans: RecoveredSpan[] = [];
    let text = before.text;
    this.#internalEdit = true;
    try {
      // Insert via Pi's editor so the tracked offsets use its newline/tab normalization.
      this.input.setText(text);
      for (const input of fresh) {
        if (this.#draft.seen.has(input.id)) continue;
        this.#draft.seen.add(input.id);
        if (!input.text) continue;
        const separator = text ? "\n" : "";
        const start = text.length + separator.length - suffixStart;
        this.input.insertTextAtCursor(separator + input.text);
        text = this.input.getExpandedText();
        spans.push({ id: input.id, start, end: text.length - suffixStart });
      }
    } finally { this.#internalEdit = false; }
    const appended = { text: text.slice(suffixStart), spans };
    const next = appendDraft(before, appended);
    const sending = this.#draft.sending;
    if (sending?.expected === before) {
      sending.expected = next;
      sending.recoveredAfterSend = appendDraft(sending.recoveredAfterSend, appended);
    }
    if (next !== before) this.#storeDraft(next);
  }

  async #readableChild(): Promise<OwnedChild> {
    const { runtime, id } = this.options;
    const child = await readOwnedChild(runtime, id);
    await runtime.transcripts.requireReadable(runtime.scope.agentId, id);
    return child;
  }

  #refreshCurrent(generation: number): boolean { return this.#current() && generation === this.#generation; }

  async #refreshHistory(generation: number): Promise<void> {
    const { runtime, id, readOnly } = this.options;
    const child = await this.#readableChild();
    if (!this.#refreshCurrent(generation)) return;
    const previous = this.#snapshot;
    if (previous && (!sameAuthority(previous, child) || !sameRun(previous.agent, child.agent))) {
      this.#invalidateSnapshot();
      return;
    }
    this.#chainIds = new Set(child.chain.keys());
    const receiver = runtime.scope.agentId;
    const through = await runtime.transcripts.lastCompletedEntry(receiver, id).catch(error => {
      if (isNoVisibleMessagesError(error)) return undefined;
      throw error;
    });
    const projection = through === undefined ? undefined : await runtime.transcripts.readVisibleMessagesThrough(receiver, id, through, 256 * 1024);
    const outcome = await runtime.sessions.latestOutcome?.(id);
    const current = await this.#readableChild();
    if (!this.#refreshCurrent(generation) || (!previous && this.#historyDirty)) return;
    if (!sameAuthority(child, current) || !sameRun(child.agent, current.agent)) { this.#invalidateSnapshot(); return; }
    this.#snapshot = current;
    this.#showDraft(current.agent);
    this.#history = projection?.messages.map(message => ({ label: `${message.role}:`, text: safeText(message.text), markdown: message.role === "assistant" })) ?? [];
    if (projection?.truncated) this.#history.unshift({ label: "", text: "[Earlier transcript omitted: byte-limited]", markdown: false });
    this.#outcome = outcome?.agentId === id ? { label: `Latest result · ${oneLine(outcome.status)}:`, text: safeText(outcome.summary), markdown: true } : undefined;
    this.#liveDirty = !readOnly && !!current.agent.activeRunId;
  }

  async #refreshLive(generation: number): Promise<void> {
    const { runtime, id } = this.options;
    const child = this.#snapshot;
    const run = child?.agent.activeRunId;
    if (!child || !run || !runtime.native?.readLiveChildText) return;
    const live = await runtime.native.readLiveChildText(id, run).catch(() => undefined);
    if (!this.#refreshCurrent(generation) || this.#historyDirty) return;
    const current = await this.#readableChild();
    if (!this.#refreshCurrent(generation) || this.#historyDirty) return;
    if (!sameAuthority(child, current) || !sameRun(child.agent, current.agent)) { this.#invalidateSnapshot(); return; }
    // The host can return no snapshot if a newer delta supersedes its read.
    if (live === undefined && this.#liveDirty) return;
    this.#live = live ? { label: "assistant (live):", text: safeText(live), markdown: true } : undefined;
  }

  async #refresh(): Promise<void> {
    try {
      while (this.#current() && (this.#historyDirty || this.#draftDirty || this.#liveDirty)) {
        const generation = this.#generation;
        const work = this.#historyDirty ? "history" : this.#draftDirty ? "draft" : "live";
        try {
          if (work === "history") { this.#historyDirty = false; await this.#refreshHistory(generation); }
          else if (work === "draft") { this.#draftDirty = false; await this.#recover(generation); }
          else { this.#liveDirty = false; await this.#refreshLive(generation); }
        } catch (error) {
          if (this.#refreshCurrent(generation)) this.#clearSnapshot(`Child transcript unavailable: ${errorText(error)}`);
        }
        if (this.#refreshCurrent(generation)) this.options.changed();
      }
    } finally { this.#refreshing = false; }
  }

  send(intent: InputIntent): Promise<void> {
    this.#flushEditorChanges();
    return this.#send(intent, this.#draft.revision?.text.trim() ?? "");
  }

  async #send(intent: InputIntent, text: string): Promise<void> {
    if (!this.#editable() || this.#busy || this.#draft.sending || !text.trim()) return;
    const { runtime, id } = this.options;
    const displayed = this.#snapshot;
    const generation = this.#generation;
    const draft = this.#draft.revision ?? emptyDraft;
    const recoveredIds = submittedIds(draft, text);
    const runId = displayed?.agent.activeRunId;
    const active = displayed && runId ? { target: displayed, runId, abort: new AbortController() } : undefined;
    const sending: PendingSend = { active, awaitingReceipt: true, expected: draft, recoveredAfterSend: emptyDraft };
    this.#draft.sending = sending;
    this.#notice = "";
    let notice: string | undefined;
    try {
      if (!displayed) throw new Error("Wait for the child to refresh.");
      const { agent } = displayed;
      if (["starting", "stopping"].includes(agent.status)) throw new Error(`Input unavailable while ${agent.status}; draft retained.`);
      if (!runtime.native?.sendChildInput) throw new Error("Child input is unavailable on this host; draft retained.");
      const current = await this.#readableChild().catch(error => {
        if (this.#refreshCurrent(generation)) this.#invalidateSnapshot();
        throw error;
      });
      if (!this.#editable() || generation !== this.#generation) return;
      if (!sameAuthority(displayed, current)) this.#invalidateSnapshot();
      if (generation !== this.#generation || !sameRun(agent, current.agent) || ["starting", "stopping"].includes(current.agent.status)) {
        throw new Error("The displayed child run or session changed; draft retained.");
      }
      active?.abort.signal.throwIfAborted();
      const input = { id: randomUUID(), text, intent };
      const receipt = active
        ? await runtime.native.sendChildInput(id, input, active.runId, { signal: active.abort.signal })
        : await runtime.native.sendChildInput(id, input, { idleAfterRunId: agent.lastRunId ?? null });
      sending.awaitingReceipt = false;
      if (!this.#lifetimeCurrent()) return;
      if (receipt.agentId !== id || receipt.id !== input.id || !["started", "queued", "handled"].includes(receipt.disposition)) {
        throw new Error("Child input receipt mismatch; draft retained.");
      }
      const view = this.#draft.view;
      const owner = view ?? this;
      if (this.#draft.revision === sending.expected && sending.expected.text === (owner.options.readDraft(id) ?? "")) {
        owner.#storeDraft(sending.recoveredAfterSend);
        if (view && view.#editable()) view.#setEditorText(sending.recoveredAfterSend.text);
      } else if (this.#draft.revision && recoveredIds.length) {
        const { text, spans } = this.#draft.revision;
        this.#draft.revision = { text, spans: spans.filter(span => !recoveredIds.includes(span.id)) };
      }
      notice = receipt.disposition === "queued" ? "Input queued, not yet delivered." : receipt.disposition === "handled" ? "Input handled by child hook." : "Child run started.";
      if (recoveredIds.length) {
        if (!runtime.sessions.acknowledgeDraft) notice += " This host cannot acknowledge recovered drafts; they may reappear after restart.";
        else {
          try {
            await runtime.sessions.acknowledgeDraft(id, recoveredIds);
          } catch (error) {
            notice += ` Recovered draft acknowledgement failed; inputs may reappear after restart: ${errorText(error)}`;
          }
        }
      }
    } catch (error) {
      // The stop supplies the result of an explicit cancellation; no receipt means no draft cleanup.
      if (!active?.abort.signal.aborted) notice = errorText(error);
    } finally {
      this.#draft.sending = undefined;
      const view = this.#draft.view;
      if (view && view.#current()) {
        if (notice) view.#notice = notice;
        view.options.changed();
        view.requestRefresh();
      }
    }
  }

  async interrupt(): Promise<void> {
    if (!this.#current()) return;
    if (this.options.readOnly) { this.#back(); return; }
    const displayed = this.#snapshot;
    if (!displayed) return;
    const { agent } = displayed;
    const run = agent.activeRunId;
    const pending = this.#draft.sending;
    if (!run && pending?.awaitingReceipt && !pending.active && this.#editable()) {
      this.#notice = "Child start is still preflighting; no active run to stop yet.";
      this.options.changed();
      return;
    }
    if (!run && !["starting", "stopping", "running", "waiting-approval"].includes(agent.status)) { this.#back(); return; }
    if (!this.#editable() || this.#busy || agent.status === "stopping") return;
    const generation = this.#generation;
    this.#busy = true;
    this.options.changed();
    try {
      if (!run) throw new Error("The starting run cannot be fenced on this host.");
      if (!this.options.runtime.native?.sendChildInput) throw new Error("Child control is unavailable on this host.");
      let checked: OwnedChild | undefined;
      const requireOwnedIdentity = async () => {
        const child = await readOwnedChild(this.options.runtime, this.options.id);
        if (!sameAuthority(displayed, child, sameSavedIdentity)) throw new Error("The selected child identity changed.");
        checked = child;
        return child.agent;
      };
      const beforeStop = () => {
        if (!this.#refreshCurrent(generation) || !this.#editable() || !checked || !sameAuthority(displayed, checked)) {
          throw new Error("Child view or authority is no longer current.");
        }
      };
      const active = pending?.active;
      if (pending?.awaitingReceipt && active?.runId === run && sameAuthority(displayed, active.target)) {
        // Cancel only after checking the exact active target, but before waiting for the input lock.
        const current = await requireOwnedIdentity();
        beforeStop();
        if (current.activeRunId !== run || !["starting", "running", "waiting-approval"].includes(current.status)) {
          throw new Error("The displayed child run changed; no interruption was requested.");
        }
        if (this.#draft.sending === pending && pending.awaitingReceipt) active.abort.abort(new Error("Input cancelled while stopping this run; draft retained."));
      }
      await stopChild(this.options.runtime, this.options.id, requireOwnedIdentity, run, beforeStop);
      if (this.#current()) this.#notice = "Stopped this run. Unsent inputs are kept in the draft.";
    } catch (error) { if (this.#current()) this.#notice = errorText(error); }
    finally { this.#busy = false; if (this.#current()) this.requestRefresh(); }
  }

  render(width: number, rows = this.options.tui.terminal.rows): string[] {
    if (!this.#current()) return [];
    const { theme, readOnly } = this.options;
    width = Math.max(1, width);
    const clip = (text: string) => native.truncateToWidth(text, width);
    const agent = this.#snapshot?.agent;
    this.#latestHit = undefined;
    if (rows < 1) {
      this.#composerFrame = undefined;
      this.#height = 0;
      this.#backHit = undefined;
      return [];
    }
    const running = this.#running();
    this.#paintedRun = this.#snapshot?.agent.activeRunId;
    const armedRun = this.#stopArmed;
    if (armedRun && (armedRun.generation !== this.#generation || armedRun.run !== this.#paintedRun)) this.#stopArmed = undefined;
    const composing = this.#composing && this.#editable();
    // Omit the page hint when no complete key pair is available; wheel scrolling still works.
    const paging = this.#pageKeys.label ? `${this.#pageKeys.label === "Shift+↑/↓" ? "shift+↑↓" : this.#pageKeys.label} page` : "";
    const backHint = this.#backKey ? `${keyLabel(this.#backKey).toLowerCase()} back` : "esc back";
    const hint = this.#stopArmed ? `press x again to stop ${oneLine(agent?.name ?? "this agent")}`
      : composing ? "enter send · esc cancel"
      : [readOnly ? "" : `enter ${running ? "steer" : "resume"}`, !readOnly && running ? "x stop" : "", paging, backHint].filter(Boolean).join(" · ");
    const titleText = titleRule(width, agent, this.#metrics);
    let header = [theme.fg("border", titleText)];
    if (agent) header.push(clip(` Task: ${oneLine(agent.task)}`));
    let editor: string[] = [];
    if (composing) {
      const prefix = running ? " steer › " : " resume › ";
      const indent = native.visibleWidth(prefix);
      const content = this.input.render(Math.max(1, width - indent)).slice(1, -1);
      editor = content.map((line, index) => `${index ? " ".repeat(indent) : theme.fg("accent", prefix)}${line}`);
    }
    const notice = this.#busy ? "Stopping this run…" : this.#notice ||
      (this.#draft.sending && this.#editable() ? this.#draft.sending.awaitingReceipt ? "Waiting for the previous input receipt…" : "Saving the input receipt…" : "");
    // Body lines are independent of the viewport height, so wrap them first.
    const bodyWidth = width;
    const entries = agent ? [...this.#history, this.#live, this.#outcome].filter((entry): entry is Entry => !!entry) : [];
    const cache = new Map<string, string[]>();
    const blocks = entries.map(entry => {
      const key = `${bodyWidth}\0${entry.markdown}\0${entry.text}`;
      const lines = cache.get(key) ?? this.#rendered.get(key) ?? renderEntryText(entry, bodyWidth);
      cache.set(key, lines);
      return entry.label ? [theme.fg("muted", entry.label), ...lines] : lines;
    });
    this.#rendered = cache; // retain only blocks still displayed
    this.#lines = blocks.length ? blocks.flatMap((block, i) => i ? ["", ...block] : block)
      : ((agent ? "" : this.#placeholder) || "No completed visible messages yet.").split("\n").flatMap(line => native.wrapTextWithAnsi(line, bodyWidth));
    const metrics = this.#metrics;
    if (running && metrics && metrics.endedAt === undefined && metrics.activity) {
      this.#lines = [...this.#lines, "", theme.fg("accent", ` ${SPINNER[Math.floor(Date.now() / 100) % SPINNER.length]} ${metrics.activity}`)];
    }
    const rule = theme.fg("border", "─".repeat(width));
    let footer = [rule, theme.fg("dim", clip(` ${hint}`))];
    let status = notice ? [theme.fg("dim", clip(` ${notice}`))] : [];
    // Drop chrome first when short; the title and key hint are kept longest.
    const minBody = Number(rows > 3);
    const need = () => header.length + status.length + editor.length + footer.length + minBody;
    if (rows < need() + 1) header = header.slice(0, 1);
    if (rows < need()) status = [];
    if (rows < need()) footer = footer.slice(1);
    // While composing, the caret line outranks the key hint and then the title.
    if (editor.length && rows - header.length - footer.length - minBody < 1) footer = [];
    if (editor.length && rows - header.length - footer.length - minBody < 1) header = [];
    editor = cropComposer(editor, Math.max(0, rows - header.length - footer.length - minBody));
    if (rows < need()) footer = [];
    if (rows < need()) header = [];
    let held = "";
    this.#height = Math.max(0, rows - header.length - status.length - footer.length - editor.length);
    const end = Math.max(0, this.#lines.length - this.#height);
    if (agent) this.#top = this.#following ? end : Math.min(this.#top, end);
    if (agent && !this.#following && this.#top < end && this.#height > 1) {
      const label = "↓ Jump to latest";
      held = `${" ".repeat(Math.max(0, width - native.visibleWidth(label) - 1))}${label}`;
      this.#height--;
    }
    const top = agent ? Math.min(this.#top, Math.max(0, this.#lines.length - this.#height)) : 0;
    const body = this.#lines.slice(top, top + this.#height);
    const jump = held ? [theme.fg("accent", clip(held))] : [];
    const lines = [...header, ...body, ...jump, ...status, ...editor, ...footer].map(clip);
    const terminal = this.options.tui.terminal;
    this.#composerFrame = editor.length ? { terminalRows: terminal.rows, terminalColumns: terminal.columns, viewportRows: rows } : undefined;
    const hit = (kind: Hit["kind"], y: number, text: string): Hit => ({ kind, generation: this.#generation, rows: terminal.rows, columns: width,
      height: lines.length, y, width: native.visibleWidth(text), text });
    // The title rule doubles as the click target for Back.
    this.#backHit = header.length ? hit("back", 0, clip(titleText)) : undefined;
    if (held) this.#latestHit = hit("latest", header.length + body.length, clip(held));
    return lines;
  }

  #scroll(delta: number | "end"): void {
    if (!this.#height) return;
    const end = Math.max(0, this.#lines.length - this.#height);
    this.#top = delta === "end" ? end : Math.max(0, Math.min(end, this.#top + delta));
    this.#following = this.#top === end;
    this.options.changed();
  }

  handleInput(data: string, viewportRows?: number): void {
    if (!this.#current()) return;
    // A held key (Kitty repeat) never counts as a deliberate second stop press. Scoped to the
    // stop shortcut: in the composer a held `x` must keep typing.
    if (!(this.#composing && this.#editable()) && native.isKeyRepeat(data) && native.matchesKey(data, "x")) return;
    // Any key other than a fresh `x` disarms the stop confirmation, including paging.
    if (this.#stopArmed && !native.matchesKey(data, "x")) { this.#stopArmed = undefined; this.options.changed(); }
    if (this.#backKeys.some(key => native.matchesKey(data, key))) { this.#stopArmed = undefined; this.#back(); return; }
    const { keys, readOnly } = this.options;
    const composing = this.#composing && this.#editable();
    const pageUp = this.#pageKeys.up.some(key => native.matchesKey(data, key));
    const pageDown = this.#pageKeys.down.some(key => native.matchesKey(data, key));
    if ((pageUp || pageDown) && (!composing || !keys.matches(data, "tui.input.submit") && !keys.matches(data, "tui.input.newLine") &&
        !keys.matches(data, "app.interrupt") && !keys.matches(data, "app.message.followUp"))) {
      this.#scroll(pageUp ? -this.#height : this.#height); return;
    }
    if (!composing) {
      const armed = this.#stopArmed;
      this.#stopArmed = undefined;
      if (native.matchesKey(data, "x") && !readOnly && this.#running()) {
        const run = this.#snapshot?.agent.activeRunId;
        const painted = !!run && run === this.#paintedRun;
        if (armed && painted && armed.run === run && armed.generation === this.#generation) void this.interrupt();
        else if (painted) this.#stopArmed = { run, generation: this.#generation };
        this.options.changed();
        return;
      }
      if (armed) this.options.changed();
      if (keys.matches(data, "app.interrupt") || keys.matches(data, "tui.select.cancel") || native.matchesKey(data, "escape")) { this.#back(); return; }
      if (native.matchesKey(data, "home") || native.matchesKey(data, "end")) {
        this.#scroll(native.matchesKey(data, "end") ? "end" : -this.#lines.length); return;
      }
      if (!readOnly && this.#editable() && (keys.matches(data, "tui.input.submit") || native.matchesKey(data, "enter"))) {
        this.#setComposing(true);
      }
      return;
    }
    const frame = this.#composerFrame;
    const interrupt = keys.matches(data, "app.interrupt");
    // Once Pi reports changed geometry, require a new visible frame. Until Pi reports
    // the resize, we cannot invalidate the previous frame on geometry alone.
    if (!frame || !this.#matchesComposerFrame(frame) || (viewportRows !== undefined && frame.viewportRows !== viewportRows)) {
      this.#composerFrame = undefined;
      if (interrupt) this.#cancelComposer();
      return;
    }
    // Recheck on the next turn so pending TTY callbacks can update Pi's dimensions before
    // the editor clears on submit. Plain Enter can also submit in Pi's legacy bindings.
    if (!interrupt && (keys.matches(data, "tui.input.submit") || keys.matches(data, "app.message.followUp") || native.matchesKey(data, "enter"))) {
      const draft = this.#draft.revision;
      const { line, col } = this.input.getCursor();
      const generation = this.#generation;
      setImmediate(() => {
        const currentFrame = this.#composerFrame;
        if (!this.#matchesComposerFrame(frame)) {
          if (currentFrame === frame) this.#composerFrame = undefined;
          return;
        }
        if (!this.#editable() || generation !== this.#generation || draft !== this.#draft.revision ||
          !currentFrame || !this.#matchesComposerFrame(currentFrame) || currentFrame.viewportRows !== frame.viewportRows) return;
        const cursor = this.input.getCursor();
        if (cursor.line === line && cursor.col === col) this.#handleEditorInput(data);
      });
      return;
    }
    this.#handleEditorInput(data);
  }

  #matchesComposerFrame(frame: ComposerFrame): boolean {
    const terminal = this.options.tui.terminal;
    return frame.terminalRows === terminal.rows && frame.terminalColumns === terminal.columns;
  }

  #handleEditorInput(data: string): void {
    this.#editorChanges = { texts: [], preserveSpans: !this.options.keys.matches(data, "tui.editor.undo") };
    try { this.input.handleInput(data); }
    finally { this.#flushEditorChanges(); this.#editorChanges = undefined; }
    this.options.changed();
  }

  readonly #click = clickOn(
    (event): Hit | undefined => {
      if (!this.#current()) return undefined;
      const hit = [this.#backHit, this.#latestHit].find(hit => hit?.y === event.y);
      return hit?.generation === this.#generation && event.x >= 0 && event.x < hit.width &&
        stillDisplayed(this.options.tui, event, hit.text) ? hit : undefined;
    },
    (a, b) => a.kind === b.kind && a.generation === b.generation && a.rows === b.rows && a.columns === b.columns && a.height === b.height &&
      a.y === b.y && a.text === b.text,
    hit => { if (hit.kind === "back") this.#back(); else { this.#following = true; this.#scroll("end"); } },
  );

  /** Wheel scrolls the transcript only; it is always consumed so it never reaches the root view. */
  handleMouse = (event: MouseEvent): { handled: true; render?: boolean } | undefined => {
    if (event.type === "wheel") {
      if (this.#current() && event.wheelDelta) this.#scroll(event.wheelDelta);
      return { handled: true, render: false };
    }
    return this.#click(event);
  };
}
