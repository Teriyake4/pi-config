import type { PolicySnapshot, RootRule } from "../policy/index.ts";
import { ruleEffect, validatePolicy } from "../policy/rules.ts";
import type { RootMapping } from "./index.ts";
import { hash } from "./diff.ts";

export type PolicyPermissions = Pick<PolicySnapshot, "schemaVersion" | "agentId" | "toolIds" | "read" | "write" | "command" | "commandNetwork">;
export interface PublicationPolicyScope {
  readonly agentId: string;
  readonly copyId: string;
  readonly policyRevision: string;
  readonly permissions: PolicyPermissions;
  readonly ceiling: PolicyPermissions;
  readonly roots: readonly { readonly mapping: RootMapping; readonly identities: { readonly staged: { readonly dev: string; readonly ino: string }; readonly publish: { readonly dev: string; readonly ino: string } } }[];
}
export const publicationRuleModel = process.platform === "darwin" ? "darwin-exact-v1" : undefined;
export interface PublicationPolicyReceipt {
  readonly schemaVersion: 1;
  readonly ruleModel?: "darwin-exact-v1";
  readonly scopes: readonly PublicationPolicyScope[];
}

function normalizedRules(rules: readonly RootRule[], preserveAliasBoundaries: boolean): RootRule[] {
  const boundaries = [...new Map(rules.map(({ rootId, relativePrefix }) => [JSON.stringify([rootId, relativePrefix]), { rootId, relativePrefix }])).values()]
    .sort((a, b) => a.rootId < b.rootId ? -1 : a.rootId > b.rootId ? 1 : a.relativePrefix.length - b.relativePrefix.length || (a.relativePrefix < b.relativePrefix ? -1 : a.relativePrefix > b.relativePrefix ? 1 : 0));
  const result: RootRule[] = [];
  for (const boundary of boundaries) {
    const effect = ruleEffect(rules, boundary.rootId, boundary.relativePrefix);
    // At an explicit prefix this is the most restrictive of any duplicates. Keep
    // its exact spelling: lexical redundancy doesn't make the alias check redundant.
    const restrictsAliases = preserveAliasBoundaries && boundary.relativePrefix !== "" && effect !== "allow";
    if (restrictsAliases || effect !== ruleEffect(result, boundary.rootId, boundary.relativePrefix)) result.push({ ...boundary, effect });
  }
  return result;
}

/** Profile labels/revision pointers are not capabilities; all effective permissions are. */
export function policyPermissions(policy: PolicySnapshot): PolicyPermissions {
  validatePolicy(policy);
  const preserveAliases = publicationRuleModel !== undefined;
  return { schemaVersion: 1, agentId: policy.agentId, toolIds: [...policy.toolIds].sort(), read: normalizedRules(policy.read, preserveAliases),
    write: normalizedRules(policy.write, preserveAliases), command: policy.command, commandNetwork: policy.commandNetwork };
}
export function publicationPolicyFingerprint(receipt: PublicationPolicyReceipt): string {
  return hash({ schemaVersion: receipt.schemaVersion, ruleModel: receipt.ruleModel,
    scopes: receipt.scopes.map(({ policyRevision: _revision, ...scope }) => scope) });
}

/** For a legacy Darwin receipt, `current` must be resolved from installed policy, never from the receipt. */
export function publicationPoliciesMatch(original: PublicationPolicyReceipt, current: PublicationPolicyReceipt): boolean {
  if (current.ruleModel !== publicationRuleModel) return false;
  if (original.ruleModel === current.ruleModel) return publicationPolicyFingerprint(original) === publicationPolicyFingerprint(current);
  if (original.ruleModel !== undefined || current.ruleModel !== "darwin-exact-v1") return false;
  // A legacy receipt may have discarded alias restrictions. Compare its old
  // fingerprint only while the original installed revisions provide the full rules.
  if (hash(publicationPolicyRevisions(original)) !== hash(publicationPolicyRevisions(current))) return false;
  const lexical = (policy: PolicyPermissions): PolicyPermissions => ({ ...policy, read: normalizedRules(policy.read, false), write: normalizedRules(policy.write, false) });
  return publicationPolicyFingerprint(original) === publicationPolicyFingerprint({ schemaVersion: current.schemaVersion,
    scopes: current.scopes.map((scope) => ({ ...scope, permissions: lexical(scope.permissions), ceiling: lexical(scope.ceiling) })) });
}
export function publicationPolicyRevisions(receipt: PublicationPolicyReceipt) {
  return receipt.scopes.map(({ agentId, copyId, policyRevision }) => ({ agentId, copyId, revision: policyRevision }));
}
