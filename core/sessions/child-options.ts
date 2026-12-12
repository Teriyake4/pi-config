import { ContractError } from "../errors.ts";

/**
 * Optional per-child launch options carried on `ChildTask` (flat) and persisted on
 * `AgentRecord.childOptions`. `name` is persisted separately as `AgentRecord.name`.
 *
 * Interop for runtime composition (prepareChild / prepared caches):
 * - `ChildPreparation.childOptions` holds the already-normalized, parent-attenuated options.
 * - When `isolation === "worktree"`, pass `{ requireDetachedGit: true }` as the fourth
 *   argument of `WorkspaceService.createChildCopy`. Without it the native/managed
 *   directory fallback is unchanged.
 * - `inheritContext`, `skills`, `maxTurns` and `maxContextTokens` are advisory launch
 *   inputs for the runner/context layer; they never grant tools, paths or policy.
 */
export interface ChildOptions {
  readonly inheritContext?: boolean;
  readonly skills?: readonly string[];
  readonly isolation?: "worktree";
  readonly maxTurns?: number;
  readonly maxContextTokens?: number;
}

export const CHILD_NAME_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
export const CHILD_NAME_MAX = 32;
export const RESERVED_CHILD_NAMES: readonly string[] = ["main"];
export const SKILL_PATTERN = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;
export const SKILL_NAME_MAX = 64;
export const SKILLS_MAX = 16;
export const MAX_TURNS_LIMIT = 1000;
export const MAX_CONTEXT_TOKENS_LIMIT = 4_000_000;
export const CHILD_OPTION_KEYS = ["inheritContext", "skills", "isolation", "maxTurns", "maxContextTokens"] as const;

/** Exact validation only: names are never case-folded or rewritten. */
export function validateChildName(value: unknown): string {
  if (typeof value !== "string" || value.length > CHILD_NAME_MAX || !CHILD_NAME_PATTERN.test(value)) {
    throw new ContractError(`Invalid child name; use a lowercase slug of at most ${CHILD_NAME_MAX} characters.`);
  }
  if (RESERVED_CHILD_NAMES.includes(value)) throw new ContractError(`Child name "${value}" is reserved.`);
  return value;
}

function boundedInteger(value: unknown, name: string, maximum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new ContractError(`Invalid ${name}; expected an integer from 1 to ${maximum}.`);
  }
  return value;
}

/** Normalize the option fields of a task-like object; returns undefined when none are set. */
export function normalizeChildOptions(input: { readonly [key: string]: unknown }): ChildOptions | undefined {
  const out: { -readonly [K in keyof ChildOptions]: ChildOptions[K] } = {};
  if (input.inheritContext !== undefined) {
    if (typeof input.inheritContext !== "boolean") throw new ContractError("Invalid inheritContext; expected a boolean.");
    out.inheritContext = input.inheritContext;
  }
  if (input.skills !== undefined) {
    const skills = input.skills;
    if (!Array.isArray(skills) || skills.length > SKILLS_MAX) throw new ContractError(`Invalid skills; expected at most ${SKILLS_MAX} names.`);
    for (const skill of skills) {
      if (typeof skill !== "string" || skill.length > SKILL_NAME_MAX || !SKILL_PATTERN.test(skill)) throw new ContractError("Invalid skill name; use an exact lowercase slug.");
    }
    if (new Set(skills).size !== skills.length) throw new ContractError("Duplicate skill name.");
    out.skills = [...skills as string[]];
  }
  if (input.isolation !== undefined) {
    if (input.isolation !== "worktree") throw new ContractError("Unsupported isolation; only \"worktree\" is supported.");
    out.isolation = "worktree";
  }
  if (input.maxTurns !== undefined) out.maxTurns = boundedInteger(input.maxTurns, "maxTurns", MAX_TURNS_LIMIT);
  if (input.maxContextTokens !== undefined) out.maxContextTokens = boundedInteger(input.maxContextTokens, "maxContextTokens", MAX_CONTEXT_TOKENS_LIMIT);
  return Object.keys(out).length ? out : undefined;
}

/** Validate a persisted record's options exactly (no unknown keys). */
export function validateStoredChildOptions(value: unknown): ChildOptions {
  if (value === null || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some((key) => !(CHILD_OPTION_KEYS as readonly string[]).includes(key))) throw new ContractError("Invalid child options.");
  const normalized = normalizeChildOptions(value as Record<string, unknown>);
  if (!normalized) throw new ContractError("Empty child options must be omitted.");
  return normalized;
}

/**
 * Parents never delegate new authority: a descendant inherits the parent's worktree
 * isolation and limit ceilings, and may only preload a subset of the parent's skills.
 */
export function attenuateChildOptions(parent: ChildOptions | undefined, requested: ChildOptions | undefined): ChildOptions | undefined {
  if (!parent) return requested;
  const out: { -readonly [K in keyof ChildOptions]: ChildOptions[K] } = { ...requested };
  if (parent.isolation === "worktree") out.isolation = "worktree";
  for (const key of ["maxTurns", "maxContextTokens"] as const) {
    const ceiling = parent[key];
    if (ceiling === undefined) continue;
    if (out[key] !== undefined && out[key]! > ceiling) throw new ContractError(`Child ${key} exceeds its parent's limit.`);
    out[key] ??= ceiling;
  }
  if (parent.skills && out.skills?.some((skill) => !parent.skills!.includes(skill))) {
    throw new ContractError("Child skills must be a subset of the parent's skills.");
  }
  return Object.keys(out).length ? out : undefined;
}
