import { randomUUID } from "node:crypto";
import type { DraftReference } from "../../core/attachments/index.ts";
import type { FileIdentity, LineRange } from "../../core/types.ts";
import type { PathCompletion } from "../../core/workspace/index.ts";
import { fileKey } from "../../core/workspace/paths.ts";
import type { VisibleThread } from "../../core/sessions/index.ts";
import type { AttachmentAutocompleteProvider, InlineSlot } from "./composer.ts";
import { formatInlineReference, formatTypedReference, parseInlineReferences } from "./inline.ts";
import type { TypedNamespace } from "./inline.ts";
import { validateRange } from "./service.ts";
import { markLeadingRow } from "../../core/pi/scoped-autocomplete.ts";

/**
 * Fence for one async insertion. Acquired synchronously (input epoch); `capture()` snapshots the
 * draft right after the stock editor applied the completion. `insert` pastes only while unchanged.
 */
export interface DraftFence { capture(): void; valid(): boolean; insert(token: string): boolean }
type Item = Parameters<AttachmentAutocompleteProvider["applyCompletion"]>[3];

export interface PickerPorts {
  /** `kind: "file"` drops folders before the limit (line-range queries). */
  completePaths(query: string, limit: number, options?: { readonly kind?: "file" | "directory"; readonly match?: "exact"; readonly signal?: AbortSignal }): Promise<readonly PathCompletion[]>;
  /** Bare-`@` file preview for the Pi cwd root only (one bounded metadata call; no prompts or reads). */
  previewFiles?(preferred: readonly { readonly path: string; readonly rootId?: string }[], limit: number, signal: AbortSignal): Promise<readonly PathCompletion[]>;
  currentCopyId(): Promise<string>;
  findThreads(query: string, limit: number, signal?: AbortSignal): Promise<readonly (VisibleThread & { readonly worktree?: string })[]>;
  threadRestriction?(): Promise<string | undefined>;
  captureThread(sourceId: string): Promise<DraftReference>;
  /** Current Pi skill inventory names (without the `skill:` prefix). */
  skills(): readonly string[];
  /** Runs the explicit Fetch field flow to completion, inserting via `insert`. Never called from typing alone. */
  openFetch(fence: DraftFence): Promise<void>;
  /**
   * Captures the live draft right after a stock completion was applied and returns a fenced
   * inserter: it pastes at the caret only if the root/session, input epoch and draft text are
   * unchanged (never overwriting newer text). Absent: async flows insert nothing.
   */
  draftFence?(): DraftFence | undefined;
  /** Pi-native single-choice dialog for the Threads/Skills rows. `undefined` = cancelled. */
  choose?(title: string, options: readonly string[]): Promise<string | undefined>;
  /** True while this binding/session is still the live one; checked around every dialog await. */
  live?(): boolean;
  /** Reports a failed follow-on flow (e.g. Fetch errors). */
  report?(error: unknown, flow?: string): void;
  /** Optional host editor hint (V1 ships no producer). Never scraped from editor state. */
  editorHint?(): string | undefined;
}
type Candidate =
  | { kind: "file"; path: PathCompletion; range?: LineRange }
  | { kind: "thread"; thread: VisibleThread & { readonly worktree?: string } }
  | { kind: "thread-restriction" }
  | { kind: "skill"; name: string }
  | { kind: "fetch" }
  | { kind: "category"; category: Category };
type Category = "thread" | "skill" | "fetch" | "file";
type Parsed = { prefix: string; category: "file" | "thread" | "skill" | "fetch"; query: string; range?: LineRange; scoped?: true };

const MAX_RECENTS = 20;
const LIMIT = 40;
/**
 * Bare-`@` preview: at most this many files/folders before the category block. With Pi's default
 * five visible rows the last category row is reached by the stock list scrolling.
 */
const PREVIEW_ROWS = 2;
const CATEGORIES = [
  { category: "file", label: "Files & Directories", description: "search files and folders (@file:)", names: ["files", "file", "directories", "folders"] },
  { category: "thread", label: "Threads", description: "attach a conversation snapshot", names: ["threads", "thread"] },
  { category: "skill", label: "Skills", description: "attach a skill", names: ["skills", "skill"] },
  { category: "fetch", label: "Fetch", description: "attach a web page", names: ["fetch"] },
] as const;
/** Typed-name rows (`@fet` → `@fetch`). The typed text must be a prefix of a category name. */
function matchingCategories(query: string): (typeof CATEGORIES)[number][] {
  const typed = query.toLowerCase();
  if (!/^[a-z]+$/.test(typed)) return [];
  return CATEGORIES.filter((entry) => entry.names.some((name) => name.startsWith(typed)));
}

function rangeSuffix(input: string): { path: string; range?: LineRange } {
  const match = /:(\d+)-(\d*)$/.exec(input) ?? /:(\d+)$/.exec(input);
  if (!match) return { path: input };
  const range: LineRange = { startLine: Number(match[1]), ...(match[2] ? { endLine: Number(match[2]) } : {}) };
  validateRange(range);
  return { path: input.slice(0, match.index), range };
}
function unquote(text: string): string {
  if (!text.startsWith('"')) return text;
  return JSON.parse(text.endsWith('"') && text.length > 1 ? text : `${text}"`) as string;
}
/** Only an `@` token at the cursor is a picker trigger; plain prose is never parsed into attachments. */
export function parseTrigger(before: string): Parsed | undefined {
  // Inside an explicit `@[...]` token nothing triggers (it is already a reference or prose).
  if (/(?:^|\s)@\[[^\]]*$/.test(before)) return undefined;
  const scoped = /(?:^|\s)(@file:("(?:[^"\\]|\\.)*(?:"(?::\d+(?:-\d*)?)?)?|[^\s"]*))$/.exec(before);
  if (scoped) {
    const parsed = rangeSuffix(scoped[2]!);
    return { prefix: scoped[1]!, category: "file", query: unquote(parsed.path), scoped: true, ...(parsed.range ? { range: parsed.range } : {}) };
  }
  const category = /(?:^|\s)(@(thread|skill|fetch):([^\n]*))$/.exec(before);
  if (category) {
    const kind = category[2] as "thread" | "skill" | "fetch";
    if (kind !== "thread" && /\s/.test(category[3]!)) return undefined;
    let query = category[3]!.trim();
    try { query = unquote(query); } catch { /* Partial quoted query: search its raw text. */ }
    return { prefix: category[1]!, category: kind, query };
  }
  const match = /(?:^|\s)(@"(?:[^"\\]|\\.)*(?:"(?::\d+(?:-\d*)?)?)?|@[^\s"]*)$/.exec(before);
  if (!match || match[1]!.startsWith("@[")) return undefined;
  const parsed = rangeSuffix(match[1]!.slice(1));
  return { prefix: match[1]!, category: "file", query: unquote(parsed.path), ...(parsed.range ? { range: parsed.range } : {}) };
}
/** Dialog options are matched by text, so make repeated labels distinct. */
function unique(labels: readonly string[]): string[] {
  const used = new Set<string>();
  return labels.map((label) => {
    let candidate = label;
    // Globally unique, including against generated suffixes (`foo`, `foo`, `foo (2)`).
    for (let count = 2; used.has(candidate); count++) candidate = `${label} (${count})`;
    used.add(candidate);
    return candidate;
  });
}
function rangeLabel(range: LineRange | undefined): string { return range ? `:${range.startLine}-${range.endLine ?? ""}` : ""; }
function basename(path: string): string { return path.replace(/\/$/, "").split("/").at(-1) || path; }
function parent(path: string): string { const index = path.replace(/\/$/, "").lastIndexOf("/"); return index > 0 ? path.slice(0, index + 1) : "./"; }
/** Terminal-safe single-line text for labels from titles/paths. */
export function displaySafe(text: string, max = 80): string {
  const clean = text.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** Published suggestion batches kept selectable (newest last). Bounded; only a publish evicts. */
const MAX_BATCHES = 4;

export function createAttachmentPicker(ports: PickerPorts) {
  /**
   * Candidate records per published list. A newer request starting or aborting never touches
   * these; only publishing a new list evicts the oldest batch beyond the bound, and a completed
   * selection clears all. Values are random UUIDs, so batches never collide.
   */
  const batches: Map<string, Candidate>[] = [];
  const candidates = {
    get(value: string): Candidate | undefined {
      for (let index = batches.length - 1; index >= 0; index--) { const found = batches[index]!.get(value); if (found) return found; }
      return undefined;
    },
    publish(batch: Map<string, Candidate>): void {
      batches.push(batch);
      if (batches.length > MAX_BATCHES) batches.splice(0, batches.length - MAX_BATCHES);
    },
    clear(): void { batches.length = 0; },
  };
  /** Session-local file activity, newest first. Paths only; rescoped at every display. */
  const recents: { path: string; rootId?: string }[] = [];
  let disposed = false;
  /** One follow-on dialog flow at a time (category rows and typed `@fetch:` share it). */
  let busy = false;
  const live = (): boolean => !disposed && (ports.live?.() ?? true);
  /**
   * Starts a follow-on flow after Pi has applied the completion (deferred one tick). Returns false,
   * leaving the trigger text in place, when another flow is still open.
   */
  function launch(flow: (fence: DraftFence) => Promise<void>, name: string): boolean {
    if (busy || !live()) return false;
    // Epoch captured now (before any send can happen); the draft right after the stock editor
    // applies this completion synchronously, i.e. in the next microtask.
    const fence = ports.draftFence?.();
    if (!fence) return false;
    queueMicrotask(() => fence.capture());
    busy = true;
    void (async () => {
      try {
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (live() && fence.valid()) await flow(fence);
      } catch (error) { if (live()) ports.report?.(error, name); }
      finally { busy = false; }
    })();
    return true;
  }
  function noteRecent(path: string, rootId?: string): void {
    if (disposed || !path || path.length > 4096 || path.endsWith("/")) return;
    const index = recents.findIndex((recent) => recent.path === path && recent.rootId === rootId);
    if (index >= 0) recents.splice(index, 1);
    recents.unshift({ path, ...(rootId ? { rootId } : {}) });
    recents.length = Math.min(recents.length, MAX_RECENTS);
  }
  /**
   * Bare-`@` preview: up to two readable files/folders of the Pi cwd root, via one bounded
   * metadata-only port call (editor hint / session activity first, other top-level entries, then
   * nested recents). No port means no preview rows; there is never a recursive search fallback.
   */
  async function previewItems(signal: AbortSignal): Promise<{ candidate: Candidate; item: Omit<Item, "value"> }[]> {
    if (!ports.previewFiles) return [];
    const hint = ports.editorHint?.();
    const preferred = [...(hint ? [{ path: hint }] : []), ...recents].slice(0, 8);
    const seen = new Set<string>();
    const picked = (await ports.previewFiles(preferred, PREVIEW_ROWS, signal)).filter((path) => {
      const key = fileKey(path.file);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, PREVIEW_ROWS);
    return picked.map((path) => ({ candidate: { kind: "file", path }, item: fileItem(path, picked) }));
  }
  /**
   * Binding-local identities of inline tokens confirmed from a scoped suggestion, keyed by the
   * readable path (`f:`/`d:` + path; ranges live in the token). The first confirmed identity
   * wins: a later pick of the same path from another root never retargets it (it falls back to
   * the selected-attachment list instead).
   */
  const inlineBindings = new Map<string, { file: FileIdentity; copyId: Promise<string> }>();
  const inlineKey = (path: string, directory: boolean): string => `${directory ? "d" : "f"}:${path}`;
  const sameFile = (a: FileIdentity, b: FileIdentity): boolean => fileKey(a) === fileKey(b);
  /** Readable token for a direct pick, or undefined when only the list can represent it exactly. */
  function inlineToken(path: PathCompletion, range?: LineRange): string | undefined {
    const file = { ...path.file, path: path.file.path.replace(/\/+$/, "") };
    const token = formatInlineReference(file.path, path.directory, path.directory ? undefined : range);
    if (!token) return undefined;
    const key = inlineKey(file.path, path.directory);
    const bound = inlineBindings.get(key);
    if (bound && !sameFile(bound.file, file)) return undefined;
    if (!bound) {
      // Bounded without eviction: evicting would let an old token silently re-resolve elsewhere.
      if (inlineBindings.size >= 1024) return undefined;
      // Copy captured at confirmation: a later copy switch makes it unavailable, never retargeted.
      const copyId = ports.currentCopyId();
      void copyId.catch(() => {});
      inlineBindings.set(key, { file, copyId });
    }
    if (!path.directory) noteRecent(file.path, file.rootId);
    return token;
  }
  /**
   * Resolves the explicit `@[...]` tokens currently in `text` (the only inline source of truth:
   * a deleted token attaches nothing). Confirmed picks use their bound identity; a deliberately
   * typed bracket token resolves only to exactly one scoped readable match, else stays prose.
   */
  function validInlinePath(path: string): boolean {
    if (path.startsWith("/") || path.includes("\\") || /[\u0000-\u001f\u007f-\u009f]/.test(path)) return false;
    return path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
  }
  /**
   * Session-local typed bindings: exact token text → reference (or pending capture). Never evicted
   * or retargeted; a new capture of the same source gets a distinct numbered label. A failed
   * capture is unbound, so its token reverts to prose.
   */
  const typedBindings = new Map<string, Promise<DraftReference>>();
  const MAX_TYPED = 1024;
  /**
   * Binds a fresh token. Token text is never reused: a failed reference stays as a rejected
   * tombstone (its token then reports unavailable and is sent as prose), never retargeted.
   */
  function bindTyped(namespace: TypedNamespace, label: string, reference: Promise<DraftReference>): string | undefined {
    void reference.catch(() => {});
    if (!live() || typedBindings.size >= MAX_TYPED) return undefined;
    for (let ordinal = 1; ordinal <= MAX_TYPED + 1; ordinal++) {
      const token = formatTypedReference(namespace, label, ordinal);
      if (typedBindings.has(token)) continue;
      typedBindings.set(token, reference);
      return token;
    }
    return undefined;
  }
  const threadLabel = (thread: VisibleThread & { readonly worktree?: string }): string => `${thread.title || "untitled"}${thread.worktree ? ` (${thread.worktree})` : ""}`;
  const spaced = (token: string, line: string, col: number): string => /^\s/.test(line.slice(col)) ? token : `${token} `;
  async function inlineSlots(text: string, signal?: AbortSignal): Promise<{ slots: InlineSlot[]; unresolved: string[] }> {
    const tokens = parseInlineReferences(text);
    if (tokens.length > 128) throw new Error("Too many inline attachment references");
    const slots: InlineSlot[] = [];
    const unresolved: string[] = [];
    // Exact lookups are deduplicated per send; the copy is captured before and re-checked after.
    const looked = new Map<string, FileIdentity | undefined>();
    let before: string | undefined;
    for (const token of tokens) {
      if (token.namespace) {
        // Typed tokens: only an exact bound token is a reference; unknown ones are prose (no lookup).
        const pending = typedBindings.get(token.token);
        if (!pending) continue;
        let reference: DraftReference;
        try { reference = await pending; } catch { if (!unresolved.includes(token.token)) unresolved.push(token.token); continue; }
        if (!live()) throw new Error("Attachment picker binding is stale");
        slots.push({ start: token.start, end: token.end, token: token.token, reference });
        continue;
      }
      const key = inlineKey(token.path, token.directory);
      let bound = inlineBindings.get(key);
      if (!bound) {
        // Invalid explicit paths stay prose and never reach the workspace.
        if (!validInlinePath(token.path)) continue;
        if (!looked.has(key)) {
          before ??= await ports.currentCopyId();
          let matches: readonly PathCompletion[] = [];
          try {
            matches = await ports.completePaths(token.path, 2, { match: "exact", kind: token.directory ? "directory" : "file", ...(signal ? { signal } : {}) });
          } catch (error) { if (signal?.aborted || !live()) throw error; }
          if (!live()) throw new Error("Attachment picker binding is stale");
          if ((await ports.currentCopyId()) !== before) throw new Error("Workspace copy changed while resolving attachment references");
          const exact = matches.filter((candidate) => candidate.directory === token.directory && candidate.file.path.replace(/\/+$/, "") === token.path);
          const distinct = [...new Map(exact.map((match) => [fileKey(match.file), match.file])).values()];
          // Ambiguous (several roots) or missing: stays prose, reported as unresolved; never a guess.
          looked.set(key, distinct.length === 1 ? distinct[0] : undefined);
        }
        const found = looked.get(key);
        if (!found) { if (!unresolved.includes(token.token)) unresolved.push(token.token); continue; }
        bound = { file: { ...found, path: token.path }, copyId: Promise.resolve(before!) };
        if (inlineBindings.size < 1024) inlineBindings.set(key, bound);
      }
      const id = await bound.copyId;
      const { file } = bound;
      const reference: DraftReference = token.directory ? { kind: "directory", file, copyId: id } : { kind: "file", file, copyId: id, ...(token.range ? { range: token.range } : {}) };
      slots.push({ start: token.start, end: token.end, token: token.token, reference });
    }
    return { slots, unresolved };
  }
  /** Threads/Skills chooser or the Fetch flow; runs inside `launch`. Nothing is read before a choice. */
  async function chooseCategory(category: Exclude<Category, "file">, fence: DraftFence): Promise<void> {
    if (category === "fetch") { await ports.openFetch(fence); return; }
    if (!ports.choose) return;
    if (category === "skill") {
      const names = ports.skills().slice(0, LIMIT);
      if (!names.length) { await ports.choose("Skills", ["(no skills available)"]); return; }
      const labels = unique(names.map((name) => displaySafe(name)));
      const picked = await ports.choose("Attach skill", labels);
      const name = picked === undefined ? undefined : names[labels.indexOf(picked)];
      if (name && live() && fence.valid()) insertFenced(fence, "skill", name, async () => ({ kind: "skill", name }));
      return;
    }
    const threads = await ports.findThreads("", LIMIT);
    const restriction = await ports.threadRestriction?.();
    if (!live()) return;
    if (!threads.length) {
      if (restriction) ports.report?.(new Error(restriction), "Threads");
      else await ports.choose("Threads", ["(no threads available)"]);
      return;
    }
    if (restriction) ports.report?.(new Error(restriction), "Threads");
    const labels = unique(threads.map((thread) => displaySafe([thread.title || "(untitled)", thread.status, thread.worktree ? `worktree ${thread.worktree}` : undefined].filter(Boolean).join(" · "))));
    const picked = await ports.choose("Attach thread", labels);
    const thread = picked === undefined ? undefined : threads[labels.indexOf(picked)];
    // Capture (snapshot) only after an explicit choice, and only if the draft is still insertable.
    // Only while the draft is still the one this flow was opened for (checked synchronously).
    if (thread && live() && fence.valid()) {
      insertFenced(fence, "thread", threadLabel(thread), () => {
        const reference = ports.captureThread(thread.agentId);
        reference.catch((error) => { if (live()) ports.report?.(error, "Thread snapshot"); });
        return reference;
      });
    }
  }
  /**
   * Binds a pending token, pastes it, and only after a successful paste starts `start()` (e.g. a
   * thread capture). A refused/failed paste tombstones the binding (rejected; never retargeted),
   * starts nothing and throws so the flow reports it.
   */
  function insertFenced(fence: DraftFence, namespace: TypedNamespace, label: string, start: () => Promise<DraftReference>): void {
    if (!tryInsertTyped(fence, namespace, label, start)) throw new Error("the draft changed or the editor did not accept the attachment token; nothing attached");
  }
  /**
   * Reserves a fresh token bound to a pending reference. `commit(start)` runs `start` (e.g. a
   * capture) only then; `revoke` tombstones it. Capacity exhaustion throws before anything starts.
   */
  function reserveTyped(namespace: TypedNamespace, label: string): { token: string; commit(start: () => Promise<DraftReference>): void; revoke(error: Error): void } {
    let resolve!: (reference: Promise<DraftReference>) => void, reject!: (error: Error) => void;
    const reference = new Promise<DraftReference>((ok, fail) => { resolve = ok; reject = fail; });
    const token = bindTyped(namespace, label, reference);
    if (!token) { reject(new Error("capacity")); throw new Error("Too many attachment references in this session"); }
    return {
      token,
      commit(start) { try { resolve(start()); } catch (error) { reject(error instanceof Error ? error : new Error(String(error))); throw error; } },
      revoke: (error) => reject(error),
    };
  }
  /** Fenced insert: commits (starting `start`) only after a successful paste, else tombstones. */
  function tryInsertTyped(fence: DraftFence, namespace: TypedNamespace, label: string, start: () => Promise<DraftReference>): boolean {
    if (!live() || !fence.valid()) return false;
    const reserved = reserveTyped(namespace, label);
    let inserted = false;
    try { inserted = fence.insert(reserved.token); }
    finally { if (!inserted) reserved.revoke(new Error("Attachment token was not inserted")); }
    if (inserted) reserved.commit(start);
    return inserted;
  }
  function fileItem(path: PathCompletion, all: readonly PathCompletion[], range?: LineRange): Omit<Item, "value"> {
    const name = path.directory ? `${basename(path.file.path)}/` : basename(path.file.path);
    const duplicate = all.filter((other) => basename(other.file.path) === basename(path.file.path)).length > 1;
    const roots = new Set(all.map((other) => other.file.rootId)).size > 1;
    const where = `${parent(path.file.path)}${roots || duplicate ? ` · ${path.file.rootId}` : ""}`;
    return { label: displaySafe(`${name}${path.directory ? "" : rangeLabel(range)}`), description: displaySafe(`${path.directory ? "folder · " : ""}${where}`) };
  }
  const provider: AttachmentAutocompleteProvider = {
    triggerCharacters: ["@"],
    shouldTriggerFileCompletion(lines, line, col) {
      try { return !disposed && Boolean(parseTrigger((lines[line] ?? "").slice(0, col))); } catch { return false; }
    },
    async getSuggestions(lines, line, col, request) {
      if (!live() || request.signal.aborted) return null;
      let parsed: Parsed | undefined;
      try { parsed = parseTrigger((lines[line] ?? "").slice(0, col)); } catch { return null; }
      if (!parsed) return null;

      const rows: { candidate: Candidate; item: Omit<Item, "value">; lead?: true }[] = [];
      if (parsed.category === "fetch") {
        rows.push({ candidate: { kind: "fetch" }, item: { label: "Fetch a web page…", description: "opens the Fetch URL field; nothing is requested until you submit it" } });
      } else if (parsed.category === "skill") {
        const query = parsed.query.toLowerCase();
        for (const name of ports.skills().filter((skill) => skill.toLowerCase().includes(query)).slice(0, LIMIT)) {
          rows.push({ candidate: { kind: "skill", name }, item: { label: displaySafe(name), description: "skill" } });
        }
      } else if (parsed.category === "thread") {
        const threads = await ports.findThreads(parsed.query, LIMIT, request.signal);
        const restriction = await ports.threadRestriction?.();
        if (request.signal.aborted) return null;
        const titles = new Map<string, number>();
        for (const thread of threads) titles.set(thread.title, (titles.get(thread.title) ?? 0) + 1);
        for (const thread of threads) {
          const repeated = (titles.get(thread.title) ?? 0) > 1;
          rows.push({ candidate: { kind: "thread", thread }, item: { label: displaySafe(thread.title || "(untitled)"),
            description: displaySafe([thread.status, thread.worktree ? `worktree ${thread.worktree}` : undefined, repeated ? thread.agentId.slice(0, 8) : undefined].filter(Boolean).join(" · ")) } });
        }
        if (restriction) rows.push({ candidate: { kind: "thread-restriction" }, item: { label: displaySafe(restriction), description: "unavailable" } });
      } else if (!parsed.query && !parsed.range && !parsed.scoped) {
        // Compact bare `@`: up to two files/folders, then the fixed category block. A denied or empty
        // workspace still shows every category; the preview never blocks them.
        try { rows.push(...await previewItems(request.signal)); } catch { /* preview is best-effort */ }
        if (request.signal.aborted) return null;
        for (const { category, label, description } of CATEGORIES) rows.push({ candidate: { kind: "category", category }, item: { label, description } });
      } else {
        // Typed category names (`@fet` → Fetch) lead ordinary path matches; `@file:` is files only.
        if (!parsed.scoped && !parsed.range && parsed.prefix === `@${parsed.query}`) {
          for (const { category, label, description } of matchingCategories(parsed.query)) rows.push({ candidate: { kind: "category", category }, item: { label, description }, lead: true });
        }
        let paths: readonly PathCompletion[];
        try {
          paths = await ports.completePaths(parsed.query, LIMIT, { ...(parsed.range ? { kind: "file" as const } : {}), signal: request.signal });
        } catch (error) {
          // Typed category rows don't depend on path search; keep them. Plain searches fail as before.
          if (!rows.length) throw error;
          if (request.signal.aborted || !live()) return null;
          paths = [];
        }
        for (const path of paths) {
          if (parsed.range && path.directory) continue;
          rows.push({ candidate: { kind: "file", path, ...(parsed.range ? { range: parsed.range } : {}) }, item: fileItem(path, paths, parsed.range) });
        }
      }
      if (!live() || request.signal.aborted) return null;
      const batch = new Map<string, Candidate>();
      const items = rows.map(({ candidate, item, lead }) => {
        const value = `pick-${randomUUID()}`;
        batch.set(value, candidate);
        const row = { value, ...item };
        return lead ? markLeadingRow(row) : row;
      });
      candidates.publish(batch);
      return { items, prefix: parsed.prefix };
    },
    applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
      const candidate = candidates.get(item.value);
      const line = lines[cursorLine] ?? "";
      // Only an exact live trigger is replaced. Anything else is left untouched.
      if (!live() || !candidate || candidate.kind === "thread-restriction" || !prefix.startsWith("@") || line.slice(cursorCol - prefix.length, cursorCol) !== prefix) return { lines, cursorLine, cursorCol };
      const replace = (text: string) => {
        const updated = [...lines];
        updated[cursorLine] = line.slice(0, cursorCol - prefix.length) + text + line.slice(cursorCol);
        return { lines: updated, cursorLine, cursorCol: cursorCol - prefix.length + text.length };
      };
      // Files & Directories: complete the scoped `@file:` search namespace (no dialog, no read).
      if (candidate.kind === "category" && candidate.category === "file") { candidates.clear(); return replace("@file:"); }
      if (candidate.kind === "file") {
        const token = inlineToken(candidate.path, candidate.range);
        if (token) {
          candidates.clear();
          return replace(spaced(token, line, cursorCol));
        }
        // No exact editable form (conflicting identity, control chars, capacity): fail visibly.
        ports.report?.(new Error("This path cannot be attached as an editable reference here"), "Attachment");
        return { lines, cursorLine, cursorCol };
      }
      if (candidate.kind === "category" || candidate.kind === "fetch") {
        const category = candidate.kind === "fetch" ? "fetch" : candidate.category as Exclude<Category, "file">;
        // Overlapping flow: leave the trigger in place so nothing is lost.
        if (!launch((fence) => chooseCategory(category, fence), category === "fetch" ? "Fetch" : category === "thread" ? "Thread" : "Skill")) return { lines, cursorLine, cursorCol };
      }
      if (candidate.kind === "skill" || candidate.kind === "thread") {
        // Synchronous exact token; the thread snapshot is captured now, at selection.
        // Reserve first: capacity failure starts no capture. The replacement is synchronous and
        // exact (trigger verified above), so the capture starts right after binding succeeds.
        let reserved: ReturnType<typeof reserveTyped>;
        try { reserved = reserveTyped(candidate.kind, candidate.kind === "skill" ? candidate.name : threadLabel(candidate.thread)); }
        catch (error) { ports.report?.(error, "Attachment"); return { lines, cursorLine, cursorCol }; }
        if (candidate.kind === "skill") reserved.commit(async () => ({ kind: "skill", name: candidate.name }));
        else {
          const thread = candidate.thread;
          reserved.commit(() => ports.captureThread(thread.agentId).catch((error: unknown) => { if (live()) ports.report?.(error, "Thread snapshot"); throw error; }));
        }
        candidates.clear();
        return replace(spaced(reserved.token, line, cursorCol));
      }
      candidates.clear();
      return replace("");
    },
  };
  return {
    provider,
    noteRecent,
    bindTyped,
    tryInsertTyped,
    inlineSlots,
    recentPaths(): readonly string[] { return recents.map((recent) => recent.path); },
    dispose(): void { disposed = true; candidates.clear(); recents.length = 0; inlineBindings.clear(); typedBindings.clear(); },
  };
}
export type AttachmentPicker = ReturnType<typeof createAttachmentPicker>;
