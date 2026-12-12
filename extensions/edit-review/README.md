# Edit review

In the Pi TUI, the footer shows pending review scope, for example `Edits: 1 file · +12 -3`, with `+12` in terminal green and `-3` in terminal red. It includes visible settled descendant proposals and is hidden when nothing is pending.

## Native live root startup

Sparse startup applies only to a newly created macOS native live TUI root with edit-review enabled,
the built-in verified supervisor, and no SSH socket opt-in. Existing dense records remain dense;
profile-only/non-live sessions, ACP and legacy paths, and Linux are unchanged. This describes
pi-config activation only, not other Pi startup discovery. Startup installs the initial profile but
does not scan the checkout or import Git objects. On the first and subsequent turns, pi-config skips
the per-turn file-authority receipt rather than scanning the checkout. Native-root history attachments
remain unavailable while the root is sparse, including attachments from earlier native roots. Stock Pi
chat and permitted managed-child history are unaffected. Current files are read on demand, with journal
preimages; broad commands and ordinary
sparse-child work use bounded snapshots on demand. A sparse root does not set up or import a private
Git view. Only an explicit child with `isolation: "worktree"` from a sparse root sets up a private
detached worktree; setup failure fails closed. Strict worktree mode is explicit and is the mode that
imports Git state. Exact-file writes authorize each
missing directory, validate its absence and ancestor chain, and journal the directory intent before
installation. Reject parks only matching attributed empty directories; Undo restores them only to
safe destinations. Editor replacements are preserved; this is not blanket mkdir permission.
Memory-profile and chat semantics are preserved.

## Native live root

With the default native Pi feature set, root `write` and `edit` changes are live: they update project files immediately and are tracked for review. Review is the default; `/review skip` is session-local, off by default, and only affects eligible future successful tasks. Existing staged sessions, descendants, and ACP's default read-only review remain staged.

The native TUI puts **Review Changes** first, then **Keep All** and **Reject All**, followed by per-file choices; each file menu lists **Review**, **Keep**, **Reject**, then **Back**. When live root changes and staged descendant proposals coexist, bulk choices distinguish those scopes, and a mixed live/staged selection is refused. Choosing a file-menu or bulk Keep or Reject applies it immediately. For live decisions, Keep records review metadata without rewriting the already-live bytes; Reject attempts rollback only while current bytes still match the agent-owned state. Overlapping later manual saves make rejection fail closed. A single multi-file or multi-hunk live decision is journaled as a group. `/review undo` reverses only the latest still-undoable live decision group, including its selected files/hunks; conflicts fail closed, and live undo does not ask for a second confirmation. Staged-mode undo retains its confirmation flow.

In Pi's live hunk view, move with `j/k` or the arrow keys. Each live row has one checkbox: `[ ]` undecided, `[K]` Keep (`y`), or `[R]` Reject (`d`). Repeat a key to clear its mark or use the opposite key to replace it. Mark multiple rows independently, then press Enter to apply all marks in one undoable decision without another prompt. Enter without marks does nothing. A file heading targets the whole change: marking it replaces that file's hunk marks, and marking a hunk replaces any whole-file mark. Diff additions use terminal green and removals red; controls and checkboxes are plain.

`q`/Escape closes without applying. Refreshing with `r`, a stale snapshot, or opening the focused snippet with `e` in Vim/Neovim clears marks; `v` opens a read-only diff. PageUp/PageDown or `b`/`f` scroll. Binary, rename, and changes without eligible text hunks are whole-change-only. Open staged descendant files separately to use the staged selection and confirmation flow.

Root `write`/`edit` are the live mutation path. Ordinary Bash and interactive `!` commands for a newly created built-in default live TUI session do not prompt when the optional `sandbox` feature is absent; command policy is `allow`, but execution still uses the native sandbox path and networking remains off. Loading the optional `sandbox` feature keeps its existing approval behavior. A resumed session keeps its saved policy: older prompt-only policies are intentionally not migrated by this default.

Command execution differs by mode. A qualifying Linux supervisor can seed a private writable view and promote eligible deltas only after verified normal termination and cleanup; it does not copy the view wholesale. Cancellation before durable promotion admission transfers no output; after admission, late cancellation cannot interrupt the batch. Sparse macOS roots always use fresh bounded read-only per-command views; dense read-only fallback uses its saved mirror. A stale dense mirror blocks launch only while permitted files differ; if the mismatch persists, resolve pending edits, then start `/new` to capture the current project. Unavailable or stale routes fail closed without host-shell fallback. Exact-file writes in the sparse mode authorize each missing directory, validate absence and the ancestor chain, and journal directory intent before installation. Reject parks only matching attributed empty directories; Undo restores them only to safe destinations. Editor replacements are preserved. This does not grant blanket mkdir permission or change dense behavior. A Bash command that creates only empty directories, with no eligible file output, is unsupported. Git administrative metadata (including `.git`) is excluded. Newly produced paths classified as Git-ignored by the sealed pre-command ignore rules are not transferred; modifications to an already included file are still handled as file deltas, so an ignore pattern alone does not suppress those edits.

On macOS, sparse roots always use fresh bounded read-only command views, while dense read-only fallback uses its saved mirror. Neither route transfers project writes; temporary output remains private. Missing or stale routes fail closed. This documentation does not claim real Seatbelt or Bubblewrap enforcement testing. Native review does not write Git's index, but external commands may; there is no promise of index preservation or atomicity with Git. The live checkout binding checks real `HEAD`, ref, and resolved commit before and after exchanges, not index timestamps; detected branch/checkout changes block review. Auto-keep applies only to eligible newly observed changes; changing it does not sweep existing changes.

Review staged **agent proposals**, not workspace dirt or Git index changes. The same native
extension is registered in stock Pi and can be hosted by an SDK gateway. Non-TUI preview
is read-only text; it does not open a custom panel or emit live file edits. Accept, reject,
and undo require a client that can return an explicit confirmation. Cancellation, a stale
snapshot, an active session, or an unavailable confirmation fails closed.

| Command | Behavior |
| --- | --- |
| `/review` | Preview all pending proposals in the focused session's scope, including owned, settled descendants. |
| `/review <path>` or `/review -- <path>` | Preview one project-relative path. Enter spaces literally; use `--` for reserved names such as `status`, `undo`, or `on`. Either side of a rename matches the entire change. Ambiguous roots fail closed. |
| `/review status` | List only `A`/`M`/`D`/`R` proposal paths and origins. No hunks or unrelated user/Git changes. |
| `/review accept` / `/review reject` | Live root: immediately decide a live-only whole-change scope; a scope mixing live changes and staged descendants is refused. Staged mode: confirm applying or discarding the current whole-change snapshot; changed scope, copy, policy, or revision requires fresh confirmation. |
| `/review undo` | In live mode, reverses only the latest still-undoable live decision group (including its selected files/hunks) without a second prompt; conflicts fail closed. In staged mode, confirms reversing the latest publication. |
| `/review skip` / `/review on` | Enable skip for future successful tasks, or turn it off (`/review review` also turns it off). |
| `/review recovery` / `/review recheck` | Inspect incomplete operations; explicitly confirm forward recovery, or recheck after external reconciliation. |

`status`, `accept`, and `reject` also accept `-- <path>`. For staged proposals in the Pi TUI, arrows or `j/k` focus rows; Space toggles files/hunks; `a/n` selects all/none; PageUp/PageDown scrolls; `r` refreshes; `v` opens a read-only unified diff in an available Vim/Neovim; Enter confirms applying selected proposals; `d` confirms discarding only the selected staged scope; `q`/Escape closes. These staged actions do not immediately apply edits to live files. Renames and binaries use whole-change selection. Review cannot change the mode of an existing published file; select content hunks to leave a proposed mode change staged.

Skip is session-local, off by default, and stays enabled until `/review on` or session
replacement. Turning it on never publishes immediately. The feature snapshots pending
changes before an eligible run and publishes only new disjoint changes after successful
final settlement. Failure, cancellation, overlap with old proposals, incomplete recovery,
pending input, active descendants, and overlapping descendant drafts prevent automatic
publication. Skip never publishes attributed descendant contributions. Accepting or rejecting
does not toggle it.

An accepted descendant change goes through the journaled child merge into its immediate
parent's **staging**, never directly into user files. A later review must confirm that new
parent proposal separately. Contributions remain attributed after a merge. Combined
scopes preflight together under the workspace publication lock and journal each owning
copy separately. Overlapping selected origins fail closed; a partial operation identifies
completed journals and leaves any incomplete one for recovery. After confirmation, review
reserves the settled agents in sorted ID order before taking the workspace publication lock.
Run reservation and status changes take the same agent locks. Review then revalidates the
scope before writing; it never holds a reservation while waiting for confirmation.

A trusted host can provide the active command’s abort signal by replying synchronously
on `pi-config:edit-review:v1:operation-signal`. Review captures it once per command and
combines it with the Pi context and review lifetime signals. Without a host reply, ordinary
Pi uses its own signals. Cancellation before journaling starts no file writes. For writable
command promotion, cancellation before durable admission transfers nothing; after admission,
late cancellation cannot interrupt the batch. Other journaled mutations can still need explicit
recovery after a partial failure; a durable commit is reported as committed.

## Recovery and validation

Accept, skip, undo, and staged-only reject use the workspace's locked journal pipeline.
A rejection restores proposal baselines in staging; it does not touch published files.
Incomplete operations are never replayed automatically. Recovery may abandon an intent only
when journal evidence proves no mutation occurred; otherwise it preserves state for explicit
recovery and does not retry a potentially destructive replacement automatically. `/review recovery`
can confirm a single incomplete journal without a TUI; choosing among multiple journals requires
the TUI. If the workspace does not expose recovery, use inspection and recheck only. Changed
permissions, copy identity, or conflicting contents keep recovery blocked.

Run `node --experimental-strip-types --test tests/extensions/edit-review/*.test.ts` with the
local SDK and native addon. The suite covers mock TUI input, native SDK lifecycle, a
non-TUI command context, and isolated concrete-backend publication and recovery. Offline
writable-view fixtures validate broker seeding and delta promotion, but the command-runner
fixture reads the invocation protocol without executing the requested command in a real
supervised process. Real Linux sandbox enforcement is unverified; this is not real
process/OS-enforcement verification, stock Pi PTY, ACP stdio, or stock Zed verification.
