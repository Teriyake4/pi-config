# Central policy backend

Import `createPolicyService` from `core/policy/service.ts`. The frozen policy contracts and
`bindings.ts` are unchanged. There is no extension dependency or implicit global instance.

## Constructor

`createPolicyService(options: PolicyServiceOptions): ConcretePolicyService` is synchronous.
The broker must construct **one instance** and route all workers/tools through it.

Required options:

- `store: TransactionalStore<JsonObject>`: the **same store object/document** used by
  `createApprovalService` / `createSessionServices`. Namespaces `policies`, `approvals`, and
  `sessions` coexist; unrelated document keys are preserved.
- `approvals: ApprovalAuthority`: returned by the session backend, not a client-supplied grant
  matcher or an arbitrary `ApprovalService` implementation.
- `resolveTarget(request, snapshot): Promise<ResolvedTarget>`: inject
  `workspace.resolveTarget`. It must validate agent/copy/workspace/root ownership, canonical
  paths, symlinks and destination versions. Its fingerprint must include **all** identity and
  version information relevant to execution, not just a lexical filename.

Optional options:

- `workspacePolicyFor(agentId): Promise<PolicySnapshot>`: a trusted, profile-independent
  workspace ceiling. When configured, this replaces the `resolve()` caller's workspace hint.
  Otherwise callers must supply that actual ceiling themselves. **Never use the selected
  effective policy as the permanent workspace ceiling**: Minimal → Write must be able to
  restore capabilities permitted by the workspace and inherited ceiling. The workspace
  owner provides `WorkspaceService.policyFor`; for initial bootstrap before a copy exists,
  use the explicitly approved root policy rather than a missing-copy lookup.
- `canReadThread(request, snapshot): Promise<PolicyDecision>`: trusted receiving/source
  ownership and visibility check; missing callback denies thread operations. Do not call
  `policy.authorize` recursively from this callback.
- `protectedNames: readonly string[]`: additional protected **path component names**, e.g.
  the basename of a custom private store. Names are case-insensitive. Built-in protection
  covers `.git`, `.harness`, common credential directories/files, `.env*`, and private keys
  in resource-relative identities and canonical destinations. A private store is also the
  backing location for legitimate staged resources: only its exact
  `<private>/workspace/copies/<copy>/<root>/<relative-resource>` prefix is exempt, after
  re-resolving through the injected trusted workspace and comparing the complete target.
  Staged files/command cwd must match the requested copy ID and relative identity. Child
  publication may target its parent's staged copy only when that exact publish mapping is
  confirmed by the resolver. Metadata, credentials, traversal, mismatched copies and forged
  publish destinations remain denied; this is not a blanket private-directory allowlist.
  This extra deny layer does not replace excluding private storage from resource identities,
  staging contents, mounts and completions in the workspace backend.
- `onInstalled(snapshot): Promise<void>`: after the authority commit, synchronize known-agent
  metadata via `sessions.setProfile(id, profileId, revision)`. A child/root may be installed
  **before registration**, so skip this hook for unregistered IDs. Do not call another
  mutating policy method from the hook: the policy broker lock is non-reentrant.
- `events: EventChannel<HarnessEvents>`, `onObserverError(error)`: optional live events and
  observer error reporting. Configure the error reporter when configuring events.

## Operations and guarantees

1. `resolve({ agentId, selected, workspace, parentCeiling? })` validates and intersects tools,
   read/write prefixes, command approval severity and networking. Missing filesystem scope
   denies. It persists a fresh revisioned candidate, **without activating it**.
2. `install(agentId, candidate)` only accepts an unmodified candidate from `resolve()` based
   on the current installed revision. Forged, reused and stale candidates fail. The policy
   commit precedes approval invalidation, metadata hook and `policy.changed` publication.
   An installation/hook error after the commit is **not a rollback**; re-read state and stop
   affected dispatch until host synchronization succeeds.
3. The first installed inherited ceiling is durable. Future resolutions intersect it even if
   callers omit it or supply a broader parent. Tightening an inherited ceiling cannot later
   be undone by switching profiles. Root policy changes may restore workspace-permitted
   authority; selecting a profile never edits the workspace ceiling.
4. `evaluate` checks agent/target matching, tool membership, protected names and target kind/
   staging-vs-publication boundaries. Command and command-network operations are separate;
   networking additionally requires `commandNetwork: "approved"`. The command backend must
   independently enforce mounts/environment/isolation and must never accept host-shell
   fallbacks. Unknown tools are denied; registry ownership/operation declarations remain the
   dispatcher's responsibility.
5. `authorize(request, { signal? })` resolves/evaluates, persists a prompt through approvals
   when necessary, then re-resolves and re-evaluates. Grant consumption checks the currently
   installed policy **inside the same metadata transaction** that burns the single-use
   grant. A changed request, tool, arguments, canonical target, policy revision, fabricated
   grant or consumed grant fails. Cancellation is checked before and after consumption;
   failed/cancelled authorizations cancel any still-unused grant. No lock is held while
   waiting for a user decision, so blocking parents cannot block child approval routing.
6. `effective` returns detached installed snapshots; absence is an error. Authorized operations
   are recursively frozen. Concrete `revalidate(authorization)` accepts only an object issued
   by that broker instance, then rechecks its current revision and canonical target. Generic
   consumers may use contract-level effective/resolve/evaluate checks instead. DTOs crossing
   worker IPC are **not cryptographic authorization tokens**: the broker must authorize the
   caller and reconstruct/re-authorize operations at its trusted boundary.

## Shared protected resources

```ts
import { isProtectedPath } from "../policy/protected.ts";
// isProtectedPath(path: string): boolean
```

This pure, case-insensitive predicate recognizes components and known credential locations
at any depth with POSIX or Windows separators. `rules.ts`'s `protectedPath(path, extraNames?)`
reuses it and adds explicitly configured private-store component names. The policy index and
bindings contracts are unchanged.

The shared rules cover existing Git/harness/dependency exclusions, SSH/AWS/GPG/Kubernetes
credentials, environment/auth/credential files, private keys and `.pem/.key/.p12/.pfx`
containers (including common backups). Path-specific rules include `.docker/config.json`,
Azure token caches, gcloud/gh/rclone/age/pip credential configuration and home keyrings.
Ordinary source names such as `credentials.ts`, `auth.ts`, `key.ts`, `.gitignore`, and unrelated
`config.json`, `.docker/daemon.json` or `.azure/config` remain readable. Credential filename
formats are explicit rather than an indiscriminate `credentials.*` source-file ban.

Workspace callers must check resource-relative identities **and canonical original
source/publish paths** before staging, reads, listing/completion, attachments and mounts.
Checking only relative names loses context when an approved root is itself `.docker` or
another credential directory. This is a lexical exclusion predicate, not canonicalization,
symlink containment, filesystem access, or secret-content scanning.

Do not blindly classify an entire absolute private staging backing path as a user resource:
strip only a broker-verified copy root and retain resource-relative credential checks. The
central evaluator separately confirms its narrow `.harness`, `.harness-native`,
`.harness-native-probe` or configured private-store copy prefix with trusted re-resolution;
it does not exempt arbitrary private files or publish destinations. No workspace/feature
implementation is changed by this policy module; each owner must import this exact helper.

## Approval descriptions

`authorize` uses `describeApprovalRequest` from `core/policy/description.ts` to persist a
reviewable `PendingApproval.description`, not just the generic policy reason. It includes
operation, requesting agent, tool, target/copy identity, parameters, requested network mode,
command mounts/cwd, policy revision, canonical paths and the exact approval binding.

All environment/header **values** are redacted (including innocently named custom variables),
as are structured password/token/API-key/credential fields. Variable names and mount modes
remain visible. The full unredacted parameters still determine the operation fingerprint;
redaction never relaxes matching. Commands remain intact for inspection, with JSON escaping
and terminal/bidi controls displayed as escapes. Do not inline credentials in a command:
commands are deliberately visible to the approving user and persisted in private metadata.
This is structured-field redaction, not a general secret detector for arbitrary text.
Descriptions are not silently truncated here; host presentation must permit inspection of
the complete request and must not treat a truncated preview as the complete approval scope.
Descriptions are display-only; actor authorization and durable binding/consumption remain
mandatory, and parsed description text is never authority.

`core/policy/rules.ts` exports `ruleEffect`, `intersectRules`, `isPolicyAttenuated`,
`validatePolicy` and path/profile helpers. A prefix matches an exact path or descendants on
component boundaries. **Most-specific prefix wins**; equal-specificity effects combine as
`deny > prompt > allow`; absent matches deny. Intersections preserve this finite prefix
partition, including nested exceptions. Workspace enforcement must use these same semantics
or delegate to central policy; a second "deny any matching ancestor" evaluator is not equivalent.

## Composition sketch

The host may create the primitives separately to resolve bootstrap dependencies:

```ts
import { openMetadataStore, createApprovalService, createSessionSupervisor } from "../sessions/service.ts";
import { createPolicyService } from "./service.ts";

// Open once. Callback closures defer dependency access until after construction.
const store = await openMetadataStore({ projectDirectory, privateStoreDirectory });
const approvals = createApprovalService({
  store,
  authorizeActor: authorizeInteractiveActor,
  currentPolicyRevision: async (id) => (await policy.effective(id)).revision,
});
const policy = createPolicyService({
  store, approvals,
  resolveTarget: (request, snapshot) => workspace.resolveTarget(request, snapshot),
  // workspacePolicyFor: use the true approved ceiling, with explicit bootstrap handling.
  canReadThread: authorizeThreadPair,
});
const sessions = createSessionSupervisor({
  store, policyFor: (id) => policy.effective(id), prepareChild,
  cancelApprovals: (id) => approvals.cancelPendingFor(id),
});
await approvals.recoverAfterRestart();
await sessions.recoverAfterRestart();
```

The callbacks/resources in this sketch are host ports, not supplied implementations. See
`core/sessions/BACKEND.md` for their exact shapes and the integrated factory.

## Limits

Metadata persistence uses the shared atomic-JSON store when no injected store is supplied
through the session factory. It is not a filesystem or subprocess sandbox. Revalidation and
filesystem replacement are not one atomic operation; workspace checks immediately before
replacement and its publication journal are still required. Parent ceilings are inherited
bounds, not automatic recursive revocation: host policy changes must explicitly refresh
already-installed descendant policies when live subtree-wide revocation is desired. Broker
ownership/authenticated IPC, actual execution, Pi transcript projection and UI are host work.
There is no policy-history GC/schema migration yet; corrupt/unknown metadata fails closed.
