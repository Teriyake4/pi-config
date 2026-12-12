import { realpathSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, getAgentDir } from "@earendil-works/pi-coding-agent";
import { nativeSafety } from "../../native/index.ts";
import { assertSandboxSettingsValid, loadSandboxSettings } from "../policy/deny-list.ts";
import { isProtectedPath } from "../policy/protected.ts";
import { pinDirectory, type DirectoryIdentity } from "../store/files.ts";
import { readSource, safeRelative } from "../workspace/paths.ts";

export interface MemoryReadAccess {
  readonly rootIdentity: DirectoryIdentity;
  readonly signal: AbortSignal;
}

export function pinMemoryReadRoot(cwd: string): DirectoryIdentity {
  if (realpathSync(cwd) !== cwd) throw new Error("Memory-only read requires a canonical project cwd.");
  const { dev, ino, fd } = pinDirectory(cwd);
  nativeSafety().close(fd);
  return { dev, ino };
}

/** No stock tool, workspace creation, or host absolute-path fallback. */
export async function readMemoryProject(cwd: string, projectTrusted: boolean, rootIdentity: DirectoryIdentity, input: unknown): Promise<string> {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => !["path", "offset", "limit"].includes(key))) {
    throw new Error("Invalid memory-only read arguments.");
  }
  const { path, offset = 1, limit = DEFAULT_MAX_LINES } = input as Record<string, unknown>;
  if (typeof path !== "string" || path.startsWith("~") || /^[a-z]:/iu.test(path) ||
      Buffer.byteLength(path) > 4096 || path.split("/", 65).length > 64) {
    throw new Error("Use a normalized project-relative path.");
  }
  safeRelative(path);
  // A file bounded by DEFAULT_MAX_BYTES cannot contain more than this many lines.
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 1 || offset > DEFAULT_MAX_BYTES + 1 ||
      typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > DEFAULT_MAX_LINES) {
    throw new Error(`Invalid memory-only read range (limit: 1–${DEFAULT_MAX_LINES} lines).`);
  }
  const settings = loadSandboxSettings({ agentDir: getAgentDir(), projectDirectory: cwd, projectTrusted });
  assertSandboxSettingsValid(settings);
  if (isProtectedPath(path, settings) || isProtectedPath(join(cwd, path), settings)) throw new Error("Read denied by protected-path policy.");
  const { bytes } = await readSource(cwd, path, DEFAULT_MAX_BYTES, { rootIdentity });
  if (bytes.includes(0)) throw new Error("Memory-only read supports UTF-8 text files only.");
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new Error("Memory-only read supports UTF-8 text files only."); }
  return text.split(/\r?\n/u).slice(offset - 1, offset - 1 + limit).join("\n");
}
