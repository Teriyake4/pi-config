# Concrete workspace backend

## Composition API

First run `node native/build.mjs` using local compiler/Node headers. Constructors probe the
native backend and actual filesystem and abort with no unsafe fallback if unavailable.
See `native/README.md`; host composition must propagate this startup failure.

```ts
import { createWorkspaceServices } from "./core/workspace/service.ts";

const services = await createWorkspaceServices({
  projectDirectory,                         // existing canonical absolute trust boundary
  privateDirectory,                         // optional; defaults to projectDirectory/.harness
  policyResolver: (id) => policies.effective(id), // lazy injection avoids a dependency cycle
  revalidateAuthorization: (auth) => policies.revalidate(auth),
  authorizeOperation: (request, cancellation) => policies.authorize(request, cancellation),
  events,                                   // optional { publish(type, event) }
});
const { workspace, journal, blobs } = services;
// await services.close() after stopping/quiescing workers and outstanding workspace calls
```

`createWorkspaceServices(options): Promise<WorkspaceServices>` returns:

- `workspace: WorkspaceService`, implementing every frozen workspace method plus the
  coordinated `policyFor(agentId): Promise<PolicySnapshot>` addition.
- `journal: PublishJournal`, implementing pending/progress/recovery/applied metadata.
- `blobs: BlobStore` with public `put(Uint8Array | string): Promise<BlobReference>` and
  `get(BlobReference): Promise<Uint8Array>`; use this exact instance for sandbox file images.
- `privateDirectory: string` (resolved location).
- `git?: ManagedGitAdapter`: the default built-in private Git registration service. Exposes
  `listRegistrations(copyId?)`, `validate(id)` and explicit quiescent `cleanup`; absent when
  a custom legacy `gitAdapter` is injected. `services.close()` closes its store too.
- `publish(plan: PublishPlan): Promise<PublishTransaction>`: locked convenience orchestration
  of pending → apply → staged rebase/baseline commit. Returns the applied journal entry.
- `recover(agentId, journalId): Promise<PublishTransaction>`: explicit idempotent forward
  reconciliation, including durable reauthorization after equivalent-policy reinstall.
  Permission changes/conflicts remain pending; reopening alone never grants recovery.
- `recoveryDetails(agentId, journalId): Promise<readonly WorkspaceRecovery[]>`: actual
  retained versions (file/area/private operation directory and named `FileImage` blob refs).
- `close(): Promise<void>`: idempotently closes the metadata store. Quiesce clients first;
  this does not stop runners or cancel other services' filesystem operations.

Additional options (all optional):

- `revalidateAuthorization(auth): Promise<void>`: inject the concrete central policy service's
  `revalidate` method. Required whenever a proof is supplied; absence fails closed even for
  an allow rule. The original issued object is checked, not an `approvalId` or cloned fields.
- `authorizeOperation(request, cancellation?): Promise<AuthorizedOperation>`: optional central
  authorizer for a direct `readAllowedFile` call encountering prompt (e.g. attachment reads).
  It consumes one approval; the resulting proof is executed without a second prompt.
- `checkPermission(check): Promise<void>`: additional restriction only, after root/protection
  and effective/creation-ceiling checks. It cannot approve prompt or override deny.
  `check` contains `agentId`, `operation: read | list | write | publish`, `file`, `copyId`,
  `area: staged | publish`, `policy` and `decision: allow | prompt`.
  Background seeding/snapshots still exclude prompt-only paths rather than prompting.
- `onObserverError(error)`: reports event observer errors. Observer/reporter exceptions never
  change an already committed journal outcome.
- `blobs`: inject an existing `BlobStore`; otherwise blobs live at `<private>/blobs`.
- `maxFileBytes`: default 128 MiB; oversized permitted files fail capture rather than being
  silently edited incompletely. Also sets the default blob-store maximum.
- `lockTimeoutMs`: default 5000, shared-store/publish lock wait bound.
- `gitAdapter?: GitWorkspaceAdapter`: replaces the built-in adapter. Legacy
  `detect?(sourceDirectory)` plus `prepare({ sourceDirectory, stagedDirectory, copyId })`
  returning `void` remains compatible; new adapters may return `GitPreparation`. Setup
  must leave an empty, canonical, **metadata-free** stage. Custom hooks own their lifecycle.
- `gitProcess?: GitProcess` and `gitExecutable?: string`: trusted built-in process seam and
  absolute Git executable (default `/usr/bin/git`). The process seam is for scripted offline
  tests, not model commands; production defaults to `execFile` with fixed argv and fresh env.
- `resolveThreadTarget(request, policy)`: optional session-owned thread-target resolver;
  filesystem/command targets are resolved locally. Missing thread support fails closed.
- `fault({ point, journalId, file, index })`: controlled tests at `after-policy-reauthorization`
  (after durable authorization, before file mutations), `before-publish-write`,
  `after-publish-preflight`, `after-publish-exchange`, `after-publish-write`, `after-progress`,
  `before-stage-rebase`, `after-stage-preflight`, `after-stage-exchange`, `after-stage-rebase`.

## Policy, identity and copies

Create a root with `workspace.createRootCopy(agentId, approvedRoots, creationPolicy)`.
Creation policy must match the injected current policy revision at startup. Its persisted
snapshot is the **workspace capability ceiling**, returned by `workspace.policyFor` even
when the active profile changes. Supply the intended maximum workspace ceiling at bootstrap;
profiles cannot widen it. Current permissions are intersected with this captured ceiling.
The backend reuses `core/policy/rules.ts::ruleEffect`: most-specific prefix wins;
equally specific rules combine restrictively (deny beats prompt beats allow).

Approved roots need unique IDs, one workspace ID, distinct non-overlapping canonical absolute
directories inside `projectDirectory`, and stable publish-target IDs. Their staged and
publish paths remain distinct. File identities are `(workspaceId, rootId, POSIX relative
path)`; absolute paths, empty file names, `.`/`..`, NUL and backslashes are rejected.
Additional roots retain separate stage directories and publish destinations. Only
`resolveTarget` list/search operations additionally accept `""` for the mapped root and
canonical directory targets; file read/write/publish paths retain their strict validation.

Seed data is actual disk data, including dirty/untracked files and executable/permission
bits, never only Git HEAD. Symlinks/special files are excluded from source capture; hard
links are rejected. `.git`, `.harness`, `node_modules`, credential directories/files,
`.env*`, key material, temp replacements, and the configured private-store subtree are
excluded and unavailable through direct file APIs. This is a conservative filename filter,
not a guarantee that an innocently named file contains no secret. Stage-injected symlinks
or special files make reads/proposals/command mounts fail rather than being followed.

`createChildCopy(childId, snapshot, policy)` requires a broker-persisted snapshot. It creates
an independent copy and points publication at **parent staging**, not user files. Child
publication must use `child-merge`; both child and current parent permissions are checked.
Only the session supervisor can enforce ownership/depth/model lineage; this backend does
not replace those checks. Snapshots and copies survive reopening the metadata store.

## Blob/image construction for sandbox tools

```ts
const content = await blobs.put(bytes);
const image = {
  file, content,
  version: { kind: "file" as const, mode: 0o644,
    sha256: content.sha256, sizeBytes: content.sizeBytes },
};
await workspace.writeStaged(authorization, image, { signal });
// deletion: { file, version: { kind: "absent" }, content: null }
```

`authorization` must be the original central-policy-issued object, binding a staged-file
`write`, current policy revision, matching owned copy/file and fresh target fingerprint.
The broker revalidates it through the injected verifier and consumes its workspace execution
once (also across reopened handles in this process). It validates blob digest/length,
image bytes/mode against approved parameters and current permission before replacement.
Supported write parameters are sandbox `content`, edit `oldText`/`newText`, or backend
`{ sha256, mode? }` (`sha256: null` for deletion). Content/edit writes preserve the existing
mode, defaulting to 0644 only for new files. Backend digest writes may explicitly bind mode.

Sandbox/attachment calls:

```ts
await workspace.readAllowedFile(agentId, file, {
  maxBytes, copyId, signal, authorization, // exact read or per-file search proof
});
await workspace.listReadableFiles(agentId, copyId, { signal, authorization });
```

Read options also support `range: { startLine, endLine? }`; supplied proofs must bind the
same range and at least the requested byte budget (`maxBytes` defaults to 1 MiB in sandbox
requests). Preview, list, and search are bounded: preferred preview candidates are checked
exactly rather than searched, list/search output limits are capped at 1,000, search examines at most
10,000 files with 1 MiB per-file and 8 MiB aggregate source limits, and a normal read is capped at
1 MiB by the sandbox tool. Workspace file-size and live-command snapshot limits default to 128 MiB
where applicable. Packed Git refs are read lazily only when HEAD needs a ref absent as a loose
ref; the read has a fixed size limit and malformed/unsupported data fails closed. Read/list/write proofs are single-execution: replay, clones, forgery, changed
parameters, stale revisions, wrong copy/file/area and cross-operation use fail closed.
Post-tool central `revalidate` remains usable; workspace execution consumption is separate.

List proofs accept `list` or `search` and scope **metadata-only** traversal to their exact
root/path; the scope authorizes metadata checks, not content reads. Exact-file reads require their
own file-scoped authorization and remain byte/range bounded. List/search never authorize reading
child contents or crossing deny/deeper prompt boundaries. Pass a separately issued exact per-file
search proof to each search read. Sandbox must retain (not discard) its edit's separate read
authorization and pass it to that read. Without a supplied proof, listings/completion include only
allowed files and never prompt. On-demand Bash views and child reads likewise capture only sources
already allowed by both current policy and creation ceiling; allow-only reads do not queue approval.
List/read fingerprints use the same opaque inode-version token: device/inode, size, mode,
owner/group, link count and nanosecond modification/change times (not access time or policy
revision). Reads use metadata captured and stability-checked on the fd supplying their bytes,
never a later pathname stat. Same-size writes with restored mtime still change ctime; atomic
replacement changes inode identity. A token is neither a content digest nor a permission grant;
policy is rechecked independently. Listings remain metadata-only. Permission-only snapshots
do not include prompt files; callers must not assume they provide such metadata.

## Review, publication and recovery

`proposal` and `diffFromBase` use the same deterministic content/mode diff. UTF-8 text gets
individually selectable contiguous line hunks (CRLF/trailing-newline bytes preserved).
Binary changes and exact-content/mode rename pairs use whole-change selection. Renames
are paired add/delete display records, and both paths are preflighted. Large comparisons
fall back to one conservative hunk after a 2,000,000-cell LCS bound. Hunk selection changes
content only: even selecting every hunk preserves baseline/current mode. Draft metadata
remains in the proposal after hunk-only acceptance. The edit-review extension refuses
whole changes that would chmod an existing published file.

`preparePublish` rejects stale revisions, validates selections, merges selected changes
against current destinations, and preflights the remaining draft's rebase. Non-overlapping
editor/parent edits are retained; overlapping text or binary/type changes conflict.
`prepareUndo` reverse-merges exact journal before/after images into current content, also
preserving disjoint later changes. Modes are merged independently. Undo is not blind restore.
`journal.latestAppliedPublication` uses durable commit order for the current copy, excluding
staged rejection. It does not fall back to earlier transactions after an undo or guess
between legacy entries with unknown commit order.

`prepareReject` binds whole selected changes to the current staged proposal and records
its exact before/after staged images. The journal's replacements, evidence, and progress
are confined to staging for a rejection; its commit leaves the publication baseline and
user files alone. Like publication, a partially applied rejection requires explicit retry
through recovery. Committed child merges preserve descendant contributor IDs on affected
parent proposals without transferring ownership or bypassing a later parent review.

The convenience `publish` holds a coarse kernel `flock` across **all** targets using this
private store. The lower-level interfaces remain usable in the specified sequence:
`withPublishLock` → `recordPending` → `applyOrRecover` →
`commitAndUpdateReviewBaseline`. Nested internal calls reuse that lock; do not fork parallel
publish pipelines inside one outer lock action. Cross-process metadata mutations are locked
separately. All brokers writing the same approved targets must share this private store.

Root inode identities are persisted with copies. Native `openat` no-follow walks pin root
and parent descriptors for reads, listings, snapshots, seeding, identity resolution and
mutations. Enumeration retains directory descriptors across callbacks; body reads use the
same pinned parent, not a previously validated pathname. Renamed ancestors cannot redirect
reads or mutations into a symlink target. Source exclusions reuse
`core/policy/protected.ts::isProtectedPath` plus the dynamic private-store boundary.

Writes atomically exchange a private incoming file with the destination. Deletions atomically
move the destination into private quarantine. The actual displaced bytes/mode are compared
with the journal's expected image at that linearization point. On mismatch, the publisher
retains both versions, attempts restoration without discarding any later editor save, and
marks `recovery-required`. `recoveryDetails` exposes the retained snapshots; a stale planned
before-image is never reported as a verified successful replacement.

Native intents and verification receipts become visible only after full write/fsync plus
atomic rename. Durable operation IDs let recovery distinguish a committed exchange from an
unstarted attempt, including SIGKILL between exchange and progress/verification. Staged
rebases use the same mechanism. OS locks release on SIGKILL; reopening requires no manual
lock deletion. Genuine conflicts are not automatically republished.

Reopen, call `journal.listIncomplete(agentId)`, then explicitly `services.recover(agentId, journalId)`.
No incomplete transaction is applied automatically. Normal publication, lower-level apply and
baseline commit retain strict installed-revision checks; they never rebind a stale plan.

Pending journals now carry a backend-issued semantic policy receipt captured under the
original plan revision. It binds the agent/copy, all affected root mappings/inodes, creation
ceilings and full effective capabilities of the publisher and every parent staging target.
Canonical prefix decisions and sorted tools ignore incidental ordering. Darwin receipts mark
`darwin-exact-v1` and retain restrictive alias boundaries even when lexically redundant.
Revision pointers and profile labels are not permissions. Read/write scopes, tools,
command/network policy and identity/ceiling changes are not equivalent—even for an unselected file.

Only explicit `services.recover` can reauthorize an equivalent final profile after native
startup's deny fence rotates revisions. This publication-policy receipt recovery is distinct from
sparse-journal validation/reconciliation: missing or unsupported receipts are not synthesized. A
committed whole-file or hunk Keep is a completed review decision and may be undone through the
normal guarded Undo path. A pending unversioned sparse Keep is recoverable only if it is proven to
be metadata-only and its outgoing preimages and policy receipt remain intact; other legacy sparse
journals must be retained with native evidence for manual reconciliation. Recovery checks every
affected publish/staged path's current permissions, root/parent identities, baseline and
content/mode; native intents and actually displaced outgoing bytes distinguish prepared from
exchanged files. It then durably
appends `PublishTransaction.policyReauthorizations` before any remaining replacement or
baseline update. Each audit entry includes previous/new agent/copy revision bindings,
semantic/plan/preflight fingerprints, ID and timestamp. The original plan and operation IDs
remain unchanged. Every replacement (including after final preflight) and final baseline
commit rechecks the explicitly authorized revisions; a mid-recovery rotation stops progress
and requires another explicit recovery call. Completed progress and native evidence survive
SIGKILL before/after authorization, exchange and staged rebase.

An intact Darwin receipt without the rule-model marker can use only the original installed
policy revisions. Receipt-only recovery cannot reconstruct omitted alias restrictions, and
rotated revisions cannot reauthorize a legacy receipt. Missing or unsupported receipts fail
closed. Legacy entries without commit order are not guessed when more than one could be latest;
legacy/unknown receipts cannot be upgraded into authorization. Preserve the journal and retained
versions for manual reconciliation; retrying will not recreate missing evidence. Never delete,
rewrite, or hand-edit journal/native evidence to force recovery. General rollback is not provided:
recovery can abandon an untouched intent, including metadata-only checks, without undoing any file
edits. Final metadata atomically advances the review baseline and applied status; multi-file
filesystem publication itself is **not atomic**.

## Command scope and honest limits

`commandScope` returns staged mounts, guest cwd and a fixed `HOME/LANG/PATH` environment,
never host model credentials or Git/control metadata. It currently supports uniform
whole-root read/write or read-only policies; partial permission trees fail closed pending
safe mount projection. It validates the live staged tree before exposing a root. Actual
container/process/network enforcement belongs to the injected command backend; this module
never runs model commands in a host shell. Only the trusted Git adapter's fixed setup and
explicit-GC commands run in the broker. Sparse native command requests use an empty host-mount
list as an authorization-only anchor; the broker prepares a fresh bounded read-only image of
currently allowed project files. This is not a mount of the whole checkout.

For native live execution, the broker's effective `TMPDIR` is private per invocation and outside
the live checkout; temporary output is not project output. The command deadline covers backend
preparation and process execution, including waiting for supervised tracked teardown before the
backend reports completion. Expiry initiates teardown but does not guarantee teardown completes by
the deadline. The deadline excludes earlier authorization and memory-mode staging, and later delta
promotion, scratch deletion, and retention handling. Cancellation before Git/command dispatch can
abandon preparation; after handoff, the outcome may have changed and is not treated as undispatched.
This is cooperative deadline handling and tracked teardown, not hard synchronous cancellation,
kernel-enforced isolation, or automatic recovery of unconfirmed retained state.

## Built-in detached Git adapter

`core/workspace/git.ts` exports:

```ts
createGitWorkspaceAdapter({
  projectDirectory, privateDirectory, copiesDirectory,
  process?, executable?, timeoutMs?, lockTimeoutMs?, maxObjectBytes?, maxObjectFiles?,
}): Promise<ManagedGitAdapter>
```

The workspace constructor installs it by default at `<private>/git`, with staged roots under
`<private>/workspace/copies`. Root discovery checks `.git` markers at the source and its
ancestors, stopping at the project boundary. Plain folders and unborn HEADs use directory
copies without invoking Git. Malformed HEAD/refs, missing commit objects, unsafe pointers,
unsupported metadata and Git command failures are explicit errors, never a post-failure
fallback to directory mode.

New sparse live roots are qualified only on macOS under the native sparse binding. Startup
qualification checks the checkout marker, rejects a locked index and unsupported index types, and
binds `HEAD`/ref/commit; it does not capture or bind an index stamp. Explicit strict worktree
preparation separately captures and revalidates the index stamp. Sparse command dispatch uses an
empty host-mount list as its authorization-only anchor, then builds
a fresh bounded read-only image from currently allowed project files. Child snapshot capture is
on demand and bounded to 10,000 entries. Exact lookups enforce filesystem spelling and identity
component by component. Exact creation is supported on APFS and for portable ASCII names on HFS+;
unsupported or uncertain names fail closed. Linux sparse writable live views are not implemented;
Linux currently uses the dense writable path; sparse writable Linux is unsupported. Dense macOS
compatibility roots retain their saved read-only mirror.

The adapter reads only original HEAD/reference metadata and a no-follow snapshot of inert
loose/pack object files. `packed-refs` is opened and bounded-read only when the selected HEAD ref
is not available as a loose ref. It never opens the user's index or passes the user's Git directory
to a Git process. Original repository config, includes, hooks, credential helpers, attributes,
remotes, replacement refs and submodule configuration are not imported. Object alternates,
promisor/partial stores, reftables and Git metadata outside the project are rejected. Shallow
histories with missing objects fail object validation rather than fetching. The default full
object snapshot bound is 512 MiB/100,000 files; this is deliberately conservative, not an
incremental clone. Object storage is private and may include history beyond permitted files;
none of it is mounted or exposed to workers.

A fresh private bare repository is initialized with an empty template and sanitized config/
environment. `cat-file` and `fsck` check the selected commit/object snapshot. The broker runs
`worktree add --detach --no-checkout --lock` against that **private** repository, validates
its private admin directory and locked detached HEAD, and atomically parks the stage's `.git`
pointer in `<private>/git/registrations/<id>/git-pointer`. Only then may the workspace populate
permitted actual disk bytes and expose a copy. No checkout, user branch/ref/index update,
fetch, remote helper, submodule operation or model-supplied command is used. Real Git setup
writes **private broker metadata**. Tests that execute real Git use temporary fixtures.

`prepare({ sourceDirectory, stagedDirectory, copyId, baseRegistrationId? })` returns
`{ kind: "directory" }` or `{ kind: "git", registration }`. The optional base ID is the minimal
lineage addition needed for children whose parent stages intentionally contain no `.git`.
Children register separate locked detached worktrees in the same private repository and
still seed their saved parent snapshot; publication targets parent staging, never user files.
The workspace persists each root's registration ID and revalidates ready registrations on
copy access, including reopen. Registration validation runs no Git command.

The registration store durably records copy/stage identity, commit/object format, private
repository/admin paths, parent registration and setup/cleanup status. OS locks serialize
mutations across processes. A cooperating broker rolls back its exact intent if setup fails
or is cancelled before dispatching any Git process. Cancellation before dispatch is distinct from
cancellation after Git has been handed to the process port: afterward it cannot assume no Git state
changed, even if the caller timed out or the process result is uncertain. Interrupted/failed setup remains
`preparing` or `recovery-required`; restart never guesses whether to repeat Git mutations or
exposes that copy. An incomplete registration blocks further mutations/GC in its shared
private repository: a killed broker may have left a Git subprocess finishing its operation
though its OS lock was released. Quiescent broker recovery must resolve that uncertainty.

Cancellation before native group registration detaches unregistered child copy metadata. A
verified durable group is not rolled back. The broker records the empty stage and depot identities
before publication. It cannot reclaim an orphan without that evidence or remove a donor because a
receipt read failed. Directory seeding verifies the bytes and mode on the pinned file before and
after no-replace installation. Activation verifies seed file stamps synchronously at the metadata
exchange, after asynchronous preparation. Dense activation keeps its existing depth support;
sparse capture limits are unchanged.

Rollback moves an identity-verified stage into `native-operations/child-cleanup-<copyId>` and
keeps populated stages intact. A rename does not stop writes through already open editor
handles. No rollback unlinks staged files, walks descendants, or hashes stage contents. Only
verified empty directories are removed, from direct broker-private depot slots; `rmdir` rejects
a directory that gains content. Empty-stage cleanup can be retried after restart. A retained
`workspace.json` custody entry records the reason and the original stage and depot paths;
interrupted legacy cleanup can also leave entries sharing the depot name prefix. No automatic
reclamation of these quarantined files is provided. Retry through the trusted rollback port
with the same copy ID or expected parent copy.

Git stages with incomplete or ready registrations remain parked and unmounted even if seeding,
copy activation, or group commit fails. `copyId` identifies these stages for explicit recovery
or GC; ready registrations can be collected only through the quiescent GC path below.

`listRegistrations(copyId?)` returns detached records. `validate(id)` requires a ready,
consistent locked registration and no `.git` in its stage. Explicit destructive GC is:

```ts
await services.git!.cleanup(registrationId, {
  discardDraft: true,
  assertQuiescent, // trusted callback must stop all clients/descendants and prove mounts are gone
});
```

Only that GC path restores the parked pointer, unlocks the worktree and removes its stage.
There is no automatic cleanup on `close`; drafts survive restart. Failed/interrupted cleanup
blocks reuse and needs explicit broker reconciliation. Automated GC currently accepts ready
registrations only; incomplete setup is retained for inspection, not destructively guessed.
Private repositories/objects are retained after worktree removal because children may share
them; repository garbage collection remains separate.

Validation here uses a scripted process adapter and synthetic private filesystem references;
**no real `git init`, worktree command or Git metadata write was executed**. Live Git setup,
platform/version behavior and live cleanup remain unverified pending an explicitly permitted
integration run. Unsupported Git options/capabilities fail setup closed.

The store uses 0700 directories/0600 metadata and blobs; staged files retain ordinary mode
bits (000–777). Directory modes/timestamps/xattrs/ACLs, symlink editing, blob/copy garbage
collection and schema migration are not implemented. Copies created before persisted native
root identities fail closed for mutation; preserve their drafts and create an explicitly
approved new managed copy rather than silently adopting new identities. Full scans are used
rather than a filesystem watcher. Native support is required on macOS/Linux; unsupported
platforms, kernels, filesystems and cross-device exchanges fail closed. Keep private retention
inaccessible to workers. This storage layer is not a standalone command/network sandbox.
