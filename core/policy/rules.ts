import { ContractError } from "../errors.ts";
import type { PolicySnapshot, RootRule, ToolProfile } from "./index.ts";
import { fingerprintJson } from "./bindings.ts";
import { nonempty, object } from "../sessions/metadata.ts";
import { isProtectedPath } from "./protected.ts";
import type { SandboxSettings } from "./deny-list.ts";

type Effect = RootRule["effect"];
const severity: Record<Effect, number> = { allow: 0, prompt: 1, deny: 2 };

export function validRelativePath(path: string): boolean {
  return !path.includes("\\") && !/[\u0000-\u001f]/u.test(path) && !path.startsWith("/") &&
    (path === "" || path.split("/").every((part) => part !== "" && part !== "." && part !== ".."));
}

export function validateRules(value: unknown): asserts value is readonly RootRule[] {
  if (!Array.isArray(value) || value.some((rule: unknown) => !object(rule) || !nonempty(rule.rootId) || typeof rule.relativePrefix !== "string" ||
    !validRelativePath(rule.relativePrefix) || !["allow", "prompt", "deny"].includes(String(rule.effect)))) {
    throw new ContractError("Invalid policy root rules.");
  }
}

export function validatePolicy(value: unknown): asserts value is PolicySnapshot {
  if (!object(value) || value.schemaVersion !== 1 || !nonempty(value.agentId) || !nonempty(value.revision) || !nonempty(value.profileId) ||
    !Array.isArray(value.toolIds) || value.toolIds.some((id: unknown) => !nonempty(id)) || new Set(value.toolIds).size !== value.toolIds.length ||
    !["allow", "prompt", "deny"].includes(String(value.command)) || !["off", "approved"].includes(String(value.commandNetwork)) ||
    (value.parentCeilingRevision !== undefined && !nonempty(value.parentCeilingRevision))) throw new ContractError("Invalid policy snapshot.");
  validateRules(value.read);
  validateRules(value.write);
}

export function validateProfile(value: ToolProfile): void {
  if (value.schemaVersion !== 1 || !nonempty(value.id) || !nonempty(value.name)) throw new ContractError("Invalid tool profile.");
  validatePolicy({ ...value, agentId: "validation", revision: "validation", profileId: value.id, toolIds: value.tools });
}

/** Most-specific prefix wins; equally specific rules combine restrictively. Missing scope denies. */
export function ruleEffect(rules: readonly RootRule[], rootId: string, path: string): Effect {
  let length = -1;
  let effect: Effect = "deny";
  for (const rule of rules) {
    if (rule.rootId !== rootId || !(rule.relativePrefix === "" || path === rule.relativePrefix || path.startsWith(`${rule.relativePrefix}/`))) continue;
    if (rule.relativePrefix.length > length) { length = rule.relativePrefix.length; effect = rule.effect; }
    else if (rule.relativePrefix.length === length) effect = restrict(effect, rule.effect);
  }
  return effect;
}

export function restrict(...effects: readonly Effect[]): Effect {
  return effects.reduce((result, next) => severity[next] > severity[result] ? next : result, "allow");
}

/** Prefix boundaries form a finite partition, so this preserves deny/prompt exceptions exactly. */
export function intersectRules(...sets: readonly (readonly RootRule[])[]): RootRule[] {
  const boundaries = new Map<string, { rootId: string; relativePrefix: string }>();
  for (const rules of sets) for (const { rootId, relativePrefix } of rules) {
    boundaries.set(JSON.stringify([rootId, relativePrefix]), { rootId, relativePrefix });
  }
  return [...boundaries.values()].sort((a, b) => a.rootId.localeCompare(b.rootId) || a.relativePrefix.localeCompare(b.relativePrefix))
    .map(({ rootId, relativePrefix }) => ({ rootId, relativePrefix, effect: restrict(...sets.map((rules) => ruleEffect(rules, rootId, relativePrefix))) }));
}

export function isPolicyAttenuated(candidate: PolicySnapshot, ceiling: PolicySnapshot): boolean {
  validatePolicy(candidate);
  validatePolicy(ceiling);
  if (candidate.toolIds.some((id) => !ceiling.toolIds.includes(id)) || restrict(candidate.command, ceiling.command) !== candidate.command ||
    (candidate.commandNetwork === "approved" && ceiling.commandNetwork !== "approved")) return false;
  for (const key of ["read", "write"] as const) {
    const scopes = [...candidate[key], ...ceiling[key]];
    for (const rule of scopes) if (restrict(ruleEffect(candidate[key], rule.rootId, rule.relativePrefix), ruleEffect(ceiling[key], rule.rootId, rule.relativePrefix)) !==
      ruleEffect(candidate[key], rule.rootId, rule.relativePrefix)) return false;
  }
  return true;
}

export function samePolicy(a: PolicySnapshot, b: PolicySnapshot): boolean { return fingerprintJson(a) === fingerprintJson(b); }

export function protectedPath(path: string, extra: readonly string[] = [], settings?: SandboxSettings): boolean {
  if (isProtectedPath(path, settings)) return true;
  const names = new Set(extra.map((name) => name.toLowerCase()));
  return path.replaceAll("\\", "/").split("/").some((part) => names.has(part.toLowerCase()));
}
