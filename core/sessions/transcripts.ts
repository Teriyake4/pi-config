import type { AttachmentSkipReason, ThreadSnapshot, ThreadSnapshotAuthority } from "../attachments/index.ts";
import { ContractError } from "../errors.ts";
import type { AgentId, EntryId } from "../types.ts";
import type { TranscriptIndex, VisibleMessage, VisibleThread } from "./index.ts";
import { nonempty } from "./metadata.ts";

// Pi can load the broker and an extension in independent Jiti module graphs.
const noVisibleMessages = Symbol.for("pi-harness.transcript.no-visible-messages.v1");

export class NoVisibleMessagesError extends ContractError {
  constructor() {
    super("Thread has no completed visible user/assistant text.");
    this.name = "NoVisibleMessagesError";
    Object.defineProperty(this, noVisibleMessages, { value: true });
  }
}

export function isNoVisibleMessagesError(error: unknown): boolean {
  return error instanceof Error && Object.getOwnPropertyDescriptor(error, noVisibleMessages)?.value === true;
}

const unreadableThread = Symbol.for("pi-harness.transcript.unreadable-thread.v1");
export class UnreadableThreadError extends ContractError {
  readonly skipReason: AttachmentSkipReason | undefined;
  constructor(message = "Thread is not readable by the receiving agent.", skipReason?: AttachmentSkipReason) {
    super(message);
    this.skipReason = skipReason;
    this.name = "UnreadableThreadError";
    Object.defineProperty(this, unreadableThread, { value: true });
  }
}

export function isUnreadableThreadError(error: unknown): error is UnreadableThreadError {
  return error instanceof Error && Object.getOwnPropertyDescriptor(error, unreadableThread)?.value === true;
}

export type TranscriptBlock =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "tool-call" | "tool-result" | "attachment" | "hidden" };

/** Trusted host projection of Pi entries, not a second harness-owned transcript. */
export interface TranscriptEntry {
  readonly entryId: EntryId;
  readonly role: "user" | "assistant" | "tool" | "system";
  readonly completed: boolean;
  readonly visible: boolean;
  readonly blocks: readonly TranscriptBlock[];
}
export interface TranscriptSource {
  listThreads(receivingId: AgentId, canRead?: (receivingId: AgentId, sourceId: AgentId) => Promise<boolean>): Promise<readonly VisibleThread[]>;
  readEntries(sourceId: AgentId): Promise<readonly TranscriptEntry[]>;
  /** Metadata-only gate before policy authorization; must not open transcript files. */
  preflightRead?(receivingId: AgentId, sourceId: AgentId): Promise<void>;
  /** Optional short picker notice, exposed only by a source that can verify its receiver binding. */
  threadRestriction?(receivingId: AgentId): Promise<string | undefined>;
  /** Optional source-specific authorization gate for ordinary reads. */
  authorizeRead?(receivingId: AgentId, sourceId: AgentId): Promise<void>;
  /** Opt-in projection for sources that require a durable snapshot binding; undefined means ordinary history. */
  readSnapshotEntries?(receivingId: AgentId, sourceId: AgentId, through: EntryId | undefined): Promise<{
    entries: readonly TranscriptEntry[]; bindAuthority: BindSnapshotAuthority;
  } | undefined>;
  /** Check a saved binding without projecting transcript text. False means ordinary history. */
  authorizeSnapshot?(receivingId: AgentId, snapshot: SnapshotScope): Promise<boolean>;
}

type SnapshotScope = Pick<ThreadSnapshot, "sourceId" | "through" | "authority" | "content">;
type BindSnapshotAuthority = (through: EntryId, contributors: readonly EntryId[], contentSha256: string) => ThreadSnapshotAuthority;
export interface SnapshotTranscriptIndex extends TranscriptIndex {
  captureSnapshot?(receivingId: AgentId, sourceId: AgentId, through: EntryId | undefined, maxBytes: number): Promise<{
    through: EntryId; messages: readonly VisibleMessage[]; truncated: boolean; bindAuthority?: BindSnapshotAuthority;
  }>;
  requireSnapshotReadable?(receivingId: AgentId, snapshot: SnapshotScope): Promise<void>;
}
export interface TranscriptOptions {
  readonly source: TranscriptSource;
  /** Check BOTH receiving and source agent access; return false for any inaccessible source. */
  readonly canRead: (receivingId: AgentId, sourceId: AgentId) => Promise<boolean>;
}

function visible(entries: readonly TranscriptEntry[]): VisibleMessage[] {
  const seen = new Set<string>();
  const messages: VisibleMessage[] = [];
  for (const entry of entries) {
    if (!nonempty(entry.entryId) || seen.has(entry.entryId)) throw new ContractError("Invalid or duplicate Pi transcript entry ID.");
    seen.add(entry.entryId);
    if (!entry.completed || !entry.visible || (entry.role !== "user" && entry.role !== "assistant")) continue;
    const text = entry.blocks.filter((block): block is Extract<TranscriptBlock, { kind: "text" }> => block.kind === "text").map((block) => block.text).join("");
    if (text) messages.push({ entryId: entry.entryId, role: entry.role, text });
  }
  return messages;
}

function prefixThrough(source: readonly VisibleMessage[], through: EntryId, maxBytes: number) {
  const endpoint = source.findIndex((message) => message.entryId === through);
  if (endpoint < 0) throw new ContractError("Endpoint is not a completed visible text entry in this thread.");
  const messages: VisibleMessage[] = [];
  let remaining = maxBytes;
  let truncated = false;
  for (const message of source.slice(0, endpoint + 1)) {
    const size = Buffer.byteLength(message.text, "utf8");
    if (size <= remaining) { messages.push(message); remaining -= size; continue; }
    let text = "";
    for (const character of message.text) {
      const bytes = Buffer.byteLength(character, "utf8");
      if (bytes > remaining) break;
      text += character;
      remaining -= bytes;
    }
    if (text) messages.push({ ...message, text });
    truncated = true;
    break;
  }
  return { messages, truncated };
}

export function createTranscriptIndex(options: TranscriptOptions): SnapshotTranscriptIndex {
  const requireAuthorized = async (receivingId: AgentId, sourceId: AgentId): Promise<void> => {
    if (!nonempty(receivingId) || !nonempty(sourceId)) throw new ContractError("Invalid transcript access scope.");
    await options.source.preflightRead?.(receivingId, sourceId);
    if (!await options.canRead(receivingId, sourceId)) throw new UnreadableThreadError();
  };
  const requireReadable = async (receivingId: AgentId, sourceId: AgentId): Promise<void> => {
    await requireAuthorized(receivingId, sourceId);
    await options.source.authorizeRead?.(receivingId, sourceId);
  };
  const messagesFor = async (receivingId: AgentId, sourceId: AgentId): Promise<VisibleMessage[]> => {
    await requireReadable(receivingId, sourceId);
    const entries = structuredClone(await options.source.readEntries(sourceId));
    await requireReadable(receivingId, sourceId);
    return visible(entries);
  };

  return {
    requireReadable,
    async captureSnapshot(receivingId, sourceId, through, maxBytes) {
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new ContractError("Transcript byte budget must be a nonnegative integer.");
      let projection;
      if (options.source.readSnapshotEntries) {
        await requireAuthorized(receivingId, sourceId);
        projection = await options.source.readSnapshotEntries(receivingId, sourceId, through);
      }
      const source = projection ? visible(projection.entries) : await messagesFor(receivingId, sourceId);
      const endpoint = through ?? source.at(-1)?.entryId;
      if (endpoint === undefined) throw new NoVisibleMessagesError();
      return { through: endpoint, ...prefixThrough(source, endpoint, maxBytes), ...(projection ? { bindAuthority: projection.bindAuthority } : {}) };
    },
    async requireSnapshotReadable(receivingId, snapshot) {
      await requireAuthorized(receivingId, snapshot.sourceId);
      if (await options.source.authorizeSnapshot?.(receivingId, snapshot)) return;
      if (snapshot.authority !== undefined) throw new UnreadableThreadError();
      await options.source.authorizeRead?.(receivingId, snapshot.sourceId);
    },
    async threadRestriction(receivingId) { return options.source.threadRestriction?.(receivingId); },
    async findVisibleThreads(receivingId, query, limit) {
      if (!Number.isSafeInteger(limit) || limit < 0 || limit > 1000) throw new ContractError("Thread limit must be an integer between zero and 1000.");
      if (!limit) return [];
      const threads = structuredClone(await options.source.listThreads(receivingId, options.canRead));
      const result: VisibleThread[] = [];
      for (const thread of threads) {
        if (!await options.canRead(receivingId, thread.agentId)) continue;
        if (!`${thread.title}\n${thread.agentId}`.toLowerCase().includes(query.toLowerCase())) continue;
        result.push(thread);
        if (result.length === limit) break;
      }
      // Recheck all selected sources after asynchronous enumeration, including receiver revocation.
      for (const thread of result) await requireReadable(receivingId, thread.agentId);
      return result;
    },
    async lastCompletedEntry(receivingId, sourceId) {
      const messages = await messagesFor(receivingId, sourceId);
      const last = messages.at(-1);
      if (!last) throw new NoVisibleMessagesError();
      return last.entryId;
    },
    async readVisibleMessagesThrough(receivingId, sourceId, through, maxBytes) {
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new ContractError("Transcript byte budget must be a nonnegative integer.");
      return prefixThrough(await messagesFor(receivingId, sourceId), through, maxBytes);
    },
    async readVisibleMessagesTailThrough(receivingId, sourceId, through, maxBytes) {
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new ContractError("Transcript byte budget must be a nonnegative integer.");
      const source = await messagesFor(receivingId, sourceId);
      const endpoint = source.findIndex((message) => message.entryId === through);
      if (endpoint < 0) throw new ContractError("Endpoint is not a completed visible text entry in this thread.");
      const messages: VisibleMessage[] = [];
      let remaining = maxBytes;
      let truncated = false;
      for (let index = endpoint; index >= 0; index--) {
        const message = source[index]!;
        const size = Buffer.byteLength(message.text, "utf8");
        if (size <= remaining) { messages.unshift(message); remaining -= size; continue; }
        // Keep the newest suffix of the oldest retained message.
        const characters = [...message.text];
        let text = "";
        for (let at = characters.length - 1; at >= 0; at--) {
          const bytes = Buffer.byteLength(characters[at]!, "utf8");
          if (bytes > remaining) break;
          text = characters[at]! + text;
          remaining -= bytes;
        }
        if (text) messages.unshift({ ...message, text });
        truncated = true;
        break;
      }
      return { messages, truncated };
    },
  };
}
