import { OPERATION_KINDS } from "../policy/index.ts";
import type { PolicySnapshot, RootRule, ToolProfile } from "../policy/index.ts";
import type { ToolCapability, ToolRegistry } from "../tools/index.ts";

export const BUILTIN_IDS = ["write", "ask", "minimal"] as const;
export type BuiltinId = typeof BUILTIN_IDS[number];
export type BuiltinTools = Readonly<Partial<Record<BuiltinId, readonly string[]>>>;

export const MAX_SETTINGS_BYTES = 1024 * 1024;
const effects = ["allow", "prompt", "deny"] as const;
const operations = OPERATION_KINDS;
/** Preserve known capability intent across narrower runtimes; these IDs are never admitted by new profiles unless registered. */
const STORED_OPTIONAL_TOOL_IDS = ["subagents", "thread-read"] as const;
export const CODEMODE_ID = "codemode";
/**
 * Pi built-in extensions whose tools profiles manage, loaded as `builtin:<name>`. Pi's MCP extension is
 * NOT loaded as `builtin:mcp`: pi-config loads it through `core/pi/mcp-extension.ts`, whose exact file
 * path is the only other trusted managed provenance (see `piManagedTools`).
 */
export const PI_MANAGED_EXTENSIONS = ["builtin:codemode", "builtin:tool-search"] as const;
/**
 * Tool names Pi's built-in MCP/Code Mode/tool-search extensions can register. A matching name is only
 * stored intent: it grants nothing unless a live tool of that name has built-in provenance.
 */
export const isPiManagedToolName = (id: string): boolean => id === CODEMODE_ID || id === "tool_search" ||
  id === "list_mcp_resources" || id === "list_mcp_resource_templates" || id === "read_mcp_resource" || /^mcp__[A-Za-z0-9_]+$/u.test(id);
/** IDs of the removed pi-config MCP bridge. Accepted in stored profiles so they still load; they never match a tool. */
const isLegacyBridgeToolId = (id: string): boolean => /^mcp_[a-f0-9]{48}$/u.test(id);
/** Kept for callers that strip non-workspace IDs from child ceilings. */
export const isNativeProfileToolId = (id: string): boolean => isPiManagedToolName(id) || isLegacyBridgeToolId(id);
// Exact model tool names only; do not normalize a spelling into a different executable.
export const isExternalToolName = (name: string): boolean => /^[A-Za-z0-9_-]{1,64}$/u.test(name) && name === name.trim() && !Object.hasOwn(Object.prototype, name);
export function externalToolName(id: string): string | undefined {
  const name = /^ext:([a-f0-9]{48}):([A-Za-z0-9_-]{1,64})$/u.exec(id)?.[2];
  return name && id === id.trim() && isExternalToolName(name) ? name : undefined;
}

const kinds = ["read", "list", "search", "write", "command", "delegate", "other"];
const stableProfileId = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/u;

export class ProfileValidationError extends Error {
  constructor(field: string, reason: string) {
    super(`${field}: ${reason}`);
    this.name = "ProfileValidationError";
  }
}

export interface ProfileValidationContext {
  readonly registry: ToolRegistry;
  readonly rootIds: readonly string[];
  /** Live picker inventory, never a source of workspace capabilities. */
  externalToolIds?(): readonly string[];
}

export type ProfileDraft = Omit<ToolProfile, "schemaVersion" | "id">;

export function object(value: unknown, field: string, keys: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new ProfileValidationError(field, "expected an object");
  }
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) throw new ProfileValidationError(`${field}.${key}`, "unknown field");
  }
  return value as Record<string, unknown>;
}

function text(value: unknown, field: string, max = 128): string {
  if (typeof value !== "string" || !value || value !== value.trim() || value.length > max || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) {
    throw new ProfileValidationError(field, `expected nonempty trimmed text, at most ${max} characters, without controls`);
  }
  return value;
}

function oneOf<T extends string>(value: unknown, field: string, choices: readonly T[]): T {
  if (typeof value !== "string" || !choices.includes(value as T)) {
    throw new ProfileValidationError(field, `expected ${choices.join(" | ")}`);
  }
  return value as T;
}

function array(value: unknown, field: string, max = 1024): unknown[] {
  if (!Array.isArray(value) || value.length > max) throw new ProfileValidationError(field, `expected an array with at most ${max} entries`);
  return value;
}

/** Do not infer trust from a tool name or from Pi's active tool list. */
export function registeredCapabilities(registry: ToolRegistry): readonly ToolCapability[] {
  const seen = new Set<string>();
  return registry.capabilities().map((capability) => {
    const id = text(capability.id, "registry.id");
    if (seen.has(id)) throw new ProfileValidationError(`registry.${id}`, "duplicate tool");
    seen.add(id);
    oneOf(capability.kind, `registry.${id}.kind`, kinds);
    oneOf(capability.exposure, `registry.${id}.exposure`, ["direct", "indirect", "both"]);
    oneOf(capability.execution, `registry.${id}.execution`, ["policy-backed"]);
    const declared = array(capability.operations, `registry.${id}.operations`);
    // Pi built-in routes are selection-only; none can mint workspace proofs. The root registry only
    // reports them for live tools with built-in provenance and rejects local registrations of these names.
    if (isPiManagedToolName(id) && capability.kind === "other" && !declared.length &&
        capability.exposure === (id === CODEMODE_ID ? "direct" : "both")) return capability;
    if (!declared.length || new Set(declared).size !== declared.length) {
      throw new ProfileValidationError(`registry.${id}.operations`, "expected nonempty unique operations");
    }
    for (const operation of declared) oneOf(operation, `registry.${id}.operations`, operations);
    const actual = registry.requirePolicyBackedTool(id).capability;
    if (actual.id !== id || actual.execution !== "policy-backed" || actual.kind !== capability.kind ||
        actual.exposure !== capability.exposure || JSON.stringify(actual.operations) !== JSON.stringify(capability.operations)) {
      throw new ProfileValidationError(`registry.${id}`, "capability does not match the registered policy-backed tool");
    }
    return capability;
  });
}

function rules(value: unknown, field: string, roots: ReadonlySet<string>): readonly RootRule[] {
  const seen = new Set<string>();
  return Object.freeze(array(value, field).map((entry, index): RootRule => {
    const location = `${field}[${index}]`;
    const rule = object(entry, location, ["rootId", "relativePrefix", "effect"]);
    const rootId = text(rule.rootId, `${location}.rootId`);
    if (!roots.has(rootId)) throw new ProfileValidationError(`${location}.rootId`, `unknown workspace root ${rootId}`);
    const prefix = rule.relativePrefix;
    if (typeof prefix !== "string" || prefix.length > 4096 || /[\\\u0000-\u001f\u007f-\u009f]/u.test(prefix) ||
        (prefix !== "" && prefix.split("/").some((part) => !part || part === "." || part === ".."))) {
      throw new ProfileValidationError(`${location}.relativePrefix`, "expected a normalized relative POSIX prefix (empty means root)");
    }
    const key = JSON.stringify([rootId, prefix]);
    if (seen.has(key)) throw new ProfileValidationError(location, "duplicate/conflicting root prefix");
    seen.add(key);
    return Object.freeze({ rootId, relativePrefix: prefix, effect: oneOf(rule.effect, `${location}.effect`, effects) });
  }));
}

function validateToolIds(value: unknown, field: string, capabilities: readonly ToolCapability[], allowOptional: boolean, allowExternal = allowOptional): readonly string[] {
  const available = new Set(capabilities.map((capability) => capability.id));
  const tools = array(value, field).map((tool, index) => {
    const toolId = text(tool, `${field}[${index}]`);
    // Pi built-in MCP tools register only after their server connects, so their names stay valid intent.
    if (toolId.startsWith("ext:")) {
      if (allowExternal && externalToolName(toolId)) return toolId;
      throw new ProfileValidationError(`${field}[${index}]`, "invalid or unadmitted extension tool ID");
    }
    if (!available.has(toolId) && !isPiManagedToolName(toolId) &&
        !(allowOptional && (STORED_OPTIONAL_TOOL_IDS.some(id => id === toolId) || isLegacyBridgeToolId(toolId)))) {
      throw new ProfileValidationError(`${field}[${index}]`, `missing policy-backed tool ${toolId}`);
    }
    return toolId;
  });
  if (new Set(tools).size !== tools.length) throw new ProfileValidationError(field, "duplicate tool IDs");
  return Object.freeze(tools);
}

export function validateProfile(value: unknown, context: ProfileValidationContext, field = "profile", source?: "persisted" | "edit"): ToolProfile {
  const profile = object(value, field, ["schemaVersion", "id", "name", "tools", "read", "write", "command", "commandNetwork"]);
  if (profile.schemaVersion !== 1) throw new ProfileValidationError(`${field}.schemaVersion`, "expected 1");
  const id = text(profile.id, `${field}.id`);
  if (!stableProfileId.test(id)) throw new ProfileValidationError(`${field}.id`, "expected a stable lowercase identifier");
  const tools = validateToolIds(profile.tools, `${field}.tools`, registeredCapabilities(context.registry), source === "persisted", source !== undefined);
  const command = oneOf(profile.command, `${field}.command`, effects);
  const commandNetwork = oneOf(profile.commandNetwork, `${field}.commandNetwork`, ["off", "approved"]);
  if (command === "deny" && commandNetwork !== "off") throw new ProfileValidationError(`${field}.commandNetwork`, "must be off when commands are denied");
  const roots = new Set(context.rootIds);
  return Object.freeze({
    schemaVersion: 1, id, name: text(profile.name, `${field}.name`, 120), tools,
    read: rules(profile.read, `${field}.read`, roots),
    write: rules(profile.write, `${field}.write`, roots), command, commandNetwork,
  });
}

export function validateCustomProfiles(value: unknown, context: ProfileValidationContext, source?: "persisted"): readonly ToolProfile[] {
  const settings = object(value, "settings", ["schemaVersion", "profiles"]);
  if (settings.schemaVersion !== 1) throw new ProfileValidationError("settings.schemaVersion", "expected 1");
  const seen = new Set<string>(BUILTIN_IDS);
  return Object.freeze(array(settings.profiles, "settings.profiles").map((entry, index) => {
    const profile = validateProfile(entry, context, `settings.profiles[${index}]`, source);
    if (seen.has(profile.id)) throw new ProfileValidationError(`settings.profiles[${index}].id`, "duplicate or reserved built-in ID");
    seen.add(profile.id);
    return profile;
  }));
}

const readOperations = new Set(["read", "list", "search"]);

export function builtinEditableTools(_id: string, capabilities: readonly ToolCapability[]): readonly ToolCapability[] {
  return capabilities.filter(tool => tool.execution === "policy-backed");
}

export function validateBuiltinTools(value: unknown, context: ProfileValidationContext): BuiltinTools {
  const field = "settings.builtinTools";
  const entries = object(value, field, BUILTIN_IDS);
  const capabilities = registeredCapabilities(context.registry);
  const result: Partial<Record<BuiltinId, readonly string[]>> = {};
  for (const id of BUILTIN_IDS) {
    if (Object.hasOwn(entries, id)) {
      result[id] = validateToolIds(entries[id], `${field}.${id}`, capabilities, true);
    }
  }
  return Object.freeze(result);
}

/** Persist only selections the store already admitted or that are eligible at this edit. */
export function validateExternalToolEdit(tools: readonly string[], prior: readonly string[], context: ProfileValidationContext): void {
  const added = tools.filter(id => externalToolName(id) && !prior.includes(id));
  if (!added.length) return;
  const live = new Set(context.externalToolIds?.());
  if (added.some(id => !live.has(id))) throw new ProfileValidationError("draft.tools", "cannot add an unavailable extension tool");
}

export function validateExternalToolSelections(value: unknown, profileIds: readonly string[]): ReadonlyMap<string, readonly string[]> {
  const field = "settings.externalTools";
  return new Map(Object.entries(object(value, field, profileIds)).map(([profileId, ids]) => {
    const entry = `${field}.${profileId}`;
    const tools = validateToolIds(ids, entry, [], true);
    if (tools.some(id => !externalToolName(id))) throw new ProfileValidationError(entry, "expected extension tool IDs");
    return [profileId, tools];
  }));
}

/** The legacy alias takes a stable ID, never a display name. */
export function profileSwitchAlias(input: string): string | undefined {
  if (!/^switch(?:\s|$)/iu.test(input)) return undefined;
  const id = /^switch\s+(\S+)$/iu.exec(input)?.[1]?.toLowerCase();
  if (!id || !stableProfileId.test(id)) throw new Error("Usage: /profile switch <id>");
  return id;
}

export function resolveProfileSelector(profiles: readonly ToolProfile[], selector: string): ToolProfile {
  const key = selector.toLowerCase();
  const byId = profiles.find(profile => profile.id === selector) ?? profiles.find(profile => profile.id.toLowerCase() === key);
  if (byId) return byId;
  const matches = profiles.filter(profile => profile.name.toLowerCase() === key);
  if (matches.length > 1) throw new ProfileValidationError("profileId", `ambiguous profile ${selector}; use its ID from /profile list`);
  if (matches[0]) return matches[0];
  throw new ProfileValidationError("profileId", `unknown profile ${selector}; use /profile list for stable IDs`);
}

export function withBuiltinTools(profile: ToolProfile, tools: readonly string[], capabilities: readonly ToolCapability[], write: ToolProfile["write"]): ToolProfile {
  const selected = new Set(tools);
  const canWrite = capabilities.some(tool => selected.has(tool.id) && tool.operations.some(operation =>
    operation === "write" || operation === "publish" || (operation === "command" && profile.command !== "deny")));
  return Object.freeze({ ...profile, tools: Object.freeze([...tools]), write: Object.freeze(canWrite ? write.map(rule => Object.freeze({ ...rule })) : []) });
}

export function builtinProfiles(context: ProfileValidationContext, workspace: PolicySnapshot): readonly [ToolProfile, ToolProfile, ToolProfile] {
  const capabilities = registeredCapabilities(context.registry);
  const readIds = new Set(["read", "list", "search", "grep", "find", "ls"]);
  const ask = capabilities.filter(tool => readIds.has(tool.id) && readOperations.has(tool.kind) &&
    tool.operations.every(operation => readOperations.has(operation))).map(tool => tool.id).sort();
  const base = { schemaVersion: 1, read: workspace.read, write: [], command: "deny", commandNetwork: "off" };
  const write = validateProfile({ ...base, id: "write", name: "Write", tools: capabilities.map(tool => tool.id).filter(id => !isPiManagedToolName(id)).sort(), write: workspace.write,
    command: workspace.command, commandNetwork: workspace.commandNetwork }, context);
  return Object.freeze([
    withBuiltinTools(write, write.tools, capabilities, write.write),
    validateProfile({ ...base, id: "ask", name: "Ask", tools: ask }, context),
    // Read rules remain available to explicit user attachments, independently of callable tools.
    validateProfile({ ...base, id: "minimal", name: "Minimal", tools: [] }, context),
  ]);
}

export function originalAskProfile(context: ProfileValidationContext, workspace: PolicySnapshot): ToolProfile {
  return builtinProfiles(context, workspace)[1];
}

/** Filter broker policy input. Native third-party selection is resolved separately from policy. */
export function availableProfile(profile: ToolProfile, registry: ToolRegistry): ToolProfile {
  const available = new Set(registeredCapabilities(registry).map(tool => tool.id));
  // Pi built-in names stay as intent: the root ceiling admits them and every call re-checks provenance.
  return { ...profile, tools: profile.tools.filter(id => !externalToolName(id) && (available.has(id) || isPiManagedToolName(id))) };
}
