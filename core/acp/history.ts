import { opendir } from "node:fs/promises";
import { join } from "node:path";
import { CURRENT_SESSION_VERSION, SessionManager } from "@earendil-works/pi-coding-agent";
import { acquireManagedOwnerLock } from "../pi/private.ts";
import { privateStoreDirectory } from "../runtime/scopes.ts";
import { ensurePrivateDirectory, readRegularFile } from "../store/files.ts";
import { object, RpcError } from "./rpc.ts";

const maxHistory = 8 * 1024 * 1024;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const notFound = () => new RpcError(-32602, "Unknown or invalid ACP session for this workspace");

/** No client-supplied pathname reaches the SDK. Only ACP creates roots in this directory. */
export async function openHistory(cwd: string, sessionId: unknown, load: boolean, signal: AbortSignal) {
  if (load && (typeof sessionId !== "string" || !uuid.test(sessionId))) throw notFound();
  const directory = await ensurePrivateDirectory(cwd, join(privateStoreDirectory(cwd), "acp-history"));
  const release = await acquireManagedOwnerLock(directory).catch(() => { throw new RpcError(-32000, "ACP workspace history is locked or unavailable"); });
  try {
    signal.throwIfAborted();
    if (!load) return { manager: SessionManager.create(cwd, directory), release };
    let file: string | undefined, scanned = 0;
    for await (const entry of await opendir(directory)) {
      signal.throwIfAborted();
      if (++scanned > 10_000) throw new RpcError(-32000, "ACP history directory exceeds the discovery limit");
      if (!entry.name.endsWith(`_${sessionId}.jsonl`)) continue;
      if (file || !entry.isFile() || !/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z_/.test(entry.name)) throw notFound();
      file = join(directory, entry.name);
    }
    if (!file) throw notFound();
    const bytes = await readRegularFile(file, maxHistory, { privateMode: true });
    const end = bytes.indexOf(10);
    if (end < 1 || end > 4096 || bytes.at(-1) !== 10) throw notFound();
    let header;
    try {
      const lines = new TextDecoder("utf-8", { fatal: true }).decode(bytes).slice(0, -1).split("\n");
      if (lines.length > 100_000) throw notFound();
      header = object(JSON.parse(lines[0]!));
      for (const line of lines.slice(1)) {
        const entry = object(JSON.parse(line));
        if (!entry || typeof entry.type !== "string" || entry.type === "session") throw notFound();
      }
    } catch { throw notFound(); }
    if (header?.type !== "session" || header.version !== CURRENT_SESSION_VERSION || header.id !== sessionId || header.cwd !== cwd || header.parentSession !== undefined) throw notFound();
    const manager = SessionManager.open(file, directory);
    if (manager.getSessionId() !== sessionId || manager.getCwd() !== cwd || manager.getSessionFile() !== file) throw notFound();
    return { manager, release };
  } catch (error) { await release(); throw error; }
}
