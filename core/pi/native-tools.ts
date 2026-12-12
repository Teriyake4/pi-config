import { createHash } from "node:crypto";
import { isAbsolute, normalize } from "node:path";
import { enforceSubagentReservation, isBrokerOnlyToolId, isSubagentToolName, policyToolIdFor, UNBOUND_SUBAGENT_TOOLS } from "../tools/index.ts";
import type { SubagentToolGuard } from "../tools/index.ts";
import { frozenJson } from "../execution/registry.ts";
import { SANDBOX_TOOL_SCHEMAS } from "../execution/sandbox-tool-schemas.ts";
import { SANDBOX_APPROVAL_SCHEMA } from "../execution/sandbox-approval.ts";
import {
  createReadToolDefinition, createWriteToolDefinition, createEditToolDefinition,
  createBashToolDefinition, createPowerShellToolDefinition, createGrepToolDefinition,
  createFindToolDefinition, createLsToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { BashOperations, ExtensionAPI, ExtensionContext, ToolDefinition, ToolInfo, UserBashEvent } from "@earendil-works/pi-coding-agent";
import type { HarnessRuntime } from "../runtime/index.ts";
import type { JsonObject } from "../types.ts";
import { CODEMODE_ID, isExternalToolName, isNativeProfileToolId, isPiManagedToolName, PI_MANAGED_EXTENSIONS } from "../profiles/schema.ts";
import type { ToolCapability, ToolRegistry } from "../tools/index.ts";
import { CONTROLLED_PROFILED_MCP_EXTENSION_PATHS, PROFILED_MCP_EXTENSION_PATHS } from "./mcp-extension-path.ts";
import type { PolicySnapshot } from "../policy/index.ts";

export const NATIVE_TOOL_NAMES = ["read", "write", "edit", "bash", "powershell", "grep", "find", "ls"] as const;
const SANDBOX_ALIAS_NAMES = ["search", "list"] as const;
const sandboxAliases = new WeakMap<object, string>();
let ownedProbe: object[] | undefined;

function registerOwnedTool(pi: ExtensionAPI, definition: ToolDefinition, owners: WeakMap<object, string>): void {
  const schema = definition.parameters;
  // Get the receiver Pi actually read, not schema equality or a claimed source.
  Object.defineProperty(definition, "parameters", { enumerable: true, configurable: false,
    get(this: object) { ownedProbe?.push(this); return schema; } });
  owners.set(definition, definition.name);
  pi.registerTool(definition);
}

function getOwnedTool(pi: Pick<ExtensionAPI, "getAllTools">, name: string, owners: WeakMap<object, string>): ToolInfo | undefined {
  const previous = ownedProbe;
  const seen: object[] = [];
  ownedProbe = seen;
  try {
    const registered = pi.getAllTools().filter(tool => tool.name === name);
    if (registered.length === 1 && registered[0]?.exposure === "direct" && seen.some(definition => owners.get(definition) === name)) return registered[0];
  } catch { /* Unavailable or stale registry. */ }
  finally { ownedProbe = previous; }
}

export const isNativeSandboxAlias = (name: string): boolean => (SANDBOX_ALIAS_NAMES as readonly string[]).includes(name);
export const nativeSandboxAlias = (pi: Pick<ExtensionAPI, "getAllTools">, name: string): ToolInfo | undefined => getOwnedTool(pi, name, sandboxAliases);

export interface NativeRuntimeAccess { requireRuntime(context: ExtensionContext): HarnessRuntime; readonly subagentTools?: SubagentToolGuard }

/** Reuse SDK schemas, but NEVER invoke their local execute implementations or specialized renderers. */
export function registerNativeToolOverrides(pi: ExtensionAPI, access: NativeRuntimeAccess, options: {
  managedShell?: true;
  memoryShell?: (event: UserBashEvent, context: ExtensionContext) => BashOperations | undefined;
  memoryTool?: (context: ExtensionContext, name: string) => Promise<ToolInfo | undefined>;
  externalSubagentNames?(): boolean;
} = {}): (name: string) => ToolInfo | undefined {
  const owned = new WeakMap<object, string>();
  const isNativeName = (name: string) => (NATIVE_TOOL_NAMES as readonly string[]).includes(name);
  const ownedTool = (name: string) => isNativeName(name) ? getOwnedTool(pi, name, owned) : undefined;
  const requireMemoryTool = async (context: ExtensionContext, name: string, nested: boolean) => {
    if (nested || !await options.memoryTool?.(context, name) || !pi.getActiveTools().includes(name)) {
      throw new Error(`Tool route denied in memory-only session: ${name}`);
    }
  };
  const definitions = [
    createReadToolDefinition("."), createWriteToolDefinition("."), createEditToolDefinition("."),
    createBashToolDefinition("."), createPowerShellToolDefinition("."), createGrepToolDefinition("."),
    createFindToolDefinition("."), createLsToolDefinition("."),
  ];
  for (const definition of definitions) {
    const tool: ToolDefinition = { name: definition.name, label: definition.label, description: definition.description,
      parameters: definition.name === "bash" ? { ...definition.parameters, properties: { ...definition.parameters.properties, sandboxApproval: SANDBOX_APPROVAL_SCHEMA } } : definition.parameters,
      async execute(_id, args, signal, _update, context) {
            if (ownedTool(definition.name) === undefined) throw new Error(`Tool route denied: native tool definition is not the registered executable: ${definition.name}`);
        if (options.memoryTool && context.sessionManager.getSessionFile() === undefined) await requireMemoryTool(context, definition.name, false);
        const runtime = access.requireRuntime(context);
        const result = await runtime.tools.dispatch(runtime.scope.agentId, definition.name, args as JsonObject, signal ? { signal } : undefined);
        if (result.details?.sandboxBlocked || result.details?.sandboxApproval) {
          return { content: [{ type: "text" as const, text: result.text }], details: result.details, isError: result.isError === true };
        }
        if (result.isError) throw new Error(result.text);
        return { content: [{ type: "text", text: result.text }], details: result.details };
      },
    };
    registerOwnedTool(pi, tool, owned);
  }
  // Pi snapshots toolsAdded onto system messages before model requests. Keep profile-controlled
  // presence, but replace each historical native declaration with the exact owned live definition.
  pi.on("context_with_system" as never, ((event: { messages: Array<{ role: string; toolsAdded?: Array<{ name: string; description?: string; parameters?: unknown }> }> }) => {
    const messages = event.messages.map(message => {
      if (message.role !== "system" || !message.toolsAdded?.length) return message;
      const seen = new Set<string>();
      const toolsAdded = message.toolsAdded.flatMap(tool => {
        if (isBrokerOnlyToolId(tool.name)) return [];
        if (!isNativeName(tool.name)) {
          return !options.managedShell && isNativeSandboxAlias(tool.name) && !nativeSandboxAlias(pi, tool.name) ? [] : [tool];
        }
        const owned = ownedTool(tool.name);
        if (!owned || seen.has(tool.name)) return [];
        seen.add(tool.name);
        return [{ name: owned.name, description: owned.description, parameters: structuredClone(owned.parameters) }];
      });
      return toolsAdded.length === message.toolsAdded.length && toolsAdded.every((tool, index) => tool === message.toolsAdded![index])
        ? message : { ...message, toolsAdded: toolsAdded.length ? toolsAdded : undefined };
    });
    return { messages };
  }) as never);
  const subagentTools = access.subagentTools ?? UNBOUND_SUBAGENT_TOOLS;
  enforceSubagentReservation(pi, subagentTools);
  // This is the supported dispatch gate, not a pre-execution sandbox: Pi prepares arguments (including
  // a tool's prepareArguments callback) before emitting tool_call. Extension code is trusted, so this
  // guard cannot prevent hostile extension callbacks or provide interception before preparation.
  pi.on("tool_call", async (event, context) => {
    try {
      const toolId = policyToolIdFor(event.toolName);
      const nested = event.parentToolCallId !== undefined;
      if (isNativeName(event.toolName) && ownedTool(event.toolName) === undefined) {
        throw new Error(`Tool route denied: native tool definition is not the registered executable: ${event.toolName}`);
      }
      if (options.memoryTool && context.sessionManager.getSessionFile() === undefined) await requireMemoryTool(context, event.toolName, nested);
      else {
        const externalReserved = isSubagentToolName(event.toolName) && options.externalSubagentNames?.() === true;
        if (!externalReserved) subagentTools.assert(pi, event.toolName);
        if (!options.managedShell && isNativeSandboxAlias(event.toolName) && !nativeSandboxAlias(pi, event.toolName)) {
          throw new Error(`Tool route denied: sandbox alias is not the registered executable: ${event.toolName}`);
        }
        const runtime = access.requireRuntime(context);
        if (!options.managedShell && runtime.native?.externalTools && await runtime.native.externalTools.admit(event.toolName, nested, context)) return;
        if (externalReserved) subagentTools.assert(pi, event.toolName);
        await assertNativeToolRoute(runtime, toolId, nested);
      }
    }
    catch (error) { return { block: true, reason: String(error) }; }
    return undefined;
  });
  // Controlled children already get a mandatory shell route from the managed host.
  // MCP and Code Mode come from Pi's built-in extensions; the tool_call hook above gates every
  // call to them, including Code Mode's nested `ctx.executeTool()` calls (parentToolCallId set).
  if (options.managedShell) return ownedTool;
  // Always replace operations, including when unavailable: undefined opts into host execution.
  pi.on("user_bash", (event, context) => {
    if (options.memoryShell && context.sessionManager.getSessionFile() === undefined) {
      return { operations: options.memoryShell(event, context) ?? { async exec() {
        throw new Error("Memory-only shell commands require the active native Pi TUI session.");
      } } };
    }
    return { operations: { async exec(command, _cwd, options) {
      const runtime = access.requireRuntime(context);
      const args: JsonObject = { command };
      if (options.timeout !== undefined) args.timeout = options.timeout;
      const result = await runtime.tools.dispatch(runtime.scope.agentId, "bash", args, options.signal ? { signal: options.signal } : {});
      options.onData(Buffer.from(result.text));
      if (result.isError) throw new Error(result.text);
      const exitCode = result.details?.exitCode;
      return { exitCode: typeof exitCode === "number" ? exitCode : null };
    } } };
  });
  return ownedTool;
}

/**
 * Live tools of Pi's built-in MCP, Code Mode and tool-search extensions. Provenance comes from Pi's
 * loader (`sourceInfo` is the registering extension's, never the tool definition's), so another
 * extension cannot claim managed status by name. Pi keeps the FIRST registration of a name, so a
 * third-party tool that takes an MCP-like name shadows the built-in one and is simply unmanaged.
 */
export function piManagedTools(pi: Pick<ExtensionAPI, "getAllTools">): readonly ToolInfo[] {
  let all: readonly ToolInfo[];
  try { all = pi.getAllTools(); } catch { return []; }
  // Tools of pi-config's profiled MCP wrapper are admitted even when hidden (the profile overlay hides
  // unselected ones), so the picker can list them; `hidden` is never declared and the wrapper keeps a
  // tool hidden by `mcp.json` hidden even if selected.
  return all.filter(tool => isPiManagedToolName(tool.name) && (
    (tool.exposure !== "hidden" && tool.sourceInfo?.source === "builtin" && (PI_MANAGED_EXTENSIONS as readonly string[]).includes(tool.sourceInfo.path)) ||
    // Pi's MCP extension, wrapped by pi-config's profiled loader: trusted by its exact file path only.
    ((tool.sourceInfo?.source === "cli" || tool.sourceInfo?.source === "local") &&
      [...PROFILED_MCP_EXTENSION_PATHS, ...CONTROLLED_PROFILED_MCP_EXTENSION_PATHS].includes(tool.sourceInfo.path) && tool.name !== CODEMODE_ID && tool.name !== "tool_search")));
}

export interface NativeExternalTool {
  readonly id: string;
  readonly tool: ToolInfo;
}

/** Loader identity, independent of exposure or profile selection. It identifies the installation, not its code. */
export function nativeExternalToolId({ name, sourceInfo }: Pick<ToolInfo, "name" | "sourceInfo">): string | undefined {
  if (!isExternalToolName(name) || !sourceInfo) return;
  const { path, source, scope, origin } = sourceInfo;
  if (!isAbsolute(path) || !source || source === "builtin" || source === "sdk" ||
      !["user", "project", "temporary"].includes(scope) || !["package", "top-level"].includes(origin) ||
      /[\p{Cc}\p{Cf}]/u.test(path + source)) return;
  const fingerprint = createHash("sha256").update(JSON.stringify([normalize(path), source, scope, origin, name])).digest("hex").slice(0, 48);
  return `ext:${fingerprint}:${name}`;
}

/** Only live, file-backed winners with a model declaration. */
export function nativeExternalTools(pi: Pick<ExtensionAPI, "getAllTools">, brokerIds: readonly string[], subagents: boolean): readonly NativeExternalTool[] {
  const reserved = new Set([...NATIVE_TOOL_NAMES, ...SANDBOX_ALIAS_NAMES, ...brokerIds]);
  let all: ToolInfo[];
  try { all = pi.getAllTools(); } catch { return []; }
  return all.flatMap(tool => {
    const { name, exposure } = tool;
    if (isBrokerOnlyToolId(name) || reserved.has(name) || isNativeProfileToolId(name) || (subagents && isSubagentToolName(name)) ||
        (exposure !== "direct" && exposure !== "model-only")) return [];
    const id = nativeExternalToolId(tool);
    return id ? [{ id, tool }] : [];
  });
}

/** Add root profile routes for Pi's built-in MCP/Code Mode tools without registering local workspace operations. */
export function nativeRootToolRegistry(local: ToolRegistry, options: {
  rootId: string;
  /** Live, built-in-provenance tools (see `piManagedTools`), read at every check. */
  managedTools(): readonly Pick<ToolInfo, "name" | "exposure">[];
  /** Pi's current active tool names, so deferred tools that tool_search loaded stay loaded. */
  activeNames?(): readonly string[];
  effective(id: string): Promise<PolicySnapshot>;
  signal(): AbortSignal;
}): ToolRegistry & Required<Pick<ToolRegistry, "assertRouteAllowed">> {
  const managedNames = () => options.managedTools().map(tool => tool.name);
  const rootCapabilities = (): ToolCapability[] => [...new Set(managedNames())].filter(isPiManagedToolName).map(id => ({
    id, kind: "other", execution: "policy-backed", operations: [], exposure: id === CODEMODE_ID ? "direct" : "both",
  }));
  // Only tools Pi itself would declare: `codemode`-exposure MCP tools are reached from Code Mode only.
  const declarable = (): string[] => {
    const active = new Set(options.activeNames?.() ?? []);
    return options.managedTools().filter(tool => tool.exposure === "direct" || tool.exposure === "model-only" ||
      (tool.exposure === "deferred" && active.has(tool.name))).map(tool => tool.name);
  };
  return {
    capabilities: () => [...local.capabilities(), ...rootCapabilities()],
    register(tool) {
      if (isNativeProfileToolId(tool.capability.id)) throw new Error("Reserved native profile tool ID.");
      local.register(tool);
    },
    requirePolicyBackedTool: local.requirePolicyBackedTool.bind(local),
    setIndirectPolicy: local.setIndirectPolicy.bind(local),
    dispatch: local.dispatch.bind(local),
    directToolsAllowedBy(policy) {
      return [...local.directToolsAllowedBy(policy), ...(policy.agentId === options.rootId
        ? [...new Set(declarable())].filter(id => isPiManagedToolName(id) && policy.toolIds.includes(id)) : [])];
    },
    async assertRouteAllowed(agentId, name, nested) {
      if (!isNativeProfileToolId(name)) {
        if (!local.assertRouteAllowed) throw new Error("Local route validation is unavailable.");
        return local.assertRouteAllowed(agentId, name, nested);
      }
      const signal = options.signal();
      const policy = agentId === options.rootId ? await options.effective(agentId) : undefined;
      // Unknown or late tools are denied unless live with built-in provenance AND in the profile.
      // Code Mode itself is never callable from a nested call.
      if (signal.aborted || policy?.agentId !== agentId || !policy.toolIds.includes(name) || !isPiManagedToolName(name) ||
          !managedNames().includes(name) || (name === CODEMODE_ID && nested)) throw new Error(`Tool route denied by current policy: ${name}`);
    },
  };
}

export async function assertNativeToolRoute(runtime: HarnessRuntime, name: string, nested: boolean): Promise<void> {
  const route = runtime.tools.assertRouteAllowed;
  if (route) return route.call(runtime.tools, runtime.scope.agentId, name, nested);
  if (runtime.native) return runtime.native.sandbox.assertRouteAllowed(runtime.scope.agentId, name, nested);
  const tool = runtime.tools.requirePolicyBackedTool(name);
  const policy = await runtime.policy.effective(runtime.scope.agentId);
  if (nested || tool.capability.exposure === "indirect" || policy.agentId !== runtime.scope.agentId || !policy.toolIds.includes(name)) {
    throw new Error(`Tool route denied by current policy: ${name}`);
  }
}

export function registerNativeSandboxAliases(pi: ExtensionAPI, native: NativeRuntimeAccess): void {
  // Legacy aliases are feature-owned; native built-in names remain centrally registered.
  for (const name of SANDBOX_ALIAS_NAMES) {
    registerOwnedTool(pi, { name, label: `Sandbox ${name}`, description: `Policy-backed staged ${name}.`, parameters: SANDBOX_TOOL_SCHEMAS[name],
      async execute(_id, args, signal, _update, ctx) {
        if (!nativeSandboxAlias(pi, name)) throw new Error(`Tool route denied: sandbox alias is not the registered executable: ${name}`);
        const runtime = native.requireRuntime(ctx);
        await assertNativeToolRoute(runtime, name, false);
        const result = await runtime.tools.dispatch(runtime.scope.agentId, name, frozenJson(args) as JsonObject, signal ? { signal } : {});
        if (result.isError) throw new Error(result.text);
        return { content: [{ type: "text", text: result.text }], details: result.details };
      },
    }, sandboxAliases);
  }
}
