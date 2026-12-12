import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const OS_RUNTIME_VERSION = "0.0.81";
export interface NativeScope {
  command: string;
  cwd: string;
  env: Record<string, string>;
  /** Broker-owned isolated scratch supplied to sandbox-runtime before wrapper generation. */
  runtimeTempDir?: string;
  read: string[];
  write: string[];
  deny: string[];
  denyWrite?: string[];
  /** Hard deny-list globs (absolute). Linux: enforced for reads of existing files only (see README). */
  denyGlobs?: string[];
  /** Exact canonical unix sockets (opt-in SSH agent). Never allowAllUnixSockets. */
  unixSockets?: string[];
  hosts: string[];
  /** Hard-denied domain patterns (sandbox.json network.deniedDomains); checked first by the proxy. */
  deniedHosts?: string[];
  /** Unmatched hosts are asked of the trusted parent over the private IPC channel (else denied). */
  askNetwork?: boolean;
  /** Global-only opt-in (sandbox.json network.allowPrivateNetworks): skip PRIVATE_RESOLVED_ADDRESSES. */
  allowPrivateNetworks?: boolean;
}
/**
 * Resolved-address denials added to sandbox-runtime's built-in set (which already covers loopback,
 * unspecified, link-local incl. 169.254.169.254, multicast, broadcast, cloud metadata and this host's
 * own addresses). An allowed HOSTNAME that resolves into these ranges is refused (DNS rebinding).
 */
export const PRIVATE_RESOLVED_ADDRESSES: readonly string[] = Object.freeze([
  "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "198.18.0.0/15", "192.0.0.0/24",
  "127.0.0.0/8", "169.254.0.0/16", "224.0.0.0/4", "240.0.0.0/4",
  "fc00::/7", "fe80::/10", "fec0::/10", "ff00::/8", "::1/128", "64:ff9b::/96", "64:ff9b:1::/48",
]);
export type NetworkAsk = (params: { host: string; port: number | undefined }) => Promise<boolean>;
export interface SandboxRuntime {
  checkDependencies(): { errors: string[]; warnings: string[] };
  initialize(config: unknown, ask: NetworkAsk): Promise<void>;
  wrapWithSandbox(command: string): Promise<string>;
  cleanupAfterCommand(): void | Promise<void>;
  reset(): Promise<void>;
}
/** Only trusted composition may supply this module URL; never accept it from tool arguments. */
export async function loadRuntime(moduleUrl?: string): Promise<SandboxRuntime> {
  let url = moduleUrl;
  if (!url) {
    const require = createRequire(import.meta.url);
    let entry: string;
    try { entry = require.resolve("@anthropic-ai/sandbox-runtime"); }
    catch (error) {
      throw new Error(`Native sandbox requires @anthropic-ai/sandbox-runtime@${OS_RUNTIME_VERSION}; install the pinned dependency before running commands`, { cause: error });
    }
    let directory = path.dirname(entry);
    let found = false;
    for (;;) {
      try {
        const pkg = JSON.parse(await readFile(path.join(directory, "package.json"), "utf8"));
        if (pkg.name === "@anthropic-ai/sandbox-runtime") {
          if (pkg.version !== OS_RUNTIME_VERSION) throw new Error("Unreviewed sandbox runtime version");
          found = true;
          break;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const parent = path.dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
    if (!found) throw new Error("Cannot verify sandbox runtime package");
    url = pathToFileURL(entry).href;
  }
  const module = await import(url);
  const runtime = module.SandboxManager as SandboxRuntime;
  if (!runtime || ![runtime.checkDependencies, runtime.initialize, runtime.wrapWithSandbox, runtime.cleanupAfterCommand, runtime.reset].every(f => typeof f === "function")) {
    throw new Error("Invalid trusted sandbox runtime API");
  }
  return runtime;
}
export function runtimeConfig(scope: NativeScope): unknown {
  return {
    network: { allowedDomains: scope.hosts, deniedDomains: [...scope.deniedHosts ?? []],
          deniedResolvedAddresses: scope.allowPrivateNetworks ? [] : [...PRIVATE_RESOLVED_ADDRESSES], allowLocalBinding: false, allowAllUnixSockets: false,
      ...(scope.unixSockets?.length ? { allowUnixSockets: [...scope.unixSockets] } : {}) },
    filesystem: { denyRead: ["/", ...scope.deny, ...scope.denyGlobs ?? []], allowRead: scope.read, allowWrite: scope.write,
      denyWrite: [...scope.deny, ...scope.denyWrite ?? [], ...scope.denyGlobs ?? [], "/tmp/claude", "/private/tmp/claude"] },
    enableWeakerNestedSandbox: false,
  };
}
