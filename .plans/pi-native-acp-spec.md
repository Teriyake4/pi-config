# Native Pi and ACP product specification

- **Status:** Normative target contract, not a statement of current shipped behavior.
- **Canonical summary:** [`SPEC.md`](../SPEC.md). This file defines details and acceptance criteria for that summary. If historical pseudocode elsewhere conflicts, this contract wins.
- **Scope:** Documentation-only target for integrating the repository’s capabilities with ordinary installed Pi and, optionally, ACP clients such as Zed. No runtime changes are part of this specification task.

## Product boundary

- The user starts the normal installed `pi`. Pi owns the root session, terminal UI, authentication and models, settings, and history. Do not require a replacement launcher, managed root, custom sidebar, or ACP adapter to use the terminal product.
- Each native extension must load and perform its own feature with only its feature folder, shared core, and normal installed dependencies available. For example, from the target project run `pi -ne -e /path/to/pi-config/extensions/edit-review/index.ts`. No sibling extension files or registration may be required. Optional integrations may compose explicitly without implicitly loading another extension or weakening shared policy.
- ACP is an optional adapter/client surface. It must call the shared policy, session, review, and workspace services; it must not infer state by scraping transcripts or use clipboard handoffs.
- Keep the existing sandbox isolation strategy: Seatbelt on macOS and Bubblewrap on Linux, with network denied by default. Do not introduce a Docker/container dependency for the native product. Further sandbox feature work is postponed; existing execution policy is unchanged and the sandbox target below remains normative.
- Trusted Pi extensions execute in-process. Pi itself, extensions, startup code, and authentication are not confined by the shell OS sandbox. Describe that limit accurately.

## Current implementation: native live root review

Keep this section distinct from the target behavior below. The native root with `edit-review` loaded supports Zed-like live changes for authorized root `write` and `edit`: bytes are written to the project immediately and an ownership journal records the changes. **Keep** retains the current bytes and records review metadata; **Reject** rolls back selected owned bytes only when current contents still match. If later manual saves overlap an agent-owned change, reject refuses instead of overwriting those saves.

The first menu is **Reject All**, **Keep All**, **Review Changes**, followed by per-file Review/Keep/Reject choices. Review exposes text modification hunks where supported. Live hunk handling does not imply general support for other change kinds. Bash and `!` testing use a verified read-only mirror containing live changes plus a private temporary directory, and require the existing sandbox. Before each command, the mirror is checked against every permitted project file, including untracked files. Any mismatch aborts without running; the mirror is not refreshed continuously. Resolve pending edits, then start `/new` to capture the current project. OS enforcement itself has not been verified. Creating files requires an existing parent directory. Native review does not write the Git index, but external commands may; no index-preservation or Git-atomicity guarantee is made.

Auto-keep applies only to eligible new changes; enabling it does not retroactively keep existing changes. This live mode is specific to the native root. Existing staged sessions remain staged, ACP defaults to staged/read-only, and descendant edits remain staged and cannot currently be published into the live root. The checkout binding checks actual `HEAD`, ref, and resolved commit before and after exchanges—not index timestamps—and blocks detected branch/checkout changes. It does not provide atomicity with Git or external commands. Treat these as implementation limits, not claims that the broader target has been met.

## 1. Agent proposal review and publication

### Commands and scope

- `/review` opens review for all pending edits proposed by the focused chat. Include descendant proposals that are applicable to that chat, preserving origin and ownership.
- `/review status` gives a concise git-status-style list of added, modified, deleted, and renamed paths for pending agent proposals in scope. Do not show raw diffs in this command, include unrelated user/Git changes, or touch the index.
- `/review <file-path>` opens review scoped to that file. Parse spaces and reserved command names without ambiguity; provide an explicit unambiguous path form when needed. Keep granular hunk/file terminal review where supported.
- `/review accept` applies the current pending snapshot in scope once. `/review reject` discards only the current pending snapshot, never published work, and requires explicit confirmation tied to that exact snapshot. Neither acts on unrelated Git/user files or changes file mode.
- `/review undo` addresses only the latest applied transaction. Require confirmation and use the journal/recovery path. Reverse safely against current content; do not blindly overwrite. If the target is stale or conflicts, fail closed and explain recovery options. Never discard unapplied proposals.
- Replace `/review yolo` with `/review skip`. This is a session-local persistent opt-in until explicitly turned off; define `/review on` as the off switch and, if retained, `/review review` as an explicit alias. The opt-in authorizes eligible newly started tasks to publish after successful completion without another per-task approval. It is not immediate publishing and must not sweep older outstanding proposals. Explicit `/review accept` and `/review reject` remain snapshot-bound and require confirmation.

### Safety invariants

Use one common publisher for explicit accept and skip-mode publication. Explicit accept/reject confirmation is bound to the exact current proposal snapshot, scope, and action; a mismatch requires fresh confirmation. Skip-mode authorization comes from the explicit session opt-in and successful completion of an eligible newly started task, not another per-task approval. Every publication, including skip-mode publication, must preflight paths, policy, baseline fingerprints, file type/content/mode, target, and current proposal; conflicts fail closed. Journal exact before/after state and transaction progress, recover incomplete work explicitly, and revalidate before replacements. Preserve dirty files, unrelated user changes, the existing Git index, and child staging boundaries. A failed partial multi-file publication must be recoverable and must not silently report success. Proposal rejection and confirmation must never toggle skip mode.

A proposal is staged agent work, not arbitrary workspace dirt. Descendant work remains a pending proposal with its origin and must pass the same authorization, conflict, and publication path. Repeated child runs, reopening, or recovery must not apply a proposal twice.

The old `/undo-edit` endpoint and old unguarded YOLO semantics are historical and are not primary endpoints in this contract.

## 2. Shell isolation and one-time escalation

- There is no `/sandbox` command and no dedicated model-visible approval/status tool. A shell call may optionally request escalation with a required reason after a credible, verified sandbox restriction. It may carry an opaque blocked-operation reference, but that reference is not an independently callable approval endpoint.
- No automatic retry after a restriction: the command may have partially changed state. Show the exact immutable command, working directory, requester, reason, and requested scope/warning.
- Present distinct one-time choices: narrowly scoped path and/or host access once; or a clearly labeled full unsandboxed execution once. Do not conflate the latter with granular review. Full bypass can affect the original workspace and host.
- Approval must come from the genuine root user and bind to the exact operation, requester, session, and policy snapshot. Revalidate and consume once. Denial, cancellation, timeout, stale request, missing UI/backend, or disconnect fails closed. Never treat model-generated text as consent, persist a grant, automatically fall back to a host, or broaden a grant/profile/policy implicitly.
- In Pi’s terminal, use keyboard selection with Enter/Esc and no typed reply. In Zed, use clickable permission buttons. ACP request choices are `allow_once` and `reject_once`; queued requests, decline, and disconnect fail closed.
- This repository’s reference to `pi-sandbox` is for the one-time escalation UX concept only. Do not copy persistent grants or a persistent toggle. No dependency or installation changes are implied.

## 3. Profiles and Zed session configuration

- Preserve existing `/profile` operations already present in the product (including show, switch, create, duplicate, reload, and applicable management endpoints). Bare `/profile` shows the selected/effective profile. Add `/profile list` and `/profile ls` as list forms.
- Terminal and ACP must use the same enforceable selected/effective-profile service. Effective permissions are constrained by workspace policy and inherited parent ceilings. Enforce the effective policy on every direct and indirect gateway call, regardless of whether a tool is visible to the model. A model cannot elevate itself or a child.
- Require an actual named Pi Profile dropdown in Zed’s ACP session configuration toolbar wherever the client supports it. Implement through negotiated `session/configOptions` and `session/set_config_option` support. A Pi profile is not a Zed built-in profile; preserve all other ACP/Zed option controls. If the client does not support the needed configuration UI/protocol, report it as unsupported rather than claiming the dropdown exists or simulating it.

## 4. Agents, subagents, review ownership, and navigation

Agents and subagents are one logical feature; this contract does not dictate unrelated source layout changes.

- Preserve model-facing spawn and recall, blocking and background execution, and existing useful lifecycle semantics. Keep `/agents` as a full-screen convenience and `/agents status` as a fallback. Remove any existing `/subagents` user endpoints; do not retain or add `/subagents` commands or a sidebar.
- Enforce exactly three levels: root → subagent → child (two delegation hops). Enforce the depth at runtime and hide/disable delegation for leaf children. Models own their direct children; the user may focus owned descendants.
- Preserve stable child identity, history, and copy under the same root across restart. A resumed task gets a new run identity. Revalidate current authority before resuming. If state is missing or cannot be resumed, report it; do not silently restart or duplicate work.
- Child and descendant edits appear as pending proposals in the parent review, with origin. The root can see outstanding descendant proposals. Route all changes through authorized staged review, conflicts, and publication; never write directly into the parent or use silent last-wins merging.
- Retain the Pi default Claude-style inline tool/notification cards and keyboard navigation. Opening a child focuses its full-screen conversation and its own composer. Switching focus must not replace the native root session and must preserve the root draft and anchor. The user can prompt a running or settled child using defined steering/resume semantics.
- Zed first release: capability-negotiate inline progress/cards and open-transcript behavior, using full-screen where supported. Without child support, provide meaningful tool status, progress, and results. Allow the user to ask the parent to relay instructions to the exact persisted subagent identity and its context; queue input or resume that same child as appropriate. If that identity/context is missing or cannot be resumed, report that state and do not substitute or silently create another child. Do not require direct Zed child chat, a separate-thread workaround, a custom sidebar/panel, or a Zed patch/fork.
- Do not claim every ACP client/build negotiates child support. Keep baseline behavior useful with stable ACP clients. `pi-subagents` is a pattern reference for inline cards, FleetView, and resume only; add no dependency, scheduling/workflow feature, or extra user command as a consequence.

## 5. Steering and interruption

- A normal send while the focused conversation is generating becomes a queued follow-up.
- Offer an explicit **Steer** action for delivery at the next safe decision boundary and an immediate **Interrupt and send** action that sends only the selected message after the runner confirms stop. Provide keyboard and, where available, mouse affordances.
- Permit editing or cancelling unsent queued items. Retain other queued entries through an interrupt; resume normal draining afterward. Do not rewind already applied edits.
- Do not add `--agent ID`. Do not claim control over Pi’s private root input queue or the ability to retract input already handed to Pi. Use public Pi APIs. Own a pre-dispatch queue only where required and supportable; reject unsupported operations and report their real state rather than claiming delivery.
- In Zed, support native queue edit/remove and Send Now. Zed documents boundary steering for Zed Agent; do not guarantee Pi option injection or equivalent semantics. Gracefully expose only operations verified for the adapter/client.

## 6. Context attachments and repository map

- Preserve existing Pi context attachment behavior.
- ACP may send standard content when the negotiated protocol/client supports it. This does not create a Pi attachment picker or automatically capture a live thread.
- Repository map remains deferred by default. Do not load or register it by default in Pi, the launcher, or ACP; default startup must have no repository-map command or side effect. Explicit native opt-in must support preview with repository-map alone. Attaching to the next prompt requires the registered native context-attachments input consumer; without it, preview must not queue an attachment. Readiness must not depend on repository map.

## 7. ACP gateway contract

The existing ACP v1 baseline is tested with a fake stdio client and an offline provider. Scoped review status and preview are read-only by default. Stock Zed command routing, the profile dropdown, and confirmation UI remain unverified. Production ACP history reopen (`session/load` and `session/resume`) is disabled; offline display replay does not verify safe model-context restoration. Baseline progress/status cards do not verify native anchored child cards or navigation. These limits do not change the target or acceptance criteria.

- Use stable ACP v1-compatible base behavior. Negotiate optional child-session features; do not make core review, policy, profile, or shell safety depend on beta/RFD capabilities.
- Explicitly verify the adapter’s slash-command/status support, typed diffs or read-only preview, and explicit confirmation/permission. Do not equate pending staged proposals with Zed’s native live-edit hunk Keep/Reject controls. Do not send writes that bypass shared policy or review.
- ACP permission requests use the exact `session/request_permission` method. Provide clickable one-time choices for a narrowly scoped allow and reject, with no typed reply. Bind each choice independently to the exact operation and requested scope. Offer full unsandboxed once only as a separate, clearly labeled choice when the UI can reliably distinguish and bind its much broader scope; omit that choice rather than risk confusing it with narrow approval. Queue, decline, timeout, cancellation, stale identity, and disconnect all fail closed.
- ACP operates under Pi’s trust and sandbox policy. It does not inherit Zed’s local execution policy and must not be described as magic built into stock Pi or stock ACP adapters. Capability absence must result in an honest useful fallback.

Protocol and product references:

- [ACP session config options](https://agentclientprotocol.com/protocol/v1/session-config-options)
- [ACP tool calls](https://agentclientprotocol.com/protocol/v1/tool-calls)
- [ACP slash commands](https://agentclientprotocol.com/protocol/v1/slash-commands)
- [ACP subagents RFD](https://agentclientprotocol.com/rfds/subagents)
- [Zed ACP permission UI change](https://github.com/zed-industries/zed/pull/66078)
- [Zed agent panel](https://zed.dev/docs/ai/agent-panel)
- [Pi subagents package patterns](https://pi.dev/packages/@tintinweb/pi-subagents)
- [Pi sandbox package UX reference](https://pi.dev/packages/pi-sandbox)

## 8. Verification and acceptance plan

Tests must distinguish mocked protocol/UI behavior from real terminal and OS enforcement. Use isolated fixtures, settings, histories, and caches with an offline scripted provider. Do not require tokens, alter authentication, download dependencies, or call a live provider for these tests.

### Standalone native loading

For each native entry, use the installed SDK with default discovery disabled and a copied-source fixture whose only extension directory is the selected feature. Verify a meaningful feature action as well as startup, absence of sibling endpoints, and preservation of shared enforcement. Verify the default bundle and saved-state transitions separately.

### Real stock Pi TUI (pseudo-terminal, keyboard-driven)

Existing RPC integration tests using the real SDK and a scripted model are useful but are not real stock-Pi TUI coverage. Drive the installed Pi TUI through a pseudo-terminal and keyboard input; do not substitute a custom launcher/root. Verify:

1. Review status is limited to scoped agent proposals, classifies added/modified/deleted/renamed paths, leaves index and unrelated Git edits untouched, and handles spaces/reserved path names. Verify snapshot-bound explicit accept/reject confirmation, and verify skip-mode session opt-in permits eligible successful new tasks without per-task approval while retaining publication preflight/conflict/journal checks.
2. Explicit accept and reject are snapshot-bound and one-time; reject confirms and preserves published/user files. Undo reverses only the latest applied transaction, preserves disjoint later edits, and fails closed on stale/conflicting state. Inject partial failure/recovery.
3. Skip mode is session-local, never immediately publishes or sweeps old proposals, publishes only a successful newly started task through common preflight/journal, and turns off explicitly.
4. Nested children respect depth and ownership, publish only as attributed proposals, and resume after root restart with stable ID/history and a new run identity without duplicate work. Exercise missing/corrupt state.
5. Keyboard approval offers deny and narrowly scoped allow-once, binds to the exact command/requester/session/policy, and fails closed on Esc/timeout/staleness. Verify full unsandboxed choice is separate and explicit.
6. Interrupt-and-send sends only the selected message after stop; other queued items remain, and unsent items can be edited/cancelled. Unsupported Pi APIs do not produce false success.
7. Existing attachments still work. The repository-map package is neither loaded nor invoked by default and readiness does not depend on it. Assert that neither `/subagents` nor any prompt/instruction directing users to that removed command appears in the shipped command registry, help, or user-facing prompts.

An ad hoc PTY run has verified launch/Write and typed `/profile show` listing callable subagents; it timed out before confirming `/agents status`. This is partial evidence only, not acceptance.

### ACP stdio fake-client tests

Use a deterministic fake ACP client over stdio. Verify clean protocol output (no logs on protocol stdout), config option list/set and unsupported capability behavior, `session/request_permission` narrow/full/reject choice binding (including omission of full bypass when scope cannot be distinguished), decline/queued/disconnect failure, typed diffs or read-only preview and explicit confirmation, no writes outside shared policy, nested lifecycle with child capability present and absent, exact child identity/context relay and resume behavior, and fallback status/progress/results. Confirm child chat is not falsely advertised when unavailable.

### Zed and operating-system smoke tests

- In actual stock Zed, smoke-test `/review` command routing, scoped status, staged-proposal preview, and explicit accept/reject confirmation. If Zed cannot safely present the scoped staged review or confirmation UI, the adapter must fail closed or remain read-only; do not route these commands to unrelated Zed live-edit hunk controls. Also smoke-test the real Pi Profile dropdown wherever supported, clickable narrow/full/reject permission choices with correct independent scope binding (omit full bypass when UI cannot distinguish it), progress/cards, transcript opening/fallback, and preservation of other session options. Fake-client success is not proof of stock Zed UI behavior.
- Test macOS Seatbelt and Linux Bubblewrap enforcement on their respective operating systems: denied-by-default network, scoped filesystem behavior, denied operation, one-time scoped approval, and full-bypass warning. Simulated approval tests are not proof of OS confinement. Live OS-level enforcement remains unverified until these matrix runs pass.
