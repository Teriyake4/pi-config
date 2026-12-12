import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { isIP } from "node:net";
import { ContractError } from "../errors.ts";
import { isProtectedPath } from "../policy/protected.ts";
import { fingerprintJson } from "../policy/bindings.ts";
import type { NativeRestrictionRetry } from "../runtime/native-services.ts";
import { frozenJson } from "./registry.ts";

export type RetryScope = NativeRestrictionRetry["requested"];
export interface RetryProposal {
  readonly paths?: RetryScope["paths"];
  readonly hosts?: readonly string[];
}
function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
/** No path/host normalization: the user confirms exactly what the model proposed. */
export function normalizeRetryProposal(value: unknown): RetryScope {
  if (!record(value) || Object.keys(value).some(key => key !== "paths" && key !== "hosts")) throw new ContractError("Invalid proposed retry scope.");
  const paths = value.paths === undefined ? [] : value.paths, hosts = value.hosts === undefined ? [] : value.hosts;
  if (!Array.isArray(paths) || !Array.isArray(hosts) || paths.length > 32 || hosts.length > 32) throw new ContractError("Retry proposal permits at most 32 exact paths and 32 exact hosts.");
  const selected: { path: string; access: "read" | "write" }[] = [];
  for (const entry of paths) {
    if (!record(entry) || Object.keys(entry).some(key => key !== "path" && key !== "access") || typeof entry.path !== "string" || (entry.access !== "read" && entry.access !== "write")) throw new ContractError("Each proposed path requires exact path and read/write access.");
    const p = entry.path;
    if (p.length > 4096 || !path.posix.isAbsolute(p) || path.posix.normalize(p) !== p || p.endsWith("/") || p === "/" || /[\p{Cc}\p{Cf}*?\[\]{}\\]/u.test(p) || isProtectedPath(p) || /(?:^|\/)[^/]*\.sock(?:\/|$)/i.test(p)) throw new ContractError("Proposed paths must be exact canonical absolute non-protected paths, without sockets, controls or patterns.");
    if (selected.some(prior => prior.path === p || prior.path.startsWith(p + "/") || p.startsWith(prior.path + "/"))) throw new ContractError("Duplicate or overlapping proposed paths require an explicit, non-overlapping scope; access is never implicitly upgraded.");
    selected.push({ path: p, access: entry.access });
  }
  const domains: string[] = [];
  for (const host of hosts) {
    if (typeof host !== "string" || host.length > 253 || isIP(host) || host.split(".").length < 2 || host.endsWith(".localhost") || !host.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) || !/[a-z]/.test(host.split(".").at(-1)!) || domains.includes(host)) throw new ContractError("Proposed hosts must be unique exact lowercase DNS names, not IPs, URLs, ports, sockets or wildcards.");
    domains.push(host);
  }
  return frozenJson({ paths: selected, hosts: domains });
}
export interface RetryScopeSnapshot {
  readonly scope: RetryScope;
  readonly fingerprint: string;
}
/** Snapshot canonical path identities without reading file contents or opening a socket.
 * The OS backend must retain its own protected-path and launch-time scope checks. */
export async function snapshotRetryScope(scope: RetryScope, signal: AbortSignal): Promise<RetryScopeSnapshot> {
  const identities = [];
  for (const entry of scope.paths) {
    signal.throwIfAborted();
    if (await realpath(entry.path) !== entry.path) throw new ContractError("Proposed path is not canonical; aliases and symlinks are not accepted.");
    const stat = await lstat(entry.path);
    if ((!stat.isFile() && !stat.isDirectory()) || stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1)) throw new ContractError("Proposed paths must be existing ordinary files or directories, never sockets, devices, symlinks or hard links.");
    identities.push({ path: entry.path, dev: stat.dev, ino: stat.ino, mode: stat.mode, nlink: stat.nlink });
  }
  signal.throwIfAborted();
  return frozenJson({ scope, fingerprint: fingerprintJson({ scope, identities }) });
}
export async function revalidateRetryScope(snapshot: RetryScopeSnapshot, signal: AbortSignal): Promise<void> {
  if ((await snapshotRetryScope(snapshot.scope, signal)).fingerprint !== snapshot.fingerprint) throw new ContractError("Proposed path identity or retry scope changed after confirmation.");
}
