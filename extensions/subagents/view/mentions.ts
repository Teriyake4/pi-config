import { randomUUID } from "node:crypto";
import type { ExtensionContext, InputEvent, InputEventResult } from "../../../core/pi/index.ts";
import { mergeWithLeadingRows, prefersBareAtFirst, withScopedAutocomplete } from "../../../core/pi/scoped-autocomplete.ts";
import type { HarnessRuntime } from "../../../core/runtime/index.ts";
import type { AgentRecord } from "../../../core/sessions/index.ts";
import { requireOwnedChild } from "./chat.ts";
import { oneLine } from "./chat-native.ts";

/** Reserved handle that explicitly sends the rest of the line to the root agent. */
export const MAIN_HANDLE = "main";
const NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
// Exact IDs may contain more characters, but never path separators, so `@src/file.ts` stays a file mention.
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const LEADING = /^@([^\s@]+)(?:[ \t]+([\s\S]*))?$/;

/** A persisted friendly name, when the core record provides a valid plain slug. */
export function agentName(agent: AgentRecord): string | undefined {
  const { name } = agent;
  return name !== undefined && NAME.test(name) && name !== MAIN_HANDLE ? name : undefined;
}

export interface Handles { byHandle: ReadonlyMap<string, string>; labels: ReadonlyMap<string, string> }

/**
 * Only unique names resolve; internal IDs are never public handles. Unnamed agents have no
 * handle and are reachable through /agents.
 */
export function buildHandles(rootId: string, agents: readonly AgentRecord[]): Handles {
  const owned = ownedAgents(rootId, agents);
  const byHandle = new Map<string, string>(), labels = new Map<string, string>();
  const counts = new Map<string, number>();
  for (const agent of owned) {
    const name = agentName(agent);
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  for (const agent of owned) {
    // Only names are public handles; internal IDs never resolve or appear in suggestions.
    const name = agentName(agent);
    if (name && name !== MAIN_HANDLE && counts.get(name) === 1) { byHandle.set(name, agent.id); labels.set(agent.id, name); }
  }
  return { byHandle, labels };
}

function ownedAgents(rootId: string, agents: readonly AgentRecord[]): AgentRecord[] {
  const byId = new Map(agents.map(agent => [agent.id, agent]));
  return agents.filter(agent => {
    if (agent.id === rootId) return false;
    const seen = new Set<string>();
    let cursor: AgentRecord | undefined = agent;
    while (cursor && !seen.has(cursor.id)) {
      if (cursor.parentId === rootId) return true;
      seen.add(cursor.id);
      cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
    }
    return false;
  });
}

export type Mention = { kind: "main"; text: string } | { kind: "child"; handle: string; text: string };

/** Only a leading handle followed by a message is a mention; bare handles and other text pass through. */
export function parseMention(text: string): Mention | undefined {
  const match = LEADING.exec(text);
  if (!match) return undefined;
  const handle = match[1]!, message = (match[2] ?? "").trim();
  if (!message || !TOKEN.test(handle)) return undefined;
  return handle === MAIN_HANDLE ? { kind: "main", text: message } : { kind: "child", handle, text: message };
}

export interface MentionBinding {
  runtime: HarnessRuntime;
  context: ExtensionContext;
  signal: AbortSignal;
}

/** Live handle index for one root lifecycle; refreshes from the canonical session store. */
export class MentionIndex {
  #handles: Handles = { byHandle: new Map(), labels: new Map() };
  #generation = 0;
  #closed = false;
  readonly #off: () => void;
  readonly binding: MentionBinding;
  constructor(binding: MentionBinding) {
    this.binding = binding;
    this.#off = binding.runtime.events.subscribe("agent.changed", () => { void this.refresh(); });
    binding.signal.addEventListener("abort", () => this.close(), { once: true });
    void this.refresh();
  }
  get closed(): boolean { return this.#closed || this.binding.signal.aborted; }
  get handles(): Handles { return this.#handles; }
  async refresh(): Promise<Handles> {
    const generation = ++this.#generation;
    const { runtime } = this.binding;
    try {
      const agents = await runtime.sessions.listAgents(runtime.scope.rootAgentId);
      if (!this.closed && generation === this.#generation) this.#handles = buildHandles(runtime.scope.rootAgentId, agents);
    } catch { /* Keep the previous index; routing re-verifies ownership before sending. */ }
    return this.#handles;
  }
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#off();
    this.#handles = { byHandle: new Map(), labels: new Map() };
  }
}

/** Sends through the supervised child input path with the same run/idle fence as the child chat. */
export async function sendMention(runtime: HarnessRuntime, childId: string, text: string): Promise<string> {
  const send = runtime.native?.sendChildInput;
  if (!send) throw new Error("Child input is unavailable on this host.");
  const agent = await requireOwnedChild(runtime, childId);
  if (agent.status === "starting" || agent.status === "stopping") throw new Error(`Input unavailable while ${agent.status}.`);
  const active = agent.activeRunId;
  const input = { id: randomUUID(), text, intent: active ? "steer" as const : "followUp" as const };
  const receipt = active
    ? await send(childId, input, active)
    : await send(childId, input, { idleAfterRunId: agent.lastRunId ?? null });
  return receipt.disposition;
}

/**
 * Root TUI input hook. Unknown handles, file paths, bare handles and non-interactive sources pass
 * through. Recognized child mentions are always handled so the text never reaches the root agent.
 */
export async function routeMention(event: InputEvent, index: MentionIndex | undefined, ctx: ExtensionContext): Promise<InputEventResult> {
  if (!index || index.closed || event.source !== "interactive" || ctx.mode !== "tui" || !ctx.hasUI) return { action: "continue" };
  if (event.images?.length) return { action: "continue" };
  const mention = parseMention(event.text);
  if (!mention) return { action: "continue" };
  if (mention.kind === "main") return { action: "transform", text: mention.text };
  let childId = index.handles.byHandle.get(mention.handle);
  if (!childId) childId = (await index.refresh()).byHandle.get(mention.handle);
  if (!childId) return { action: "continue" };
  const label = oneLine(index.handles.labels.get(childId) ?? mention.handle);
  try {
    if (index.closed) throw new Error("Session changed.");
    const disposition = await sendMention(index.binding.runtime, childId, mention.text);
    if (!index.closed) ctx.ui.notify(`Sent to @${label} (${disposition}).`, "info");
  } catch (error) {
    if (!index.closed) {
      const reason = oneLine(error instanceof Error ? error.message : String(error));
      ctx.ui.notify(`Not sent to @${label}: ${reason} Draft retained.`, "warning");
      try { if (!ctx.ui.getEditorText().trim()) ctx.ui.setEditorText(event.text); } catch { /* Editor unavailable. */ }
    }
  }
  return { action: "handled" };
}

type Provider = Parameters<Parameters<ExtensionContext["ui"]["addAutocompleteProvider"]>[0]>[0];
type Item = { value: string; label: string; description?: string };
type Suggestions = { prefix: string; items: Item[] };
const ITEM_TAG = "\u0000subagent:";

/** Local-only handle suggestions for a leading `@token` on line 0; never consults any provider. */
export function mentionSuggestions(index: MentionIndex | undefined, lines: string[], line: number, col: number): Suggestions | null {
  if (!index || index.closed || line !== 0) return null;
  const token = /^@([^\s@]*)$/.exec((lines[0] ?? "").slice(0, col));
  if (!token) return null;
  const query = token[1]!.toLowerCase();
  const ours: Item[] = [];
  for (const [handle] of index.handles.byHandle) {
    if (!handle.toLowerCase().startsWith(query)) continue;
    ours.push({ value: `${ITEM_TAG}${handle}`, label: `@${oneLine(handle)}`, description: "subagent" });
  }
  if (MAIN_HANDLE.startsWith(query)) ours.push({ value: `${ITEM_TAG}${MAIN_HANDLE}`, label: `@${MAIN_HANDLE}`, description: "send to main agent" });
  return ours.length ? { prefix: `@${token[1]}`, items: ours } : null;
}

/** Applies only a handle item (inserts `@handle `); anything else returns undefined. Never sends. */
export function applyMention(lines: string[], line: number, col: number, item: { value: string }, prefix: string) {
  if (!item.value.startsWith(ITEM_TAG) || !prefix.startsWith("@")) return undefined;
  const text = lines[line] ?? "";
  const start = col - prefix.length;
  if (start < 0 || text.slice(start, col) !== prefix) return undefined;
  const insert = `@${item.value.slice(ITEM_TAG.length)} `;
  const next = [...lines];
  next[line] = text.slice(0, start) + insert + text.slice(col);
  return { lines: next, cursorLine: line, cursorCol: start + insert.length };
}

/**
 * Wraps the active provider; file suggestions are preserved and the wrapper is inert once unbound.
 * It also advertises a local-only `SCOPED_AUTOCOMPLETE` port (handles only, never the base) for
 * wrappers that refuse to fall through to native completion.
 */
export function mentionAutocomplete(current: () => MentionIndex | undefined): (base: Provider) => Provider {
  return (base) => withScopedAutocomplete<Provider>({
    // Pi's provider may be class-based, so delegate explicitly instead of spreading own properties.
    ...(base.triggerCharacters !== undefined ? { triggerCharacters: base.triggerCharacters } : {}),
    ...(base.shouldTriggerFileCompletion ? { shouldTriggerFileCompletion: (lines: string[], line: number, col: number) => base.shouldTriggerFileCompletion!(lines, line, col) } : {}),
    async getSuggestions(lines, line, col, options) {
      const inner = await base.getSuggestions(lines, line, col, options);
      const ours = mentionSuggestions(current(), lines, line, col);
      if (!ours) return inner;
      const theirs = inner?.prefix === ours.prefix ? inner.items : [];
      // Handles lead, except on bare `@` over a base that opted in (attachment files/categories).
      // Marked typed-category rows (`@fet` → Fetch) lead regardless; nothing else is reordered.
      return { prefix: ours.prefix, items: ours.prefix === "@" && prefersBareAtFirst(base) ? [...theirs, ...ours.items] : mergeWithLeadingRows(ours.items, theirs) };
    },
    applyCompletion(lines, line, col, item, prefix) {
      return applyMention(lines, line, col, item, prefix) ?? base.applyCompletion(lines, line, col, item, prefix);
    },
  }, {
    async getSuggestions(lines, line, col) { return mentionSuggestions(current(), lines, line, col); },
    applyCompletion(lines, line, col, item, prefix) {
      // Unbound: stale handle items are inert.
      const index = current();
      return (index && !index.closed ? applyMention(lines, line, col, item, prefix) : undefined) ?? { lines, cursorLine: line, cursorCol: col };
    },
  });
}
