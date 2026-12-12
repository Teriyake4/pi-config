import { mcpConfiguredHiddenTools } from "../../core/pi/mcp-extension.ts";
import { createKeyedLock } from "../../core/locks.ts";
import type { ExtensionAPI, ExtensionContext, NativeFeatureAccess } from "../../core/pi/index.ts";
import type { HarnessRuntime } from "../../core/runtime/index.ts";
import type { NativeRuntimePorts } from "../../core/runtime/native-services.ts";
import { isNativeSandboxAlias, NATIVE_TOOL_NAMES, nativeExternalToolId, nativeSandboxAlias, piManagedTools } from "../../core/pi/native-tools.ts";
import { CODEMODE_ID, externalToolName, isPiManagedToolName } from "../../core/profiles/schema.ts";
import { ToolProfilesController } from "./controller.ts";
import type { ToolProfilesPorts } from "./controller.ts";
import type { ToolProfile } from "../../core/policy/index.ts";
import type { ToolCapability } from "../../core/tools/index.ts";
import { piToolNamesFor } from "../../core/tools/index.ts";
import { profileSwitchAlias, resolveProfileSelector } from "../../core/profiles/schema.ts";
import { NATIVE_PROFILES_CHANGED, NATIVE_PROFILES_REQUEST } from "../../core/profiles/bridge.ts";
import type { NativeProfilesFailure, NativeProfileSelection, NativeProfilesRequest } from "../../core/profiles/bridge.ts";
import type { NativeProfilePending } from "../../core/profiles/preference.ts";
import { showProfilePicker } from "./picker.ts";
import type { ProfilePickerPort } from "./picker.ts";

export interface NativeProfilesOptions {
  readonly portsFor?: (runtime: HarnessRuntime) => ToolProfilesPorts;
}

export { NATIVE_PROFILES_REQUEST, NATIVE_PROFILES_CHANGED } from "../../core/profiles/bridge.ts";
export type { NativeProfileChoice, NativeProfilesRequest } from "../../core/profiles/bridge.ts";
type Failure = NativeProfilesFailure;
type Selection = NativeProfileSelection;

interface Binding {
  readonly runtime: HarnessRuntime;
  readonly controller: ToolProfilesController;
  readonly preferences: NonNullable<NativeRuntimePorts["profiles"]>;
  readonly signal: AbortSignal;
  readonly sessionId: string;
  readonly names: Map<string, string>;
  context: ExtensionContext;
  publishChanged(): void;
  blocked?: string;
  pickerOpen?: true;
}

const detail = (error: unknown): string => error instanceof Error ? error.message : String(error);
function notifyBlocked(ctx: ExtensionContext, error: unknown): void {
  try { ctx.ui.notify(detail(error), "error"); } catch { /* Reporting must not change admission. */ }
}

function safeSourceLabel(value: string): string {
  const label = /^[a-z][a-z0-9+.-]*:\/\//iu.test(value) ? (() => { try { return new URL(value).hostname; } catch { return "extension"; } })() : value;
  return label.replace(/[\p{Cc}\p{Cf}\[\]]/gu, "").trim() || "extension";
}

function shortSourceLabel(name: string, sourceInfo?: { readonly path?: string; readonly source?: string }): string {
  if ((NATIVE_TOOL_NAMES as readonly string[]).includes(name) || name === "tool_search" || sourceInfo?.source === "builtin") return "built-in";
  const source = sourceInfo?.source ?? "";
  if (source.startsWith("npm:")) return safeSourceLabel(source.slice(4).replace(/\.git$/u, ""));
  if (source.startsWith("git:")) {
    const path = source.replace(/^git:/u, "").split(/[/?#]/u).filter(Boolean).at(-1)?.replace(/\.git$/u, "");
    return safeSourceLabel(path || "extension");
  }
  if (source === "sdk") return "sdk";
  const path = sourceInfo?.path?.replace(/[?#].*$/u, "").replace(/\\/g, "/");
  if (path && !path.startsWith("builtin:")) {
    const segments = path.split("/").filter(Boolean);
    let candidate = segments.at(-1) ?? "";
    if (/^index\.[cm]?[jt]sx?$/iu.test(candidate)) candidate = segments.at(-2) ?? "";
    else candidate = candidate.replace(/\.[cm]?[jt]sx?$/iu, "");
    if (candidate && !candidate.startsWith("<")) return safeSourceLabel(candidate);
  }
  const fallback = source && !/[:/\\]/u.test(source) ? source : "extension";
  return safeSourceLabel(fallback);
}

function profileDescription(profile: ToolProfile, capabilities: readonly ToolCapability[]): string {
  const availableToolIds = capabilities.map(tool => tool.id);
  const available = new Set(availableToolIds);
  const count = profile.tools.filter(id => available.has(id)).length;
  if (profile.id === "ask") {
    const readIds = new Set(["read", "list", "search", "grep", "find", "ls"]);
    const readOperations = new Set(["read", "list", "search"]);
    const defaultTools = capabilities.filter(tool => readIds.has(tool.id) && readOperations.has(tool.kind) &&
      tool.operations.every(operation => readOperations.has(operation))).map(tool => tool.id).sort();
    const selected = [...profile.tools].sort();
    if (defaultTools.length > 0 && profile.command === "deny" && profile.commandNetwork === "off" && profile.write.length === 0 &&
        selected.length === defaultTools.length && selected.every((id, index) => id === defaultTools[index])) {
      return "Read and search; no writes or commands";
    }
    return `${profile.tools.length} tool${profile.tools.length === 1 ? "" : "s"}; commands ${profile.command}${profile.write.length ? "; workspace write rules" : ""}`;
  }
  if (profile.id === "write") {
    const defaultTools = availableToolIds.filter(id => !isPiManagedToolName(id)).sort();
    const selected = [...profile.tools].sort();
    if (selected.length === defaultTools.length && selected.every((id, index) => id === defaultTools[index])) return "All callable tools";
    return count ? "Workspace permissions and callable tools" : "0 tools; workspace permissions";
  }
  if (profile.id === "minimal" && profile.tools.length === 0) return "No callable tools";
  return `${profile.tools.length} tool${profile.tools.length === 1 ? "" : "s"}; commands ${profile.command}${profile.write.length ? "; workspace write rules" : ""}`;
}

/** Register synchronously; Pi owns its queues, model and run. */
export function registerNativeProfiles(pi: ExtensionAPI, native: NativeFeatureAccess, options: NativeProfilesOptions = {}): void {
  let current: Binding | undefined;
  const lock = createKeyedLock();
  const live = (binding: Binding): boolean => current === binding && !binding.signal.aborted;
  const forContext = (ctx: ExtensionContext) => current && live(current) && current.sessionId === ctx.sessionManager.getSessionId() &&
    (ctx.sessionManager.getSessionFile() !== undefined || native.isMemoryOnly(ctx)) ? current : undefined;
  const serialize = <T>(binding: Binding, action: () => Promise<T>) => lock.withLock(binding.sessionId, async () => {
    binding.signal.throwIfAborted();
    return action();
  });
  const catalog = async (binding: Binding) => {
    const profiles = await binding.controller.list();
    for (const profile of profiles) binding.names.set(profile.id, profile.name);
    return profiles;
  };
  const state = async (binding: Binding, known?: NativeProfilePending): Promise<Selection> => {
    const [agent, pending] = await Promise.all([binding.runtime.sessions.requireAgent(binding.runtime.scope.agentId), known ?? binding.preferences.pending()]);
    const name = (id: string) => binding.names.get(id) ?? id;
    const blocked = binding.blocked ?? pending.blocked;
    return { selectedId: agent.profileId, name: name(agent.profileId),
      ...(pending.queuedId ? { queuedId: pending.queuedId, queuedName: name(pending.queuedId) } : {}),
      ...(blocked ? { blocked } : {}),
    };
  };
  const render = (binding: Binding, selection: Selection): void => {
    if (live(binding) && binding.context.hasUI) binding.context.ui.setStatus("tool-profiles", selection.blocked ? `${selection.name} (blocked)` :
      selection.queuedName ? `${selection.name} · ${selection.queuedName} (queued)` : selection.name);
  };
  const changed = async (binding: Binding): Promise<Selection> => {
    const selection = await state(binding);
    render(binding, selection);
    binding.publishChanged();
    return selection;
  };
  const apply = async (binding: Binding, id: string, options: { explicit?: true; fallbackAsk?: boolean } = {}): Promise<Selection> => {
    try {
      const active = options.fallbackAsk ? await binding.controller.reopen() : await binding.controller.activate(id);
      binding.names.set(active.selected.id, active.selected.name);
      await binding.preferences.save(options.fallbackAsk ? { fallbackAsk: true } : {}, options.explicit ? id : undefined);
      delete binding.blocked;
    } catch (error) {
      binding.blocked = `Choose a valid profile before running: ${detail(error)}`;
      if (live(binding)) {
        try { await binding.preferences.save({ ...await binding.preferences.pending(), blocked: binding.blocked }); }
        finally { await changed(binding).catch(() => {}); }
      }
      throw error;
    }
    return changed(binding);
  };
  const chooseWithinLock = async (binding: Binding, id: string, profiles?: readonly ToolProfile[]): Promise<Selection> => {
    if (!(profiles ?? await catalog(binding)).some(profile => profile.id === id)) throw new Error(`unknown profile ${id}`);
    const pending = await binding.preferences.pending();
    const snapshot = await state(binding, pending);
    // Explicitly choosing Ask while on the fallback selects the configured definition.
    const switching = id !== snapshot.selectedId || pending.fallbackAsk;
    if (binding.context.isIdle() && (snapshot.blocked || switching || pending.refresh)) return apply(binding, id, { explicit: true });
    await binding.preferences.save({ ...(pending.refresh ? { refresh: true } : {}),
      ...(snapshot.blocked ? { blocked: snapshot.blocked } : {}),
      ...(pending.fallbackAsk ? { fallbackAsk: true } : {}),
      ...(switching ? { queuedId: id } : {}),
    }, id);
    return changed(binding);
  };
  const choose = (binding: Binding, id: string) => serialize(binding, () => chooseWithinLock(binding, id));
  const chooseSelector = (binding: Binding, selector: string) => serialize(binding, async () => {
    const profiles = await catalog(binding);
    const profile = resolveProfileSelector(profiles, selector);
    return chooseWithinLock(binding, profile.id, profiles);
  });
  const flush = async (binding: Binding): Promise<void> => {
    const pending = await binding.preferences.pending();
    const blocked = binding.blocked ?? pending.blocked;
    if (blocked) throw new Error(blocked);
    if (pending.queuedId || pending.refresh) {
      const { selectedId } = await state(binding);
      // A deleted active profile requires an explicit replacement, even if a
      // different choice had already been queued when it was deleted.
      const activeAvailable = !pending.refresh || !pending.queuedId ||
        (await catalog(binding).catch(() => [])).some(profile => profile.id === selectedId);
      const queuedId = activeAvailable ? pending.queuedId : undefined;
      await apply(binding, queuedId ?? selectedId, { fallbackAsk: !queuedId && pending.fallbackAsk === true });
    }
  };

  const reload = (binding: Binding) => serialize(binding, async () => {
    const pending = await binding.preferences.pending();
    const selection = await state(binding);
    if (selection.blocked) {
      await catalog(binding);
      await changed(binding);
      return "Catalog reloaded. Choose a valid profile before running.";
    }
    await binding.preferences.save({ ...pending, refresh: true });
    if (binding.context.isIdle()) {
      await flush(binding);
      return (await state(binding)).name;
    }
    await changed(binding);
    return "Profile reload queued.";
  });
  const pickerPort = (binding: Binding): ProfilePickerPort => {
    const manage = (action: () => Promise<ToolProfile>, affectedId?: string) => serialize(binding, async () => {
      const pending = await binding.preferences.pending();
      const { selectedId } = await state(binding);
      // Persist the admission check first: catalog writes and session metadata are separate stores.
      const marked = affectedId === selectedId && !pending.refresh && !pending.fallbackAsk;
      if (marked) await binding.preferences.save({ ...pending, refresh: true });
      let profile: ToolProfile;
      try { profile = await action(); }
      catch (error) {
        // The catalog write did not happen; drop the admission marker we added.
        if (marked) await binding.preferences.save(pending).catch(() => {});
        throw error;
      }
      await catalog(binding);
      await changed(binding);
      return profile;
    });
    return {
      snapshot: () => serialize(binding, async () => {
        const [data, selection, rememberedId] = await Promise.all([
          binding.controller.pickerCatalog(), state(binding), binding.preferences.last(),
        ]);
        const capabilities = binding.runtime.tools.capabilities();
        const policyBacked = new Set(piToolNamesFor(capabilities.map((tool) => tool.id)));
        const allTools = pi.getAllTools();
        const liveTools = new Map(allTools.map(tool => [tool.name, tool]));
        const aliasConflicts = new Set([...liveTools.keys()].filter(name => isNativeSandboxAlias(name) && !nativeSandboxAlias(pi, name)));
        const external = binding.runtime.native?.externalTools?.inventory() ?? [];
        const externalNames = new Set(external.map(({ tool }) => tool.name));
        const ineligibleToolNames = [...liveTools.keys()].filter(name => aliasConflicts.has(name) || (!policyBacked.has(name) && !externalNames.has(name))).sort();
        const toolUnavailableReasons: Record<string, string> = Object.fromEntries([...aliasConflicts].map(name => [name, "sandbox name conflict"]));
        const managed = piManagedTools(pi);
        const managedNames = new Set(managed.map(tool => tool.name));
        const memoryOnly = binding.context.sessionManager.getSessionFile() === undefined;
        for (const name of ineligibleToolNames) {
          const tool = liveTools.get(name)!;
          const stockMcp = tool.sourceInfo?.source === "builtin" && tool.sourceInfo.path === "builtin:mcp";
          if (memoryOnly && (stockMcp || (managedNames.has(name) && name !== CODEMODE_ID && name !== "tool_search"))) {
            toolUnavailableReasons[name] = "unavailable with --no-session";
          } else if (stockMcp) {
            toolUnavailableReasons[name] = "load pi-config MCP wrapper with `pi -e …/mcp-extension.ts`";
          } else if (managedNames.has(name)) {
            continue;
          } else if (/^(?:mcp__|list_mcp_resources$|list_mcp_resource_templates$|read_mcp_resource$)/u.test(tool.name) &&
              tool.sourceInfo?.source !== "builtin") {
            toolUnavailableReasons[tool.name] = "third-party MCP adapter; not managed by profiles";
          }
        }
        const toolSources: Record<string, string> = Object.fromEntries(allTools.map(tool => [tool.name, shortSourceLabel(tool.name, tool.sourceInfo)]));
        const toolDescriptions: Record<string, string> = Object.fromEntries(allTools.map(tool => [tool.name, tool.description]));
        const toolNames: Record<string, string> = {};
        for (const profile of data.profiles) for (const id of profile.tools) {
          const name = externalToolName(id);
          if (!name) continue;
          toolNames[id] = name;
          const live = liveTools.get(name);
          if (live?.sourceInfo && nativeExternalToolId(live) !== id) toolUnavailableReasons[id] = "saved selection; source changed";
        }
        for (const { id, tool } of external) {
          toolNames[id] = tool.name;
          toolSources[id] = shortSourceLabel(tool.name, tool.sourceInfo);
          toolDescriptions[id] = tool.description;
        }
        // Keep any saved broker intent, but only show the foreign collision as a display-only row.
        const hiddenToolIds = [...new Set([...capabilities.filter(tool => tool.exposure === "indirect").map(tool => tool.id), ...aliasConflicts])];
        const builtInToolIds = [...new Set([
          ...NATIVE_TOOL_NAMES,
          ...allTools.filter((tool) => tool.sourceInfo?.source === "builtin" || tool.sourceInfo?.path?.startsWith("builtin:")).map((tool) => tool.name),
        ])];
        // Pi built-in MCP tools, grouped by server namespace. Only live built-in provenance counts.
        const configuredHidden = mcpConfiguredHiddenTools(pi);
        const toolGroups: Record<string, string> = {};
        for (const tool of managed) {
          if (tool.name === CODEMODE_ID || tool.name === "tool_search") continue;
          const group = tool.namespace?.aliases?.[0] ?? tool.namespace?.name ?? "MCP";
          toolGroups[tool.name] = safeSourceLabel(`MCP · ${group}`);
          toolSources[tool.name] = toolGroups[tool.name]!;
          if (tool.exposure === "hidden" && !ineligibleToolNames.includes(tool.name) && configuredHidden.has(tool.name)) {
            toolUnavailableReasons[tool.name] = "hidden by mcp.json";
          }
        }
        // MCP tools show their server group instead of the generic built-in label.
        const builtInIds = builtInToolIds.filter(id => !Object.hasOwn(toolGroups, id));
        return { ...data, tools: data.tools.filter(tool => !aliasConflicts.has(tool.id)), ineligibleToolNames, hiddenToolIds,
          builtInToolIds: builtInIds, toolNames, toolSources, toolDescriptions, toolUnavailableReasons, externalToolIds: external.map(({ id }) => id),
          ...(Object.keys(toolGroups).length ? { toolGroups } : {}),
          activeId: selection.selectedId, queuedId: selection.queuedId, rememberedId };
      }),
      select: async id => { await choose(binding, id); },
      create: draft => manage(() => binding.controller.create(draft)),
      duplicate: (source, name) => manage(() => binding.controller.duplicate(source.id, name)),
      edit: (expected, draft) => manage(() => binding.controller.edit(expected, draft), expected.id),
      delete: expected => manage(() => binding.controller.delete(expected), expected.id),
    };
  };

  // Pi awaits settlement handlers before replaying prompts deferred during settlement.
  // Host follow-ups already drained inside the agent loop are still the old run.
  pi.on("agent_settled", async (_event, ctx) => {
    if (ctx.sessionManager.getSessionFile() === undefined && !native.hasMemoryRuntime?.(ctx)) return;
    const binding = forContext(ctx);
    if (!binding) return;
    try { await serialize(binding, () => flush(binding)); }
    catch (error) { notifyBlocked(ctx, error); }
  });
  pi.on("input", async (_event, ctx) => {
    if (ctx.sessionManager.getSessionFile() === undefined && !native.hasMemoryRuntime?.(ctx)) return { action: "continue" };
    try {
      const binding = forContext(ctx);
      if (!binding) throw new Error("Native profile guard is not ready.");
      await serialize(binding, async () => {
        if (ctx.isIdle()) await flush(binding);
        else {
          const blocked = binding.blocked ?? (await binding.preferences.pending()).blocked;
          if (blocked) throw new Error(blocked);
        }
      });
      return { action: "continue" };
    } catch (error) {
      notifyBlocked(ctx, error);
      return { action: "handled" };
    }
  });
  pi.on("before_agent_start", async (_event, ctx) => {
    if (ctx.sessionManager.getSessionFile() === undefined && !native.hasMemoryRuntime?.(ctx)) return;
    // Custom-triggered runs bypass input. A throw alone would be swallowed by Pi.
    try {
      const binding = forContext(ctx);
      if (!binding) throw new Error("Native profile guard is not ready.");
      await serialize(binding, () => flush(binding));
    } catch (error) {
      ctx.abort();
      notifyBlocked(ctx, error);
    }
  });

  // Pi and other extensions can activate tools after selection, including during preflight.
  // Correct only drift; leave the existing transcript prefix alone for prompt caching.
  pi.on("context_with_system", async (event, ctx) => {
    if (ctx.sessionManager.getSessionFile() === undefined && !native.hasMemoryRuntime?.(ctx)) return;
    const binding = forContext(ctx);
    const allowed = new Set<string>();
    try {
      if (!binding) throw new Error("Native profile guard is not ready.");
      const { runtime } = binding;
      const fence = runtime.native?.profileSignal?.();
      const policy = await runtime.policy.effective(runtime.scope.agentId);
      binding.signal.throwIfAborted();
      if (!fence?.aborted) for (const name of piToolNamesFor(runtime.native?.visibleToolIds?.(policy) ?? runtime.tools.directToolsAllowedBy(policy))) allowed.add(name);
    } catch (error) {
      ctx.abort();
      notifyBlocked(ctx, error);
    }
    if (binding && live(binding)) {
      const active = pi.getActiveTools();
      const visible = active.filter(name => allowed.has(name));
      if (visible.length !== active.length) pi.setActiveTools(visible);
    }

    const disallowed = new Set<string>();
    for (const message of event.messages) {
      if (message.role !== "system") continue;
      for (const tool of message.toolsRemoved ?? []) disallowed.delete(tool.name);
      for (const tool of message.toolsAdded ?? []) if (!allowed.has(tool.name)) disallowed.add(tool.name);
    }
    if (!disallowed.size) return;
    return { messages: [...event.messages, { role: "system", content: "", timestamp: Date.now(),
      toolsRemoved: [...disallowed].map(name => ({ name })) }] };
  });

  native.onLifecycle({
    async ready(runtime, host) {
      host.signal.throwIfAborted();
      const preferences = runtime.native?.profiles;
      if (!preferences) throw new Error("Native profile metadata is unavailable.");
      const controller = new ToolProfilesController({ runtime, signal: host.signal,
        ...(options.portsFor ? { ports: options.portsFor(runtime) } : {}),
      });
      const binding: Binding = { runtime, controller, preferences, signal: host.signal, sessionId: host.binding.id,
        names: new Map([["ask", "Ask"], ["write", "Write"], ["minimal", "Minimal"]]), context: host.context, publishChanged: () => {} };
      current = binding;
      const subscribers = new Set<(notice: { readonly reason: "changed" }) => void>();
      binding.publishChanged = () => {
        if (!live(binding)) return;
        try { pi.events.emit(NATIVE_PROFILES_CHANGED, { reason: "changed" }); } catch { /* Observer only. */ }
        for (const notify of subscribers) {
          try { notify({ reason: "changed" }); } catch { /* Observer only. */ }
        }
      };
      const unsubscribe = pi.events.on(NATIVE_PROFILES_REQUEST, (value: unknown) => {
        const request = value as NativeProfilesRequest;
        if (!request || typeof request !== "object" || typeof request.reply !== "function" || !live(binding)) return;
        if (request.type === "subscribe") {
          subscribers.add(request.changed);
          request.reply(() => subscribers.delete(request.changed));
          return;
        }
        void (async () => {
          try {
            native.requireRuntime(binding.context);
            if (request.type === "list") {
              const selection = await serialize(binding, async () => {
                const profiles = await catalog(binding);
                const { selectedId, queuedId, blocked } = await state(binding);
                const { fallbackAsk } = await binding.preferences.pending();
                const capabilities = binding.runtime.tools.capabilities();
                return { selectedId, ...(queuedId ? { queuedId } : {}), ...(blocked ? { blocked } : {}), choices: profiles.map(profile => ({
                  id: profile.id, name: profile.name, selected: profile.id === selectedId,
                  description: profile.id === "ask" && fallbackAsk ? "Original read-only Ask is active; selecting Ask uses its saved tools." :
                    profileDescription(profile, capabilities),
                })) };
              });
              request.reply(selection);
            } else if (request.type === "set" && typeof request.id === "string") {
              const { selectedId, name, queuedId, queuedName } = await choose(binding, request.id);
              request.reply({ selectedId, name, ...(queuedId ? { queuedId } : {}), ...(queuedName ? { queuedName } : {}) });
            }
          } catch (error) { request.reply({ error: detail(error) }); }
        })();
      });
      try {
        await catalog(binding);
        render(binding, await state(binding));
      } catch (error) {
        binding.blocked = detail(error);
        if (host.context.hasUI) host.context.ui.setStatus("tool-profiles", "Blocked");
      }
      if (preferences.startupNotice && host.context.hasUI) host.context.ui.notify(preferences.startupNotice, binding.blocked ? "error" : "warning");
      return () => {
        unsubscribe(); subscribers.clear();
        if (current === binding) {
          current = undefined;
          if (binding.context.hasUI) binding.context.ui.setStatus("tool-profiles", undefined);
        }
      };
    },
  });
  pi.registerCommand("profile", {
    description: "Show or list profiles; switch by ID/name, create, duplicate, or reload for this native Pi session",
    async handler(args, ctx) {
      const input = args.trim();
      if (ctx.sessionManager.getSessionFile() === undefined && (!ctx.hasUI || (ctx.mode !== "tui" && ctx.mode !== "rpc"))) return;
      try { native.requireRuntime(ctx); }
      catch (error) {
        if (ctx.sessionManager.getSessionFile() !== undefined || !ctx.hasUI) throw error;
        ctx.ui.notify(detail(error), "error");
        return;
      }
      const binding = forContext(ctx);
      if (!binding) throw new Error("Native profile controller is not ready for this session");
      binding.context = ctx;
      try {
        if (!input && ctx.hasUI && ctx.mode === "tui") {
          if (binding.pickerOpen) return;
          binding.pickerOpen = true;
          try { await showProfilePicker(ctx, pickerPort(binding), binding.signal); }
          finally { delete binding.pickerOpen; }
          return;
        }
        let output: string;
        const id = profileSwitchAlias(input);
        if (id) {
          const selection = await choose(binding, id);
          output = selection.queuedName ? `${selection.queuedName} queued.` : selection.name;
        } else if (input === "reload") {
          output = await reload(binding);
        } else if (!input || ["show", "list", "ls"].includes(input) || /^(?:create|duplicate)(?:\s|$)/u.test(input)) {
          output = await serialize(binding, async () => {
            const result = await binding.controller.command(input);
            if (/^(create|duplicate)(\s|$)/u.test(input)) { await catalog(binding); await changed(binding); }
            return result;
          });
        } else {
          const selection = await chooseSelector(binding, input);
          output = selection.queuedName ? `${selection.queuedName} queued.` : selection.name;
        }
        if (live(binding)) ctx.ui.notify(output, "info");
      } catch (error) {
        if (!live(binding)) return;
        if (ctx.hasUI) ctx.ui.notify(detail(error), "error");
        if (!ctx.hasUI || error instanceof AggregateError) throw error;
      }
    },
  });
}
