
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { VERSION } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionFactory, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { CODEMODE_ID, isPiManagedToolName } from "../profiles/schema.ts";
import { findNativeCoordinator } from "./native-coordinator.ts";
import type { PolicySnapshot } from "../policy/index.ts";

// Same reviewed allowlist as `core/pi/index.ts` (not imported, to keep this extension free of the feature graph).
const SUPPORTED_PI_VERSIONS: readonly string[] = ["1.4.0", "1.6.0"];
const isSupportedPiVersion = (version: unknown) => typeof version === "string" && SUPPORTED_PI_VERSIONS.includes(version);
/** Pi's `MCP_SERVERS_SECTION` (dist/extensions/mcp/index.js). */
const MCP_SERVERS_SECTION = "mcp_servers";

/**
 * Pi's own MCP extension (`createMcpExtension`), loaded by pi-config instead of `builtin:mcp` so the
 * root tool profile decides which MCP tools Pi may expose at all.
 *
 * Every tool Pi's MCP extension registers passes through `registerTool` here. MCP tools (and the MCP
 * resource tools) the active root profile does not allow are registered with `exposure: "hidden"`:
 * Pi then leaves them out of the declared tools, Code Mode's description and `ALL_TOOLS`/search,
 * `tool_search`, and `ctx.executeTool`. The mapping uses the exact name Pi assigned
 * (`mcp__<server>__<tool>`, including hash suffixes), the same name profiles store.
 *
 * Server text cannot be filtered per tool, so a server with ANY profile-hidden tool loses its
 * description and `initialize` instructions: tool namespaces keep only `name`/`aliases`
 * (`describeNamespace()`), and its `mcp_servers` system-prompt line keeps only the head. A server
 * whose tools are all hidden (or not yet connected) is dropped from that section.
 *
 * The policy is PULLED, never handed over a public channel: the wrapper observes the native
 * coordinator (the trust root every pi-config feature already uses) and reads the root's installed
 * policy on each bootstrap and `policy.changed`. Fail closed: before a runtime is ready, after
 * shutdown, or with no/ambiguous coordinator, every MCP tool is hidden. Nothing is written:
 * `mcp.json` and the server config objects are untouched. A call already running when its tool
 * becomes hidden is not cancelled; later calls are denied.
 */
export { PROFILED_MCP_EXTENSION_FILE, PROFILED_MCP_EXTENSION_PATHS } from "./mcp-extension-path.ts";

type McpModule = { createMcpExtension?: (options?: Record<string, unknown>) => ExtensionFactory };
async function loadPiMcpModule(): Promise<Required<McpModule>> {
  if (!isSupportedPiVersion(VERSION)) throw new Error(`pi-config MCP requires Pi ${SUPPORTED_PI_VERSIONS.join(" or ")}; got ${String(VERSION)}.`);
  const entry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
  const url = pathToFileURL(join(dirname(entry), "extensions", "mcp", "index.js")).href;
  let module: McpModule;
  try { module = await import(url) as McpModule; }
  catch (error) { throw new Error(`Installed Pi SDK no longer provides its MCP extension at dist/extensions/mcp/index.js: ${error instanceof Error ? error.message : String(error)}`); }
  if (typeof module.createMcpExtension !== "function") throw new Error("Installed Pi SDK MCP extension does not export createMcpExtension.");
  return module as Required<McpModule>;
}

/** Profile-filtered tool names: everything Pi's MCP extension can register except codemode/tool_search. */
const filtered = (name: string) => isPiManagedToolName(name) && name !== CODEMODE_ID && name !== "tool_search";

const FEATURE_IDS = ["edit-review", "sandbox", "tool-profiles", "subagents", "steering", "context-attachments", "repository-map"] as const;
const FEATURE_ENTRY_PATHS: readonly string[] = FEATURE_IDS.flatMap(id => {
  const file = fileURLToPath(new URL(`../../extensions/${id}/index.ts`, import.meta.url));
  try { return [file, realpathSync(file)]; } catch { return [file]; }
});
/**
 * The coordinator bus handshake is answerable by anyone. Trust it only when Pi's loader provenance
 * (never set by the tool definition) shows at least one tool was registered by a pi-config feature
 * entry file. Do not use `read` as the witness: a prior foreign registration can own that name.
 */
function realCoordinatorLoaded(pi: Pick<ExtensionAPI, "getAllTools">): boolean {
  try {
    return pi.getAllTools().some(tool => FEATURE_ENTRY_PATHS.includes(tool.sourceInfo?.path ?? ""));
  } catch { return false; }
}

/** Filter Pi's rendered `mcp_servers` section: `- <namespace> (<reach>)[: summary]` lines after an intro. */
export function filterServersSection(section: string, status: (namespace: string) => "visible" | "partial" | "hidden"): string | undefined {
  const [intro, ...lines] = section.split("\n");
  const kept: string[] = [];
  for (const line of lines) {
    const match = /^- (\S+) \((codemode|tool_search)\)(?:: .*)?$/.exec(line);
    if (!match) continue; // unparseable (including the "… more servers" line): drop
    const state = status(match[1]!);
    if (state === "hidden") continue;
    kept.push(state === "visible" ? line : `- ${match[1]} (${match[2]})`);
  }
  return kept.length && intro ? [intro, ...kept].join("\n") : undefined;
}

// Read-only picker metadata across separately loaded extensions. Replies are never authority.
const CONFIGURED_HIDDEN_REQUEST = "pi-config:mcp:configured-hidden";
interface ConfiguredHiddenRequest { reply(names: readonly string[]): void }
export function mcpConfiguredHiddenTools(pi: Pick<ExtensionAPI, "events">): ReadonlySet<string> {
  const replies: (readonly string[])[] = [];
  pi.events.emit(CONFIGURED_HIDDEN_REQUEST, { reply: names => { replies.push(names); } } satisfies ConfiguredHiddenRequest);
  return new Set(replies.length === 1 && Array.isArray(replies[0]) ? replies[0] : []);
}

export function createProfiledMcpExtension(options: Record<string, unknown> = {}, getAttestedCoordinator?: () => NonNullable<ReturnType<typeof findNativeCoordinator>> | undefined): ExtensionFactory {
  return async (pi) => {
    const { createMcpExtension } = await loadPiMcpModule();
    let allowed: (name: string) => boolean = () => false;
    let policyKnown = false;
    const originals = new Map<string, ToolDefinition>();
    const unsubscribeMetadata = pi.events.on(CONFIGURED_HIDDEN_REQUEST, (value: unknown) => {
      const request = value as Partial<ConfiguredHiddenRequest> | undefined;
      if (typeof request?.reply === "function") {
        request.reply([...originals.values()].filter(tool => tool.exposure === "hidden").map(tool => tool.name));
      }
    });
    const visible = (definition: ToolDefinition) => !filtered(definition.name) || allowed(definition.name);
    const reconcileActiveTools = () => {
      if (!policyKnown) return;
      try {
        const active = pi.getActiveTools();
        const permitted = active.filter(name => !isPiManagedToolName(name) || allowed(name));
        if (permitted.length !== active.length) pi.setActiveTools(permitted);
      } catch { /* Visibility remains fail-closed in tool declarations and route checks. */ }
    };
    const namespaceKeys = (definition: ToolDefinition) => definition.namespace ? [definition.namespace.name, ...(definition.namespace.aliases ?? [])] : [];
    /** Namespace name/alias -> "visible" | "partial" | "hidden" from tracked originals. */
    const serverStatus = (key: string): "visible" | "partial" | "hidden" => {
      let shown = 0, hidden = 0;
      for (const definition of originals.values()) {
        if (!namespaceKeys(definition).includes(key)) continue;
        if (definition.exposure === "hidden" || !visible(definition)) hidden++; else shown++;
      }
      return shown === 0 ? "hidden" : hidden ? "partial" : "visible";
    };
    const strippedServer = (definition: ToolDefinition) => {
      const namespace = definition.namespace;
      if (!namespace) return false;
      for (const other of originals.values()) {
        // Hidden by the profile OR by mcp.json itself: either way the server text may describe it.
        if (other.namespace?.name === namespace.name && filtered(other.name) && (other.exposure === "hidden" || !visible(other))) return true;
      }
      return false;
    };
    const register = (definition: ToolDefinition) => {
      let next = visible(definition) ? definition : { ...definition, exposure: "hidden" as const };
      if (next.namespace && strippedServer(definition)) {
        next = { ...next, namespace: { name: next.namespace.name, ...(next.namespace.aliases ? { aliases: next.namespace.aliases } : {}) } };
      }
      pi.registerTool(next);
      reconcileActiveTools();
    };
    let appliedKey: string | undefined;
    const apply = (next: (name: string) => boolean, key: string) => {
      policyKnown = true;
      if (key === appliedKey) { reconcileActiveTools(); return; }
      appliedKey = key;
      allowed = next;
      for (const definition of originals.values()) {
        try { register(definition); } catch { /* stale API after shutdown */ }
      }
      reconcileActiveTools();
    };
    const closed = () => apply(() => false, "closed");
    const applySnapshot = (snapshot: PolicySnapshot) => {
      const names = [...new Set(snapshot.toolIds.filter(isPiManagedToolName))].sort();
      const set = new Set(names);
      apply(name => set.has(name), JSON.stringify(names));
    };
    let observing = false;
    const observe = () => {
      if (observing) return;
      const attestedCoordinator = getAttestedCoordinator?.();
      if (getAttestedCoordinator ? !attestedCoordinator : !realCoordinatorLoaded(pi)) return;
      const coordinator = findNativeCoordinator(pi);
      if (!coordinator || (getAttestedCoordinator && coordinator !== attestedCoordinator)) return; // absent, ambiguous, or not the startup-attested coordinator: fail closed
      observing = true;
      coordinator.observe({ async ready(runtime, host) {
        const rootId = runtime.scope.agentId;
        let live = true;
        const off = runtime.events.subscribe("policy.changed", snapshot => {
          if (live && snapshot.agentId === rootId && !host.signal.aborted) applySnapshot(snapshot);
        });
        const snapshot = await runtime.policy.effective(rootId);
        if (live && !host.signal.aborted) applySnapshot(snapshot);
        return () => { live = false; off(); closed(); };
      } });
    };
    // All extensions are loaded by session_start, so the coordinator (if any feature loaded) exists.
    pi.on("session_start", () => { observe(); });
    pi.on("session_shutdown", event => {
      if (event.reason === "quit" || event.reason === "reload") unsubscribeMetadata();
      closed();
    });

    const wrapped = new Proxy(pi, {
      get(target, key, receiver) {
        if (key === "registerTool") return (definition: ToolDefinition) => {
          if (filtered(definition.name)) originals.set(definition.name, definition);
          register(definition);
          // A new or changed tool can change its siblings' namespace status.
          if (filtered(definition.name) && definition.namespace) {
            for (const other of originals.values()) {
              if (other !== definition && other.namespace?.name === definition.namespace.name) {
                try { register(other); } catch { /* stale API */ }
              }
            }
          }
        };
        if (key === "on") return (event: string, handler: (...args: unknown[]) => unknown) => {
          if (event !== "before_agent_start" || typeof handler !== "function") return Reflect.apply(target.on, target, [event, handler]);
          return Reflect.apply(target.on, target, [event, async (...args: unknown[]) => {
            const result = await handler(...args);
            const sections = (args[0] as { systemPromptOptions?: { sections?: Record<string, unknown> } } | undefined)?.systemPromptOptions?.sections;
            if (sections && MCP_SERVERS_SECTION in sections) {
              const section = sections[MCP_SERVERS_SECTION];
              const filteredSection = typeof section === "string" ? filterServersSection(section, serverStatus) : undefined;
              if (filteredSection) sections[MCP_SERVERS_SECTION] = filteredSection;
              else delete sections[MCP_SERVERS_SECTION];
            }
            return result;
          }]);
        };
        return Reflect.get(target, key, receiver);
      },
    });
    await createMcpExtension(options)(wrapped as ExtensionAPI);
  };
}

export default createProfiledMcpExtension();
