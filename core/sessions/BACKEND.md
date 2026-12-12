# Session, approval and transcript backends

Import concrete factories from `core/sessions/service.ts`. No module imports extensions or
launches Pi. Two explicitly requested contract additions are in `core/sessions/index.ts`:

```ts
setProfile(agentId, profileId, policyRevision): Promise<void>;
bindChildResources(agentId, {
  workingCopyId, policyRevision, session?: { id, file },
}): Promise<void>;
```

`createRun(agentId, options?: { notifyParent?: boolean })` reserves a run in **starting**
state. Pass `{ notifyParent: mode === "async" }` for each spawn/follow-up/resume whose routing
must survive interruption or restart, independently of the original group mode. The optional
argument is backward compatible. The host/runner must call
`setStatus(agentId, "running")` when execution starts. This permits binding a just-created
workspace copy during the first reserved run, before execution. In particular, subagent code
that allocates a run before `createChildCopy` can still bind its actual copy ID safely.

## Integrated constructor

`await createSessionServices(options: SessionServicesOptions)` returns:

```ts
{
  store: TransactionalStore<JsonObject>,
  sessions: ConcreteSessionSupervisor,
  approvals: ApprovalAuthority,
  transcripts: TranscriptIndex,
  recovered: readonly AgentRecord[],
  close(): Promise<void>,
}
```

Required dependency ports:

- `policyFor(agentId): Promise<PolicySnapshot>`: the **installed central effective policy**,
  normally `id => policy.effective(id)`. This supervisor dependency is distinct from
  `WorkspaceService.policyFor`, which supplies the **workspace capability ceiling**.
- `currentPolicyRevision(agentId): Promise<PolicyRevision>`: normally
  `async id => (await policy.effective(id)).revision`.
- `authorizeActor(actorId, approval: PendingApproval): Promise<boolean>`: trusted actor
  authorization; do not trust an actor string supplied by an unauthenticated worker. A normal
  root UI implementation verifies that actor is the authenticated interactive root and that
  the requesting agent belongs to that root's persisted tree. Matching an approval binding
  alone is not actor authorization.
- `prepareChild(input: ChildPreparation): Promise<ChildResources>`:

  ```ts
  interface ChildPreparation {
    id: AgentId;
    parent: AgentRecord;
    task: ChildTask;
    level: 2 | 3;
    ceiling: PolicySnapshot;
  }
  interface ChildResources {
    workingCopyId: WorkingCopyId;
    session: SessionReference;
    policy: PolicySnapshot;
  }
  ```

  IDs are broker-generated before the callback. Sibling callbacks run concurrently. The
  host resolves/installs the child's selected policy against its workspace and inherited
  ceiling, allocates independent copy/session references, and returns them. The selected
  profile ID must equal `task.profileId ?? parent.profileId`; policy must already be installed,
  reference the supplied ceiling revision, and attenuate **all** its capabilities. Allocation
  may return predicted independent copy/session references, then bind an actual copy before
  first execution. Pi session creation/content projection and filesystem copy ownership are
  host/workspace responsibilities; strings in session metadata do not create those resources.
- `transcript: { source: TranscriptSource, canRead(receivingId, sourceId): Promise<boolean> }`:
  trusted Pi projection and a receiving/source authorization callback. There is no default
  permissive transcript implementation.

Persistence options (choose one):

- `store: TransactionalStore<JsonObject>`: inject the broker's shared store. It remains
  caller-owned and is **not closed** by this factory.
- `projectDirectory: string` (absolute), optionally `privateStoreDirectory: string`: open
  `session-policy.json` using `core/store/atomic-json.ts`. Directory defaults to
  `projectDirectory/.harness`; a configured directory resolves inside the project. The store
  backend enforces private modes, symlink/non-Git containment, serialized revisioned
  transactions, write/fsync/rename and directory fsync. Tests use project `.test-tmp/` only.

Optional ports:

- `discardChild(input, resources): Promise<void>`: clean successfully returned preparations
  if registration fails. A callback that fails before returning resources must clean its own
  partial allocations. After an uncertain metadata commit, the supervisor checks persisted
  group state and never discards possibly registered resources. Host reconciliation/GC is
  still needed for abandoned allocations and broker crashes between allocation and commit.
- `events: EventChannel<HarnessEvents>`, `onObserverError(error)`: live post-commit events;
  configure an error reporter when supplying an event channel. Views rehydrate from queries.
- `now(): string`: clock injection; defaults to ISO timestamps.
- `recoverOnOpen: boolean`: defaults to `true`. The factory validates/initializes both metadata
  namespaces, cancels recovered pending/unused approvals, and marks previously active agents
  interrupted. `recovered` contains the changed records. Set false only when the **one broker**
  performs recovery explicitly after completing its dependency graph, not for each child.

Construct central policy using the returned `{ store, approvals }`. Deferred callback closures
can reference that policy after it has been assigned. Recovery does not call `policyFor`, so
startup can recover persisted session metadata before constructing policy. Do not perform
normal calls until all callbacks are wired.

`close()` cancels pending/unused approvals and closes only a factory-owned store. Concurrent
close calls share the same completion. The host first stops runners/commands and records their
outcomes; this factory does not terminate processes. Do not use services after closing.

## Separate primitives

For an existing composition root, all these synchronous factories are also exported:

- `createApprovalService(options: ApprovalOptions): ApprovalAuthority`: required `store`,
  `authorizeActor`, `currentPolicyRevision`; optional events/error reporter/clock.
- `createSessionSupervisor(options: SupervisorOptions): ConcreteSessionSupervisor`: required
  `store`, `policyFor`, `prepareChild`; optional `discardChild`, events/error reporter/clock,
  `cancelApprovals(agentId): Promise<void>`. **Wire cancellation** to
  `approvals.cancelPendingFor` when composing primitives separately. It is automatic in the
  integrated factory. Invoke approval and session `recoverAfterRestart()` once at startup.
- `createTranscriptIndex(options: TranscriptOptions): TranscriptIndex`: `source` and `canRead`.
- `await openMetadataStore(options: MetadataOptions): TransactionalStore<JsonObject>`: the
  same persistence selection above. Call `store.close()` when opening it directly.

`ConcreteSessionSupervisor` adds `updatePolicy(agentId, policy)` as a checked convenience
around `setProfile`. Neither method installs a policy or grants authority: ID/profile/revision
must match the installed central policy, and child policy must respect its persisted ceiling.

## Durable session semantics

- Roots are level one, parentless, reference an installed policy, and cannot register an
  arbitrary active run. Copy IDs, session IDs and session files must be globally distinct
  across registered agents. Re-registering identical root metadata is idempotent; overwriting
  an existing root's metadata is rejected.
- `registerGroup` persists the entire group, ordered child IDs, records and inherited ceilings
  together, or none of those metadata changes. Same-parent registration is serialized;
  siblings prepare concurrently. Level-three spawning, malformed tasks and wider child
  policies fail. Prepared independent resources are not a cross-store atomic transaction.
- `parentPermissionCeiling` intersects the original persisted ceiling with the current parent's
  installed authority. Later parent widening cannot erase the original bound. This query does
  not by itself reinstall already-active children after parent revocation.
- `bindChildResources` applies only to children, never alters parent/level/workspace ownership,
  requires the installed attenuated policy revision, and rejects any resource shared with a
  registered root/sibling. It can run before the first reserved run, or during its `starting`
  phase. Once first execution is marked running, or any run has settled, rebinding is rejected.
  Optional `session` preserves the existing reference if absent. The host must verify the
  actual workspace copy belongs to the child and matches its recorded workspace; actual
  copy lookup/ownership is not inferable from an opaque string alone.
- `createRun` rejects concurrent/overlapping runs and durably stores an explicitly supplied
  `notifyParent` flag before execution. `recordOutcome` verifies run ownership, active run
  identity, proposal copy ownership and any explicitly reserved notification routing, then
  settles once. Repeating the exact outcome and notification flag is idempotent; conflicting
  duplicate outcomes or a different explicitly reserved routing flag are rejected. Legacy
  one-argument calls can still choose notification routing at `recordOutcome` time.
  Use `recordOutcome`/`recordInterruption` rather than `setStatus` to finish an active run.
- Async notification uses stable `result:<runId>` delivery IDs. Repeated `pendingResults`
  queries return the same undelivered records, including after restart. `acknowledgeDelivery`
  validates parent ownership, persists the Pi entry receipt and is idempotent for the same
  entry; a different entry is rejected. Follow-ups have distinct run and delivery IDs.
  **This is an exactly-once metadata/receipt ledger, not exactly-once Pi append.** The host must
  embed delivery IDs in Pi entries and reconcile append-before-ack crashes before retrying.
- Restart marks starting/running/waiting-approval/stopping agents and unresolved active runs
  interrupted without resuming or publishing. It retains copies, sessions and drafts. Recovery
  is idempotent. Both recovery and explicit interruption use the run's persisted `notifyParent`
  override, so an asynchronous follow-up to a blocking child notifies, while a blocking
  follow-up to an asynchronous child does not. Omitted overrides and pre-existing unfinished
  records fall back to the originating group's mode. Repeated recovery never duplicates a
  notifying run's interrupted result.
- `withReviewReservation` acquires agent mutation locks in ascending ID order. Nested review
  or agent-lock mutation requests on the same metadata store fail before acquiring any key.
- `withInputLock` uses independent per-agent FIFO locks. Draft writes work inside input locks
  and do not block a sibling's input lock. `saveDraft` **replaces** that agent's draft;
  `saveDraft([])` clears it. For recovery, `mergeDraft` appends new IDs to the current draft
  atomically in input order. An identical persisted item is a no-op; a conflicting persisted ID
  rejects the whole batch without overwriting. Both methods reject duplicates within the input
  batch and preserve identical text with distinct IDs. Queue delivery/cancellation
  acknowledgements remain runner-ledger work.

## Approval lifecycle

`request(binding, description, { signal? })` persists and emits a pending approval before
waiting, independent of any parent/group lock. The original agent's promise resolves only for
approval; denial, cancellation, stale policy and restart reject it. Request IDs cannot be
reused for the same agent. `resolve` authorizes the actor, compares the complete expected
binding, refreshes policy revision, and durably resolves at most once. Native and managed
brokers record the originating `childRunId` for a live child and recheck it at insertion,
before publication, and in the decision transaction. A supplied `expectedRunId` must match
the stored run. Bound requests require that live run even when the caller omits the option;
startup cancels old pending requests, including pre-binding records. Profile installation
invalidates both pending and approved-but-unused old-revision grants; it does not rewrite an
old binding into a new approval. Retry with a fresh request ID after refresh.

Concrete broker-only ports on `ApprovalAuthority` are `consumeGrant(grant, expected, check?)`,
`cancelApproval(id)`, `recoverAfterRestart()` and `close()`. `consumeGrant` checks the durable
approved grant (including approval timestamp) and its live child run, if bound, atomically
runs the optional synchronous shared-document guard, and marks it consumed. Central policy uses the guard to compare the
installed policy in the **same commit**; do not expose these ports to a worker/model tool.
`cancelPendingFor` also invalidates unused approved grants. Consumed grants remain consumed
on cancellation/restart; no replay is possible by reopening the store.

## Read-only transcript source

The host supplies:

```ts
interface TranscriptSource {
  listThreads(): Promise<readonly VisibleThread[]>;
  readEntries(sourceId: AgentId): Promise<readonly TranscriptEntry[]>;
}
interface TranscriptEntry {
  entryId: EntryId;
  role: "user" | "assistant" | "tool" | "system";
  completed: boolean;
  visible: boolean;
  blocks: readonly TranscriptBlock[];
}
type TranscriptBlock =
  | { kind: "text"; text: string }
  | { kind: "tool-call" | "tool-result" | "attachment" | "hidden" };
```

Only completed visible user/assistant **text blocks** are exposed. Tool material, attachment
bodies, hidden entries and unfinished streaming text are omitted. The host must separate
pre-attachment user text from expanded context when projecting Pi entries; labeling expanded
attachment content as plain text defeats that trusted projection boundary.

Reads authorize both before and after source I/O, never cache authorization, and require an
endpoint that is itself completed visible text in that source. Entries appended after the
fixed endpoint are excluded. `maxBytes` counts UTF-8 **text bytes**, truncates on code-point
boundaries and reports truncation; it does not count DTO field/ID overhead. Thread listings
filter by current access, recheck selected sources and enforce a limit of 0–1000. Source entry
loading is not streaming: the host source must bound raw Pi file size/read memory. There are
no transcript writes, transcript copies or transcript bodies in session metadata.

## Operational limits

Open one broker, not one file-backed service per RPC child. Workers require authenticated,
attenuated broker calls; process ownership/security is the host's responsibility. See
`core/store/BACKEND.md` for private-filesystem assumptions, stale-lock recovery and
`CommitUncertainError`. Unknown/corrupt schemas fail closed; there is no migration or metadata
GC yet. Failed/uncertain commits may have persisted: reconcile stable IDs/records rather than
blindly retrying allocation, outcome delivery or Pi appends. Session/approval JSON transactions
do not make workspace publication, Pi append or subprocess execution atomic.
