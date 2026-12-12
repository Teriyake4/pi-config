# Context attachments (§7)

`index.ts` registers both ordinary **native Pi** and the preserved legacy managed adapter
(`implementation: "ready"`). All implementation imports are from core or this directory.
The old implementation is retained in lazily loaded `managed.ts`, so native discovery
never loads its managed input-context/abandonment dependency.

## Native Pi adapter

### Interactive picker (native TUI root)

In the native TUI (`ctx.mode === "tui"`), the stock Pi editor is kept and `picker.ts`
supplies the autocomplete provider. Every normal native attachment is an **editable inline
token in the draft**: `@[path]` (file/folder, optional range), `@[fetch:URL]`,
`@[thread:Title]`, `@[skill:Name]`, and, optionally, a generated attachment inserted into the
same draft. Deleting the token removes the attachment; there is no separate removal command.
Picking uses Pi's stock inline autocomplete menu (the same one `/` uses); there is no second
inline menu (category rows open a Pi dialog):

- Bare `@` is compact: at most **two** file/folder preview rows (label = name, folders end in `/`
  with a `folder ·` description; parent path, plus root id when ambiguous), then exactly four
  category rows — **Files & Directories**, **Threads**, **Skills**, **Fetch**. That is up to six
  rows; the last is reached by scrolling Pi's stock list in its default five-row viewport. Rows
  come from one bounded
  metadata-only call, `workspace.previewReadableFiles(agent, { cwd, preferred, limit, signal })`:
  only the approved root whose publish directory is exactly Pi's canonical cwd (none or
  ambiguous: no rows); its top level via the pinned no-follow walk without descending (folders
  are listed only if readable themselves, including empty ones; never merely traversable);
  bounded exact no-follow checks of preferred paths; current policy, recorded read ceiling and
  protected paths applied; no prompts, contents or other roots. Session activity — an optional
  host `editorHint()` (V1 ships no producer), explicit file picks, and successful root-session
  `read`/`edit`/`write` `tool_result`s (`isError` false, no `parentToolCallId`) — sorts first;
  nested recent files fill any remaining slot. Rows are deduplicated by full identity. No host
  filesystem completion or stored fallback. Empty workspaces, denials and lookup errors still
  show all four categories, in the order Files & Directories, Threads, Skills, Fetch. To find
  anything else, keep typing (`@name` searches). Typing a category name prefix (`@fet`, `@thr`,
  `@dir`) lists the matching category row first — ahead of subagent handles and path matches in
  either wrapper order (rows carry the shared `LEADING_ROW` marker; nothing else is reordered).
  Accepting `@fet` → Fetch only opens the existing URL field; nothing is requested on typing or
  selection. Files & Directories completes to the scoped `@file:` search.
  Choosing a category removes only the `@` and, after Pi has applied the completion, opens a Pi
  dialog: Threads/Skills a `ui.select` chooser; Fetch the existing URL field (a fetched page is
  inserted as an `@[fetch:URL]` token). Pi's stock
  autocomplete closes on Enter/Tab, so this is a dialog, **not a second inline menu**. One
  follow-on flow runs at a time per binding (shared with typed `@fetch:`); an overlapping pick is
  refused and keeps its trigger text. The binding/session is rechecked after every dialog;
  nothing is captured, attached or fetched before an explicit choice/URL, and Esc attaches
  nothing. Typed `@thread:`/`@skill:`/`@fetch:` still search inline. Optional subagent
  `@handle` rows follow the categories on bare `@` in either wrapper order, and lead typed
  matches (typed category rows excepted, see above).
- `@query` searches files and directories only; `@"quoted path":2-7` / `:2-` select line
  ranges. Folders attach as `{ kind: "directory" }` (path only).
- Hidden paths: the native picker passes `hidden: "exclude"` to both `previewReadableFiles` and
  `completeReadablePaths`, so any path with a dot-prefixed segment (`.env`, `.github/`,
  `visible/.hidden/file`) is never suggested — on bare `@` (incl. recents), typed `@query` and
  explicit `@.foo` — filtered before limits; `foo.bar` stays visible. Other callers (legacy/RPC
  composer, policy, existing attachments) keep the default.
- `@thread:` lists `findVisibleThreads` (never the current root): current-tree subagents and
  eligible prior Pi sessions of the **same workspace**. Other Git worktrees are deliberately not
  listed until a trustworthy cross-worktree policy bridge exists. Selection captures an
  immutable snapshot immediately (frozen at selection; inserted as `@[thread:Title]`).
  `@skill:` lists `pi.getCommands()` `skill:` entries, stores `{ kind: "skill", name }` only and
  inserts `@[skill:Name]`. `@fetch:` opens the Fetch URL field. Plain, unbound typed
  `@[thread:…]`, `@[skill:…]` or `@[fetch:…]` text (not created by a pick) is prose: it never
  triggers a fetch or a thread/skill lookup. Legacy pasteable draft tokens keep working.
- Tab/Enter (stock completion keys) on a file/folder row replace the typed trigger with an
  editable inline token (`@hello.py` → `@[hello.py]`). Delete the token to remove the
  attachment. On send the canonical chat text
  keeps exactly the token; model-only context replaces the token in place with the budgeted
  attachment envelope (truncation/status notes are model-only or transient notices). Deliberately
  typed `@[path]` resolves via an exact, hidden-excluded workspace lookup (limit 2) and attaches
  only when exactly one identity matches; invalid paths (absolute, `..`, backslash, control
  characters), missing or ambiguous matches stay prose. Plain `@path` prose never attaches.
  `/attachment-remove` is no longer registered in any adapter. No `/attach` command.
- Fetch: submitting the URL field is consent for exactly one request, with **no preview or
  confirmation** (nothing is fetched while typing or opening the picker). Right after the field
  returns, the URL is checked synchronously (the same public-HTTPS `parseTarget` the transport
  uses, plus the session/trust/`contextFetchAllowed` gate) and a pending `@[fetch:URL]` token is
  pasted at the caret and repainted **before** any workspace/network/storage await; the request
  starts only after that paste is verified. From then on the draft is the user's: typing,
  editing or deleting never cancels or warns, and completion/failure never touches the editor.
  Sending a draft that still contains the token waits (bounded) for it; a deleted token needs no
  wait and attaches nothing. Failure (HTTP, policy change, timeout, reload) tombstones the token:
  it stays as inert prose and a warning explains. A refused paste starts no request; a draft that
  changed while the URL field was open (e.g. session switch) attaches nothing. The URL's query
  and fragment are redacted in the token and provenance; the token shows the exact URL, and any
  truncation is stated in the stored title/body. The whole pending work (authority, transport,
  storage) shares the 15 s bound and the binding's abort signal. Only single public HTTPS URLs are accepted. Fetch is **on by default** in the trusted native
  TUI root; the only network gate is `runtime.native.contextFetchAllowed()`. Opt out for one
  launch with `PI_CONTEXT_FETCH=0 pi` (`PI_CONTEXT_FETCH=1` or unset keep it on). Shell command
  networking (`policy.commandNetwork`) neither grants nor bypasses it, and Fetch never changes
  shell tool permissions. When off, both new fetches and send/replay of stored fetched pages are
  denied. Session binding, project trust, network allowance, working
  copy ID **and revision**, and policy revision are rechecked before the request, inside
  `fetchContextPage`'s `authorize` (before/after DNS), after the response, and before storing.
  A successful fetch stores a pinned `context-fetch` generated attachment with
  `source.copyId`, `source.revision` (copy revision) and `source.policyRevision`. Send, retry
  and replay reauthorize it but never re-fetch.
- Only inline tokens actually present in the submitted draft participate in a send; there is
  no separate in-memory selection list or pick reservation. The manifest records
  `skipUnavailable: true`; send, model-context
  reconstruction and explicit recovery then skip unavailable ordinary sources (with a
  `(skipped: unavailable)` status) instead of withholding valid ones. Skip notices map the
  deduplicated manifest index back to token labels by reference identity. If nothing usable
  and no prose remains, nothing is sent. Integrity/lifecycle errors still fail closed.
  Manifests without that field (RPC/headless, legacy managed, older history) stay strict.
- Durable generated queue items are still consumed only after exact proof that the matching
  manifest **and** user entry were persisted. Existing manifests, automatic draft
  recovery and older history stay readable and behave as before.
- Error notices and labels are sanitized single-line terminal text.
- `/repo-map` (native and legacy managed) inserts its generated attachment into the visible
  draft through the `core/pi/attachment-draft.ts` bridge, only when a live composer has
  registered with it; otherwise (standalone) it is preview-only. Repo-map still requires its
  own explicit confirmation (Fetch does not).
- Generated content enters the TUI draft only as inline `@[generated:…]` tokens (picker or
  producer bridge). This extension never adds to the durable generated queue. At each session
  start it removes any preexisting queued generated drafts once, with a single notice
  ("Removed N old queued generated attachments."). The core queue API remains for other callers.

RPC/headless native sessions keep the legacy text composer below unchanged.

### Delivery semantics

Normal `pi` discovery synchronously installs `registerNativeContextAttachments`, the exported
third callback passed to `defineManagedExtension`. It registers commands, autocomplete and
input/context hooks during discovery; the coordinator's lifecycle then binds the exact
`HarnessRuntime` supplied by native composition. It never creates a root session, TUI,
model runtime, auth store, launcher or private session adapter. Every command/hook checks
`native.requireRuntime(ctx)`; lifecycle cleanup invalidates its controller and subscriptions.

Native Pi owns submission, auth checks and its input queues. Its public input events have
**no native InputId**, and there is no reliable event for an auth/preflight rejection or
queue cancellation. `native.ts` does not import/use managed input ALS or abandonment hooks.
It therefore follows different delivery semantics from the legacy managed adapter:

1. Every input invocation gets a fresh **extension send key**, not a fabricated Pi submission
   ID. Reference-only `context-attachments.native-send.v1` metadata stores its exact file,
   range, thread snapshot, generated refs and visible reference layout/status. Actual source
   attachment bodies stay in the private service, not canonical Pi user/custom entries.
2. Pending generated queue refs are **not exclusively reserved**. They remain retryable
   after unobservable auth failure or native queue cancellation. Every pending preparation
   can carry them until actual native user persistence confirms a delivery.
3. `getEntries()` is only an in-memory candidate index: Pi updates it **before** `_persist`,
   which can fail or buffer entries. Pi 1.6 rolls back the in-memory append on a thrown write;
   Pi 1.4 retained it. Neither version's memory state proves delivery.
   `native-persistence.ts` separately reads the original
   trusted native session file, verifies its session header and exact complete manifest/user
   entry fingerprints (including send markers and real entry IDs), then permits acknowledgement.
   The root's active binding, supervisor session ownership and current policy are checked before
   and after reading. Reads are bounded to 32 MiB / 100,000 entries, no-follow, stable-file and
   strict UTF-8/JSONL checks. Missing/buffered files, failed reads, an incomplete trailing record,
   changed bindings or mismatched entries prove nothing: retain queued refs, with no memory-only
   fallback. Only the first **actually written** send owns a queued delivery; consumption is
   idempotent and ownership is reconstructed from that disk evidence after restart.
4. A restored transformed prompt is reauthorized and rekeyed on **every** invocation, even
   if it still contains the old marker. It preserves the exact selection and any user edits
   around its reference labels; no native message/queue identity is inferred from equal text.
5. Each `context` request rebuilds from canonical reference-only messages, reauthorizes the
   source/destination, and inserts a manifest at most once in that request. It neither mutates
   Pi's canonical messages nor appends synthetic model/user messages. Revoked/stale material
   is withheld. Duplicate restored markers cannot duplicate a block in one model request.
   Before a native flush is confirmed, request-local deduplication also limits shared queued
   context to one insertion without turning that provisional insertion into an acknowledgement
   or reservation. Stable input/context/settlement boundaries retry confirmation. Pi alone owns
   session flushing, rewriting, fsync guarantees and repair; this feature never changes its file.

Rejected drafts are restored **automatically**. If the editor is empty, the draft is set there.
If the user typed newer text, the draft is appended after it on a new line, so newer text is
never overwritten. A warning names the failure. The draft is also saved durably for crash safety.
Pi's own idle-prompt preflight (model selected, provider auth) runs after extension input
handlers and drops a failing prompt without any event. So for idle attachment-bearing sends the
native adapter mirrors that preflight itself (`ctx.model`, `modelRegistry.hasConfiguredAuth`,
then Pi's async `checkAuth`) before transforming; on failure it rejects through the path above,
restoring the raw draft (no send marker, so nothing re-binds implicitly; only tokens still
present in the resubmitted text attach, as for any new draft). No timer
heuristics: a slow but successful preflight is never restored. Queued (streaming) sends are
not auto-restored. Restores are recorded in memory and durably
(`context-attachments.native-restored.v1` / `context-attachments.restored.v1`), so
reload/reconcile/restart never restore twice. At session start, the latest persisted draft that
was never restored (e.g. after a crash) is appended once, and older ones are marked handled.
Restored tokens stay inert unless re-picked or bound via their exact manifest marker.

Transcript display (render-only): on hosts exposing `pi.registerMarkdownTransformer` (Pi 1.6+)
the native adapter registers a `user`-surface transformer (`display.ts`) that hides only a
trailing standalone `\n\n[context-attachments send:<id>]` marker, including in reloaded old
sessions. Canonical/persisted text, hashes, proofs, queues and recovery keep the marker; the
model never sees it (the `context` hook already removes it). Marker-shaped text inside prose or
code and assistant text are untouched. On Pi 1.4 the hook is absent and registration is skipped,
so the marker stays visible there.

The autocomplete wrapper never falls through to native filesystem completion, including
forced Tab and no-match/revoked queries. The one exception is Pi's own slash-command menu.
Pi re-runs every registered wrapper factory whenever it rebuilds its stock provider (fresh
command inventory and argument callbacks), so each wrapper instance closes over the exact
stock provider it was passed; there is no global captured base. It delegates only when the
cursor is on the first line, the text before it is optional leading spaces/tabs (stock
`trimStart` accepts them) then `/` or a `/name` token of letters, digits and `._:-` (such as
`skill:x`/`prompt:x`), optionally followed by arguments, with no `@` anywhere before the
cursor and no path-like token. Such calls always send `force:false`, so Pi's
`CombinedAutocompleteProvider` answers from its command branch only (built-in and registered
command names, or that command's own `getArgumentCompletions`) and never its `@`/path
branches. `applyCompletion` is delegated only for items that same wrapper instance got from
its stock provider, with the same prefix and name/argument context; stale items from a
rebuilt wrapper are a no-op. Enter on a selected command accepts and submits it as in stock
Pi. Every other query, including absolute paths like `/usr/...`, never reaches the stock
provider. The slash menu stays available while the attachment binding is inactive.

Other optional wrappers may advertise a **local-only** port under
`Symbol.for("pi-config.scoped-autocomplete.v1")` (`core/pi/scoped-autocomplete.ts`); the
subagents `@handle` wrapper does. For a plain leading `@token` (not `@thread:`/`@skill:`/
`@fetch:` screens or line ranges; a malformed range simply yields no suggestions), the
attachment wrapper calls only that port, never the wrapped provider's ordinary
`getSuggestions`, and merges its items with scoped file results when the prefix matches
exactly: after the file and category rows for bare `@`, ahead of file matches for a typed query.
Such items are applied through the same port only (text insertion; nothing is attached or
sent) and only for the prefix they were listed with; once the subagent index is unbound they
are inert. Either load order works.

Pi 1.4's `addAutocompleteProvider` has no removal API. Cleanup makes only the old wrapper's
attachment and scoped `@handle` suggestions inert (no suggestions, no completion changes);
its verified slash-command delegation keeps working. It also unsubscribes public terminal
listeners and rejects stale async listing/capture results.
Reload registers a fresh wrapper against its fresh lifecycle; it does not replace the editor.
The feature never rewrites an editor after an asynchronous failure or lifecycle replacement.

**Native boundary:** normal Pi CLI `@file` arguments, clipboard/resource/history loading and
other trusted native/plugin readers can execute **before** this feature's input hook. This
adapter does not prevent or sandbox those reads and makes no such claim. It scopes its own
completions, attachments and model-context insertion only. Root thread capture uses the
composition's policy-aware `TranscriptIndex`; native history may conservatively omit user
messages lacking safe pre-expansion provenance. It never copies original attachment bodies,
tool results/calls or incomplete messages. The persistence helper parses native JSONL only to
prove exact written entries; it never supplies transcript text, attachment bodies or tool material
to a snapshot or model context.

## Service construction (native composition and legacy host)

The exported constructor is asynchronous:

```ts
import { createAttachmentService } from "./extensions/context-attachments/index.ts";

const attachments = await createAttachmentService({
  scope, workspace, policy, transcripts,
  requireDestination: async (agentId) => {
    await sessions.requireAgent(agentId);
    await policy.effective(agentId);
    // Enforce any additional destination capability/ownership rules here.
  },
  requireGeneratedReadable: async (agentId, attachment) => {
    // Trusted producer authorization: recheck its source manifest/permissions here.
    // The service additionally checks owner, saved policy revision, copy and revision.
    await generatedSourceAuthorization(agentId, attachment);
  },
});
// Supply this object as HarnessServices.attachments (and therefore runtime.attachments).
// Close it after Pi sessions/runners have closed:
await attachments.close();
```

The composition root supplies this service as `runtime.attachments`; the legacy
`core/runtime/composition.ts` also constructs it. The callbacks are required
security ports, not permissive defaults. They must not prompt for approval. Workspace
reads/completions must use the receiving agent's scoped broker. `transcripts` must be the
host's independent, read-only `TranscriptIndex`: completed visible user/assistant text
only, fixed endpoint validation, no tool arguments/results, hidden/partial messages, or
original attachment bodies. The feature never derives source transcript text from raw Pi
session files or reopens files mentioned in a source transcript. Core's actual Pi projection/index
owns that boundary; native JSONL delivery verification is metadata reconciliation only.

Optional constructor options:

| Option | Purpose |
| --- | --- |
| `tokens` | Selected-model `TokenCounter`; default is a conservative UTF-8-byte token upper estimate. |
| `maximumBudget` | Hard cap for each snapshot/generated item and each aggregate prepared payload; default 1 MiB / 65,536 tokens. |
| `persistence`, `blobs` | Inject **both** to replace default storage (e.g. a broker or deterministic tests). `load/save/close?` and `put/get` interfaces are exported. Blob digests/sizes are verified even with injected storage. |
| `id`, `now` | Deterministic ID/clock hooks. IDs must be unique. Composer IDs must be alphanumeric/hyphen. |
| `onGeneratedStored` | Optional synchronous composition notification **after** durable storage; must not throw. Storage alone does not queue a draft. Prefer the shared queue API below. |

The default private store is
`scope.configuration.privateStoreDirectory/context-attachments/`. It uses private 0700
directories, 0600 files, digest-addressed UTF-8 blobs, validated versioned metadata, exclusive
broker ownership, no-follow file opens, ancestor symlink rejection, and temp-file fsync →
rename → directory fsync. Unclean shutdown leaves `owner.lock`: an operator must verify
there is no live owner before removing it. There is no automatic stale-lock takeover or
cross-process merge. The private parent directory must exist (or its parent must exist)
and must not be staged, mounted or offered by workspace completions. Injection transfers
persistence/isolation responsibility to the host. A hostile concurrent process with the
same OS identity is outside the single-broker/private-directory boundary; Node does not
provide an openat-style capability filesystem here.

## Shared generated-draft API (repository-map integration)

`core/attachments/index.ts` now adds compatible **optional** methods to `AttachmentService`.
This concrete service implements all four; `ContextAttachmentService` types them as required:

```ts
queueDraftReference(receivingId, reference): Promise<QueuedDraftReference>
draftReferences(receivingId): Promise<readonly QueuedDraftReference[]>
removeDraftReference(receivingId, draftId): Promise<void>
consumeDraftReferences(receivingId, sendId, draftIds): Promise<void>
// QueuedDraftReference = { id, receivingId, reference: DraftReference }
```

**Legacy/programmatic queue example only.** This is not how interactive `/repo-map` works
today (it inserts into the visible draft through `core/pi/attachment-draft.ts`, see above). A
programmatic producer that still needs the durable queue should use **only the shared
service**, without importing this feature:

```ts
const attachment = await runtime.attachments.storeGenerated({
  ownerId: runtime.scope.agentId,
  title: "Repository map",
  text: map.text,
  source: { producer: "repository-map", copyId: copy.id, revision: copy.revision },
  tokenCount: map.tokenCount,
  estimated: map.estimated,
});
if (!runtime.attachments.queueDraftReference) {
  throw new Error("The host attachment service does not support draft queuing");
}
await runtime.attachments.queueDraftReference(runtime.scope.agentId, {
  kind: "generated", attachmentId: attachment.id,
});
```

Interactive native sessions no longer consume this queue: old queued drafts are cleared once
at session start (with one notice), and interactive input only attaches what is visibly in the
draft. The composer still appends queued references to non-interactive input (RPC or
extension-origin) that runs through this adapter; hosts that bypass it (e.g. ACP/headless)
never deliver them — an accepted loss. Queue items are durable, receiving-agent scoped and deduplicated.
They remain durable until a real native Pi user entry acknowledges the prepared send.
`consumeDraftReferences` rejects unacknowledged sends and references not bound to that
send. **In the legacy managed adapter only**, the composer locally reserves in-flight queue
IDs to avoid adding the same map to another prompt while the first is queued. That adapter reads `currentManagedInput()`
from `core/pi/input-context.ts` and persists the real host `inputId` in its manifest;
`prepareInput(text, { inputId })` is the equivalent pure-composer hook. Without a managed
context (direct fixtures), each call has its own fresh send token, never a text identity.
On `input.changed: cancelled`, it synchronously checks actual persisted user entries and
releases only that exact input's definitely unpersisted reservations. Cancellation during
preparation also rejects/releases its pending claim. A late/duplicate cancellation cannot
release a retry's claim. Persisted entries reconcile/consume instead of being reattached.
Each managed preparation also registers `registerManagedInputAbandon` with a closure over
that exact manifest. On native preflight rejection it checks actual Pi persistence first:
persisted sends reconcile normally; definitely unpersisted sends get a durable
`context-attachments.abandoned.v1` tombstone before their reservation, manifest association
and InputId cancellation state are released. The host awaits this cleanup before allowing
a same-ID retry. Restart loads tombstones before manifests, so abandoned custom entries
cannot rebind an old InputId. Repeated/stale captured cleanup cannot release a newer send.
Removing a queued ID cancels only that draft; it does not delete the immutable generated
object or an already submitted prompt.

Generated source content is never reused after owner/policy revision, working-copy ID,
working-copy revision or producer authorization changes: sending fails and requires
regeneration. This deliberately rejects even permission widenings rather than trying to
strip an obsolete map. `GeneratedAttachment.source` has no source-file manifest, so the
required host callback must supply any additional per-source checks. The service cannot
infer them from generated text. The interactive `/repo-map` flow uses the draft bridge
described above instead of this queue; the queue API remains for programmatic producers,
and context-attachments clears preexisting queued drafts once per session start. ACP/headless
queue-based generated delivery is no longer offered by this extension.

## Composer behavior

- `@path`, `@"path with spaces.ts":2-7`, and `:2-` (through EOF) are scoped references.
  Lines are one-based, inclusive. Bare paths also complete on Tab.
- File completion inserts a removable `[[attach:<id>]]` token and displays a readable
  path/range in the draft widget. A range can also be appended to that token. Directory
  completion continues the quoted path instead of creating a file attachment.
- `@thread query`/`@thread:query` suggestions include title, workspace, running status and
  agent ID. Selection starts an immutable snapshot capture without steering, pausing or
  opening a source runner. To refresh a snapshot, re-pick the thread (`@` → Threads).
  Each pick captures a new snapshot and leaves older snapshots unchanged.
- Delete a token to remove it (`/attachment-remove` is not registered). Preexisting shared
  queued drafts are cleared automatically once at session start.
- Failed asynchronous resolution never replaces editor text. The rejected input is appended
  after the current text, or set if the editor is empty, exactly once. It is also saved as
  `context-attachments.native-rejected.v1` (native) or `context-attachments.rejected.v1`
  (legacy managed) metadata, not model context, for crash recovery. If that save fails, the
  in-editor restore still happens; only crash recovery is lost.
- The composer provider **never delegates** to native `CombinedAutocompleteProvider`; its forced
  Tab fallback can enumerate host paths even when no `@` is present. Native path completions
  are not preserved. (Only the ordinary native-Pi registration wrapper preserves the stock
  slash-command menu, under the guard described above.) Only the **legacy** controlled editor in
  `core/pi/tui.ts` disables native path/clipboard readers. Ordinary native Pi keeps its own
  resource/CLI readers, which are outside this feature's scope (see the native boundary above).

Default composer budget is 128 KiB / 24,000 estimated tokens, subject to the service's
hard cap. `createAttachmentComposer(options)` is exported for a host that needs another
budget or composer placement. It exposes its actual Pi-compatible autocomplete provider,
reference selection/removal, prepare, manifest restore, acknowledgement and context hooks;
it does not replace another feature's custom editor.

## Legacy managed send ledger and shared budgets

1. Resolve/recheck sources and destination via `prepareForSend(receivingId, sendId, refs,
   budget)`. Its immutable ledger binds refs and effective budget to the supplied stable
   send ID. Concurrent/restarted repeats produce identical IDs and bodies, while still
   reauthorizing sources. Changed files reject an old prepared send instead of silently
   replacing its body. Use a new send ID for a newly composed send.
2. Persist `context-attachments.send.v1` **reference-only** metadata in Pi, and transform
   the user text to readable file/thread/generated references plus a stable send marker.
   Neither user transcript entries nor custom manifests contain attachment bodies.
3. Reconcile that marker against `sessionManager.getEntries()`, using the actual persisted
   native user entry ID. Pi 1.4 `message_start`/`message_end` have **no entry IDs**, and
   `message_end` is emitted **before persistence**. Reconciliation runs at session start,
   request context, assistant start, settlement and shutdown—not by inventing event IDs.
4. The `context` hook reauthorizes and clones each affected user message, inserting the
   exact bounded attachment envelope once for that message. It does not append another
   user/custom model message or mutate the canonical transcript. Repeated provider
   requests rebuild from reference-only canonical entries, so context does not accumulate.
   Revoked/stale restored content is withheld with a warning while visible refs remain.
5. Acknowledgement is idempotent and cannot remap the send key to a different Pi entry.
   Queue consumption follows that acknowledgement and is restart-reconcilable.

Aggregate byte/token accounting includes all inserted attachment envelopes, IDs,
provenance, separators and truncation labels—not just source text. Original user prompt
text and its visible reference labels remain ordinary host-managed prompt context, outside
this additional-context budget. Tiny budgets omit blocks but retain visible references;
partial blocks carry `truncated`. The visible user prompt uses the service's actual
`visibleReferences`, including `(omitted: attachment budget)`, `(truncated: attachment
budget)` or `(truncated: source limit)`; the composer widget also shows those last-send
warnings. It does not claim an omitted block was attached. UTF-8 prefixes never split a Unicode character. Snapshot
capture separately includes role/entry labels and a truncation marker in its own budget.
`readAuthorizedSnapshot` does not mutate an immutable snapshot to fit a smaller budget:
it rejects; `prepareForSend` can bound a view of it instead.

Pi append and private metadata are not a single atomic transaction. This ledger and native
entry reconciliation supply idempotent preparation/acknowledgement; the trusted runner
must still reconcile stable host input IDs before retrying a possibly appended prompt.
The extension does not deduplicate distinct user submissions by equal text, and refuses
user-entered reserved send markers. Unsent inline selection tokens are in-memory composer
state (reselect them after restart); the shared generated queue and captured blobs are
durable. The host owns cancelled/restored native input queues and must preserve their
reference manifests. Automatic garbage collection and automatic stale-lock recovery are
not implemented.

## Validation

```sh
node --experimental-strip-types --test tests/extensions/context-attachments/*.test.ts
npm run typecheck
```

Focused tests cover scoped spaces/ranges/Tab (including the installed SDK's `CustomEditor`),
removal, source/destination revocation, completed-message projection, frozen snapshots and
refresh, Unicode/aggregate budgets, concurrent sends, stable IDs, actual native entry IDs,
acknowledgement/restart, generated-map revocation and shared queuing, failed commits,
private filesystem modes, owner locking, symlink rejection and blob integrity. Regressions
also exercise the actual controlled TUI with newer text entered during a delayed failed
read, and real Pi native steer/followUp/clearQueue with exact managed InputIds, equal
prompt text and restored generated-map retries. Those queue tests call the SDK's explicit
queue API through a test preflight bridge, without starting a model/provider request. They use
no network, approvals, Git metadata or writes outside the owned test directory.
`native.test.ts` additionally uses the installed SDK's actual `DefaultResourceLoader`,
`createAgentSession`, native auth preflight, queues, persistence and reload with a scripted
offline model. It verifies missing-auth retry without managed ALS, simultaneous queued
prompts, cancellation/restored-marker rekeying, edited input preservation, one queued map
per model request, repeated-context reauthorization, scoped completions, snapshots and
lifecycle cleanup. Other features are lifecycle-only bootstrap fixtures in these tests,
not an all-eight native feature acceptance claim. No live provider/auth network calls occur.

`native-persistence.test.ts` injects faults only at the actual SDK `_persist` boundary and
captures the exact attempted entry there (not the latest remaining user after rollback).
It checks thrown-write/restart recovery, an explicitly deferred non-throwing write where
memory is observably ahead of disk, first-actually-written queue ownership, and incomplete
JSONL rejection without repairing Pi's file. Pi 1.6 starts flushing with the first user;
Pi 1.4 buffered until an assistant. The buffering regression deliberately defers the user
write to cover both policies. These checks prove complete observed disk records, not
power-loss/fsync durability or an atomic transaction with the private attachment ledger.
