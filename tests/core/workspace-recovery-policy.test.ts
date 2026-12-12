import assert from "node:assert/strict";
import test from "node:test";
import type { PolicySnapshot, RootRule } from "../../core/policy/index.ts";
import { ruleEffect } from "../../core/policy/rules.ts";
import { policyPermissions, publicationPoliciesMatch, publicationPolicyFingerprint, publicationRuleModel, type PublicationPolicyReceipt } from "../../core/workspace/recovery-policy.ts";
import { policy } from "./workspace-fixtures.ts";

const base = policy();
const rule = (relativePrefix: string, effect: RootRule["effect"]): RootRule => ({ rootId: "main", relativePrefix, effect });
const lexical = { ...base, read: [...base.read, rule("Reports", "deny"), rule("Reports/Private", "allow")],
  write: [...base.write, rule("Café", "prompt"), rule("Café/Open", "allow")] };
const withAliases = { ...lexical, read: [...lexical.read, rule("Reports/private", "deny")],
  write: [...lexical.write, rule("Café/open", "prompt")] };
const darwinOnly = { skip: publicationRuleModel !== "darwin-exact-v1" };

function receipt(active: PolicySnapshot, ceiling = base): PublicationPolicyReceipt {
  return { schemaVersion: 1, ...(publicationRuleModel ? { ruleModel: publicationRuleModel } : {}), scopes: [{
    agentId: active.agentId, copyId: "copy", policyRevision: active.revision,
    permissions: policyPermissions(active), ceiling: policyPermissions(ceiling), roots: [],
  }] };
}

test("Darwin receipts distinguish lexically redundant restrictive aliases in permissions and ceilings", darwinOnly, () => {
  assert.equal(ruleEffect(lexical.read, "main", "Reports/private"), "deny");
  assert.equal(ruleEffect(lexical.write, "main", "Café/open"), "prompt");
  assert.equal(ruleEffect(lexical.read, "main", "Reports/Private"), "allow");
  assert.equal(ruleEffect(lexical.write, "main", "Café/Open"), "allow");

  for (const operation of ["read", "write"] as const) {
    const restricted = { ...lexical, [operation]: withAliases[operation] };
    assert.ok(policyPermissions(restricted)[operation].some((boundary) => boundary.relativePrefix === withAliases[operation].at(-1)!.relativePrefix));
    assert.equal(publicationPoliciesMatch(receipt(restricted), receipt(lexical)), false);
    assert.equal(publicationPoliciesMatch(receipt(base, restricted), receipt(base, lexical)), false);
  }
  const equivalent = { ...withAliases, revision: "new-revision", toolIds: [...withAliases.toolIds].reverse(),
    read: [...withAliases.read, ...withAliases.read, rule("Reports/Private/allowed", "allow")].reverse() };
  assert.equal(publicationPoliciesMatch(receipt(withAliases), receipt(equivalent)), true);
});

test("legacy Darwin receipts match the lexical projection only at the original installed revisions", darwinOnly, () => {
  const { scopes, schemaVersion } = receipt(lexical, lexical);
  const legacy = { scopes, schemaVersion };
  const current = receipt(withAliases, withAliases);
  assert.equal(publicationPoliciesMatch(legacy, current), true);
  assert.equal(publicationPoliciesMatch(legacy, receipt({ ...withAliases, revision: "new-revision" }, withAliases)), false);
  assert.equal(publicationPoliciesMatch(legacy, receipt({ ...withAliases, command: "deny" }, withAliases)), false);
  assert.equal(publicationPoliciesMatch(legacy, receipt(withAliases, base)), false);
  assert.equal(publicationPoliciesMatch(legacy, { ...current, scopes: [{ ...current.scopes[0]!, copyId: "different-copy" }] }), false);
  assert.equal(publicationPoliciesMatch(legacy, legacy), false, "current Darwin policy must carry the alias-aware model");
  assert.equal(publicationPoliciesMatch({ ...legacy, ruleModel: null } as unknown as PublicationPolicyReceipt, current), false);
  assert.equal(publicationPoliciesMatch(current, legacy), false);
});

test("legacy Linux receipts still elide redundant boundaries and can match across revisions", { skip: publicationRuleModel !== undefined }, () => {
  const original = receipt(lexical, lexical);
  const current = receipt({ ...withAliases, revision: "new-revision" }, withAliases);
  assert.equal(publicationPolicyFingerprint(original), publicationPolicyFingerprint(current));
  assert.equal(publicationPoliciesMatch(original, current), true);
});
