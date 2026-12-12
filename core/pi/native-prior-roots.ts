import { createHash } from "node:crypto";
import fs, { constants } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { CURRENT_SESSION_VERSION, SessionManager, type FileEntry } from "@earendil-works/pi-coding-agent";
import type { AgentRecord } from "../sessions/index.ts";
import { WorkspacePermissionError } from "../workspace/paths.ts";

/** Earlier native Pi roots of THIS canonical project (same private metadata store).
 * Other worktrees/clones have their own private stores and policy authority; this
 * module never opens them, so cross-worktree sources are intentionally unsupported.
 *
 * File mode decision: Pi 1.6.0 creates session files with the process umask
 * (0644 under the default 022, in a 0755 directory). Requiring 0o077 would make
 * every default session ineligible. Confidentiality toward other local users is
 * Pi's own storage choice and reading does not widen it; what matters here is
 * integrity, so we reject files or directories writable by group/other, files
 * not owned by this user, links, and non-canonical paths.
 */
export const PRIOR_ROOT_FILE_BUDGET = 32 * 1024 * 1024;
export const PRIOR_ROOT_LIST_LIMIT = 50;
export const NATIVE_ENTRY_LIMIT = 100000;
const HEADER_BUDGET = 64 * 1024;
const FOREIGN_WRITE = 0o022;

export interface PriorRootContext {
  readonly project: string;
  readonly currentRootId: string;
  /** Pi's current native session file; earlier roots must live beside it. */
  readonly currentSessionFile: string;
}

export function nativeRootIdFor(sessionId: string): string {
  return `native-${createHash("sha256").update(sessionId).digest("hex")}`;
}

/** Structural provenance only; callers must still verify the file and policy. */
export function isPriorNativeRoot(agent: AgentRecord, context: PriorRootContext, workspaceId: string): boolean {
  return agent.level === 1 && agent.parentId === undefined && agent.id !== context.currentRootId &&
    agent.workspaceId === workspaceId && agent.id === nativeRootIdFor(agent.session.id) &&
    agent.session.file !== undefined && isAbsolute(agent.session.file) && agent.session.file !== context.currentSessionFile &&
    dirname(agent.session.file) === dirname(context.currentSessionFile);
}

function unavailable(message: string): never { throw new WorkspacePermissionError(message); }
const owned = (uid: number) => !process.getuid || uid === process.getuid();

/** Bounded, no-follow read with file identity checks; header must bind session ID and project cwd. */
export async function readPriorRootFile(agent: AgentRecord, context: PriorRootContext, budget = PRIOR_ROOT_FILE_BUDGET): Promise<string> {
  const file = agent.session.file ?? unavailable("Earlier Pi session has no transcript.");
  const directory = await fs.promises.lstat(dirname(file)).catch(() => unavailable("Earlier Pi session directory is unavailable."));
  if (!directory.isDirectory() || (directory.mode & FOREIGN_WRITE) || !owned(directory.uid)) unavailable("Earlier Pi session directory is writable by other users.");
  const before = await fs.promises.lstat(file).catch(() => unavailable("Earlier Pi session file is unavailable."));
  if (!before.isFile() || before.nlink !== 1 || (before.mode & FOREIGN_WRITE) || !owned(before.uid)) unavailable("Earlier Pi session file is not an owner-controlled regular file.");
  if (await fs.promises.realpath(file).catch(() => undefined) !== file) unavailable("Earlier Pi session file path is not canonical.");
  if (before.size > budget) unavailable("Earlier Pi session exceeds its read budget.");
  const handle = await fs.promises.open(file, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => unavailable("Earlier Pi session file is unavailable."));
  try {
    const info = await handle.stat();
    if (info.dev !== before.dev || info.ino !== before.ino || !info.isFile() || info.size > budget || (info.mode & FOREIGN_WRITE)) unavailable("Earlier Pi session file changed identity.");
    const limit = info.size;
    const buffer = Buffer.alloc(limit);
    let offset = 0;
    while (offset < limit) {
      const { bytesRead } = await handle.read(buffer, offset, limit - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (offset !== limit || after.size !== info.size || after.mtimeMs !== info.mtimeMs) unavailable("Earlier Pi session file changed during capture.");
    let text: string;
    try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer); }
    catch { unavailable("Earlier Pi session file is not valid UTF-8."); }
    if (!text.endsWith("\n")) unavailable("Earlier Pi session file has an incomplete record.");
    const first = text.slice(0, text.indexOf("\n"));
    if (first.length > HEADER_BUDGET) unavailable("Earlier Pi session header exceeds its budget.");
    let header: unknown;
    try { header = JSON.parse(first); } catch { unavailable("Earlier Pi session header is invalid."); }
    const value = header as { type?: unknown; id?: unknown; cwd?: unknown };
    if (!value || value.type !== "session" || value.id !== agent.session.id || value.cwd !== context.project) unavailable("Earlier Pi session provenance does not match this workspace.");
    return text;
  } finally { await handle.close(); }
}

const entryTypes = new Set(["message", "thinking_level_change", "model_change", "usage", "compaction", "branch_summary", "custom", "custom_message", "context_edit", "label", "session_info"]);
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** Pi's recovery parser skips bad lines and its tree builder accepts orphaned entries. Neither is an authorization view. */
export function priorRootManager(text: string): SessionManager {
  if (!text.endsWith("\n")) unavailable("Earlier Pi session file has an incomplete record.");
  const entries: FileEntry[] = [];
  const ids = new Set<string>();
  let start = 0;
  while (start < text.length) {
    if (entries.length > NATIVE_ENTRY_LIMIT) unavailable("Earlier Pi session exceeds its entry budget.");
    const end = text.indexOf("\n", start);
    let value: Record<string, unknown>;
    try { value = JSON.parse(text.slice(start, end)); }
    catch { unavailable("Earlier Pi session has a corrupt record."); }
    start = end + 1;
    if (!object(value) || typeof value.type !== "string" ||
        typeof value.id !== "string" || !value.id || typeof value.timestamp !== "string" || !value.timestamp) unavailable("Earlier Pi session has an invalid record.");
    if (!entries.length) {
      if (value.type !== "session" || value.version !== CURRENT_SESSION_VERSION || typeof value.cwd !== "string") unavailable("Earlier Pi session header is unsupported.");
    } else {
      // Earlier parent IDs rule out missing links and cycles; Pi can branch from a null leaf.
      if (!entryTypes.has(value.type) || ids.has(value.id) ||
          (value.parentId !== null && (typeof value.parentId !== "string" || !ids.has(value.parentId)))) unavailable("Earlier Pi session has invalid entry linkage.");
      if (value.type === "message") {
        const { message } = value;
        if (!object(message) || typeof message.role !== "string" || !message.role ||
            (message.role === "assistant" && (typeof message.stopReason !== "string" || !Array.isArray(message.content) ||
              message.content.some(part => !object(part) || typeof part.type !== "string" || (part.type === "text" && typeof part.text !== "string"))))) {
          unavailable("Earlier Pi session has an invalid message payload.");
        }
      }
      if (value.type === "custom" && typeof value.customType !== "string") unavailable("Earlier Pi session has an invalid custom entry.");
      ids.add(value.id);
    }
    entries.push(value as unknown as FileEntry);
  }
  if (!entries.length) unavailable("Earlier Pi session has no header.");
  return SessionManager.inMemory(undefined, undefined, entries);
}
