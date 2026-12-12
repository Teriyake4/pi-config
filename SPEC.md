# Native Pi integration: canonical product contract

**Status** · Normative target specification; not a claim that these capabilities are already shipped.
**Detailed contract** · [Native Pi and ACP specification](.plans/pi-native-acp-spec.md)
**Boundary** · Use ordinary installed `pi` as the product. Pi owns the root session, terminal UI, authentication/models, settings, and history. Do not add a replacement launcher or sidebar. ACP is an optional adapter/client surface, not a prerequisite for using the terminal product. The managed-host plan below is retained as historical design context only; its managed root, launcher, sidebar, container, and always-on repository-map proposals are superseded and are not current requirements.

## Current native edit-review behavior

The following describes implemented native Pi root behavior; it is separate from the staged proposal contract below. Load the default native feature set (which includes `edit-review`) in the Pi TUI to start a live root session. Root `write` and `edit` operations update project files immediately and record their owned before/after state. Review is the default; session-local `/review skip` is off by default and only applies to eligible future successful tasks. The live menu puts **Review Changes** first, then **Keep All** and **Reject All**, followed by per-file choices; each file menu lists Review, Keep, Reject, then Back. Live Keep/Reject selections are explicit and immediate: Keep records metadata without rewriting current bytes; Reject restores selected owned changes only if current content still matches, and refuses to overwrite a later save. A multi-file or multi-hunk decision is one journal group; `/review undo` attempts only the latest still-undoable live decision group and fails closed on conflict. Staged-mode undo keeps its confirmation flow.

Review opens selectable text modification hunks where supported. Binary and rename changes, and changes without eligible text hunks, are whole-change-only. In the live panel, `y`/`d` immediately Keep/Reject the focused live file or hunk, while `Y`/`D` act on selected live changes; staged descendants remain separately confirmed. Space/`x` toggles selection, `a`/`n` selects all/none, `e` edits a live text-hunk replacement in an available Vim/Neovim, `v` opens a read-only diff, `r` refreshes, and `q`/Escape closes. `j`/Down and Up move focus; Enter does not decide a live change. See the edit-review README for full terminal controls.

Only authorized root `write` and `edit` operations participate in direct live editing; allowed writes/edits do not prompt. The shipped default set includes `sandbox`, which makes eligible built-in Bash calls approval-gated by policy. No-prompt Bash/interactive `!` is limited to a newly created, qualified persistent Pi TUI root with `sandbox` absent and an effective selected policy that allows the command; it still uses the native command backend with networking off. Resuming a saved session does not rewrite policy; older prompt-only policies are not migrated.

Writable command views require a workspace broker and supervisor with live-view support, completion proof, and verified exit. On Linux, eligible commands use a fresh dense private writable view from permitted current project files and promote eligible deltas only after verified normal termination and process cleanup; sparse writable Linux is unsupported. On macOS, newly qualified sparse roots get fresh bounded read-only command views, while dense compatibility roots use a saved read-only mirror. Cancellation before durable command-promotion admission transfers no command output; after admission, late cancellation cannot interrupt the admitted batch. Direct live writes and eligible writable-command output can create missing nested parents through journaled directory intents; rejection removes only owned directories that remain empty and unchanged, and Undo can restore safely parked directories. Empty-directory-only Bash output is unsupported. Git administrative metadata (including `.git`) is excluded, and new outputs classified as Git-ignored by sealed pre-command rules are not transferred. Already included files are still handled as file deltas even if an ignore pattern matches them.

Newly qualified macOS native live roots use sparse workspace backing and fresh, bounded, read-only per-command views; dense compatibility roots use the saved read-only mirror, which must match permitted project files at launch and is not continuously refreshed. The effective command `TMPDIR` is private scratch, not project output. Sparse qualification is limited to supported exact path/name cases; macOS exact lookup checks spelling and identity component by component, and unsupported or unverifiable creation names fail closed (APFS, or portable ASCII names on HFS+). Linux uses the dense fresh private writable path; sparse writable Linux is unsupported. Native binding protocol 7 is required. The command deadline covers backend preparation, process execution, and waiting for supervised tracked teardown before the backend reports completion. Expiry initiates teardown, but does not guarantee teardown completes by that deadline. The deadline excludes earlier authorization and memory-mode staging, and later promotion, scratch deletion, and retention handling. Retained state is not automatically recovered. This is cooperative behavior, not hard synchronous cancellation, cleanup, or OS enforcement. Native review does not write the Git index. Checkout startup binding uses `HEAD`/ref/commit, not index timestamps; explicit strict worktree preparation separately preflights the index. External commands may modify the index; preservation and Git atomicity are not promised.

This live behavior does not retroactively capture other changes. Existing staged sessions continue to use staged review/publication. ACP remains staged/read-only by default. Descendant changes remain staged and cannot currently publish into the live root. The active checkout binding checks real `HEAD`, symbolic ref, and resolved commit before and after exchanges; it does not use index timestamps. It blocks review across detected checkout/branch changes, but does not make exchanges atomic with Git or external commands. Forward recovery may abandon a journal only when evidence proves no mutation occurred; otherwise it preserves the journal and does not retry a potentially destructive operation automatically. These limits are current implementation facts, not a replacement for the target requirements below.

## Normative summary

- **Standalone native extensions.** Each native extension must load and perform its own feature under ordinary `pi -ne -e <feature-entry>` with only its feature folder and shared core available, in addition to normal installed dependencies. No sibling extension files or registration may be required. Optional integrations may compose when both extensions are loaded; loading one must not implicitly register another or weaken shared policy.

- **Review and publishing.** `/review` reviews all pending agent proposals in the focused chat, including applicable descendant proposals. `/review status` lists only those proposals’ added/modified/deleted/renamed paths, never raw diffs or unrelated Git edits, and never touches the index. `/review <file-path>` scopes review to one file with unambiguous handling of spaces and reserved names. `/review accept` applies the current scoped snapshot once; `/review reject` discards only that pending snapshot after explicit confirmation. `/review undo` reverses the latest applied transaction only when safe, with confirmation and a journal; stale/conflicting state fails closed. Preserve granular review where available. Rename `yolo` to `/review skip`: session opt-in authorizes eligible newly started tasks to publish after successful completion without another per-task approval; it does not publish immediately or sweep old proposals. Explicit `/review accept` and `/review reject` remain snapshot-bound and require confirmation. Every publication retains common preflight, conflict checks, and journal/recovery. Define `/review on` (and `/review review` only as an explicitly defined alias) to turn it off. Never alter unrelated files, mode, dirty work, or the Git index.
- **Execution trust.** Keep macOS Seatbelt/Linux Bubblewrap confinement and deny network by default. No `/sandbox` control or dedicated approval/status model tool. Explicit escalation is a single optional shell-call parameter with a required reason after a credible, verified restriction; no implicit retry. Offer exact-command, immutable, one-time choices for narrowly scoped path/host access and separately labeled full unsandboxed execution. Bind each clickable choice independently to its exact scope, operation, requester, session, and policy; revalidate and consume once. Omit full bypass if the UI cannot distinguish its broader scope from narrow access. Cancellation, timeout, stale/missing UI or backend, or absent approval fails closed. Never grant from model text, persist grants, auto-fallback to hosts, or expand policy. Full bypass can affect the original workspace/host and is not granular review. Pi and trusted in-process extensions/startup/auth are not OS-confined. Further sandbox feature work is postponed; existing execution policy is unchanged and this target still applies.
- **Profiles.** Preserve existing `/profile` endpoints and add the bare current-profile display plus `/profile list` and `/profile ls`. Terminal and ACP use the same enforceable selected/effective-profile service and inherited parent ceilings; enforce it on every direct and indirect gateway call regardless of tool visibility, and never allow model self-elevation. Require an actual Zed Pi Profile dropdown backed by negotiated session configuration wherever supported, distinct from Zed built-in profiles and preserving other options; otherwise expose the unsupported capability honestly.
- **Agents.** Treat Agents and subagents as one product feature, with no sidebar; remove existing `/subagents` user endpoints (not merely avoid adding new ones). Keep `/agents` full-screen convenience and `/agents status` fallback. Preserve model spawn/recall and blocking/background behavior. Enforce root → subagent → child maximum depth at runtime and hide delegation from leaves. Persist resumable descendants under the same root with stable identity/history and new run identity; revalidate authority and never silently restart or duplicate a missing run. Descendant edits remain attributable pending proposals and route through authorized staged review, conflict handling, and publishing—not direct writes or last-wins. Pi uses inline tool/notification cards and keyboard navigation to each child’s full-screen conversation/composer while preserving the root draft/anchor. Zed’s first release is capability-negotiated inline progress/cards/open transcript (full screen where supported), with useful status/progress/results fallback; a user can ask the parent to relay instructions to the exact persisted subagent identity and context; queue or resume that same child as appropriate, and report missing/unresumable state rather than replacing it. Direct Zed child chat, a separate-thread workaround, custom panel/sidebar, or Zed fork are not requirements.
- **Steering.** Normal sends during generation queue a follow-up for the focused conversation. Provide explicit next-safe-boundary **Steer** and immediate **Interrupt and send after confirmed stop**, plus edit/cancel for unsent items. Only the selected interrupt message is sent on stop; retain other queued entries for normal draining. No rewind edits and no `--agent ID`. Respect Pi’s public API: do not claim to retract handed-off input or own Pi’s private root queue. Reject unsupported operations honestly. Zed supports native queue edit/remove and Send Now; its documented boundary-steering behavior is for Zed Agent, so do not promise Pi option injection.
- **Attachments and repository map.** Preserve existing Pi context-attachment behavior. ACP uses standard content only where negotiated; it does not imply a Pi picker or automatic live-thread capture. Repository map remains deferred by default in Pi and ACP: no default command or side effect, and no readiness dependency. Explicit native opt-in must support preview with repository-map alone; attaching to the next prompt is optional and requires the registered context-attachments consumer.
- **ACP boundary.** An ACP v1 baseline is tested with offline stdio fixtures and review is read-only by default. Stock Zed behavior remains unverified, production ACP history reopen is disabled, and native anchored child cards are not verified by the baseline status cards. Use shared services, not clipboard or transcript scraping; target stable v1-compatible behavior and negotiate child capabilities. Explicitly verify stock Zed `/review` routing, scoped status, staged-proposal preview, and explicit accept/reject confirmation. If safe review/confirmation UI is unavailable, fail closed or remain read-only; fake-client success is not Zed proof. Pending staged edits are not Zed native hunk Keep/Reject for live edits; no write may bypass policy. ACP uses clickable `session/request_permission` choices bound separately to narrow allow-once and reject; offer full unsandboxed once only when distinctly labeled and scope-bound, otherwise omit. No typed replies; queued requests, decline, and disconnect fail closed. ACP runs within Pi’s trust/sandbox boundary, not Zed policy and not stock-adapter magic.
- **Acceptance.** Strengthen tests with real stock Pi TUI keyboard driving in isolated fixtures/caches and scripted offline providers; existing RPC + scripted-model integration is not real TUI coverage. Test review/publish/undo/reject, nested restart/recall, keyboard approval denial/allow-once, selected interrupt with queue preservation, and absence of repository-map effects. Add fake ACP stdio coverage for options, permissions, diffs, negotiated/absent capabilities, clean output, and nested lifecycle, then actual stock Zed smoke tests for `/review` routing/status/preview/confirmations, the Pi Profile dropdown wherever supported, permission buttons/cards, and safe read-only/fail-closed behavior. Fake-client success is not Zed proof. Test Seatbelt and Bubblewrap OS enforcement separately from simulated approval tests. Live OS enforcement remains unverified until those platform runs pass. Never download, prompt, authenticate, or call a provider for documentation work.

The detailed requirements, edge cases, upstream references, and verification plan are in the companion. Everything below this point is retained historical material, not a current implementation plan. In particular, its managed launcher/root, container recommendation, sidebar, `/review` pseudocode, review/YOLO behavior, and repository-map-on-use proposal do not override the normative contract above. Other useful historical details may inform implementation only where consistent with the contract.

---

# Historical: Pi managed-agent harness implementation plan

**Status** · Superseded proposal; retained for history and reusable detail only.
**Original scope** · Eight local extensions for a managed Pi terminal harness. This is not the current product contract.
**Original companion** · [Earlier Pi agent harness specification](https://chatgpt.com/library?file_id=libfile_3e8883fea46881918eecde1b0fa944b9&account_id=personal)

The proposed layout is one Pi package with eight extension entry points and shared workspace and session modules. File names, commands, and application interfaces below are implementation proposals. Pin the Pi version used for development so changes to its RPC and TUI behavior can be tested before upgrades.

## Language choice

| Approach | Where it fits |
| --- | --- |
| **TypeScript throughout (recommended first)** | Pi loads TypeScript extensions in process. Use its native APIs for tools, lifecycle events, session context, and TUI components. Start with a TypeScript adapter around the container runtime and a TypeScript repository index. |
| **TypeScript extensions with a Rust helper** | Viable for a native sandbox runner or an indexer that needs a dedicated binary. Keep the Pi-facing code in TypeScript and use a versioned request/response protocol over standard input and output. Add the Rust binary when platform requirements or profiling justify it, and package it for the supported operating systems. |
| **Standalone Rust client** | Viable over Pi’s JSONL RPC protocol if you want to own the frontend. Budget for a separate terminal UI and composer. Pi’s native custom components and autocomplete are unavailable to RPC clients. |

Keep the execution and indexing adapters language-neutral at their interfaces. The pseudocode uses TypeScript-like notation. Objects such as `workspace`, `supervisor`, and `runners` denote code to implement in this package. Pi-specific calls belong in the relevant adapter.

## Foundation and delivery order

| Milestone | Deliverable | Exit check |
| --- | --- | --- |
| 0. Integration spikes | Verify sandbox routing, child RPC, sidebar layout, and native message queues against the pinned Pi version. | A real Pi session runs a sandboxed command, a child surfaces an approval, and the TUI experiment determines how to host the sidebar. |
| 1. Local editing | Sandbox, tool profiles, and edit review. | A single agent edits and tests in isolation. The user applies and undoes one hunk in a dirty Git checkout and in an ordinary folder. |
| 2. Delegation and control | Subagents, steer and interrupt, and the Agents view. | Two blocking children run concurrently, one pauses for approval, and the user steers the other from its expanded transcript. |
| 3. Context | Context attachments and repository map. | One prompt uses a pinned snapshot of a running thread and a map generated for the selected working copy. |

Create two shared modules before building feature-specific UI.

- **Workspace module** (`core/workspace`) owns approved roots, working-copy creation, policy evaluation, command execution, and the version checks used to publish changes. Identify a file by workspace, root, and relative path. Keep the approved destination and the worker’s staged copy distinct.
- **Session supervisor** (`core/sessions`) owns stable agent IDs, ownership, worker routing, session state, and approval request IDs. Let Pi own transcripts. Persist harness metadata, event references, and undo records in a private local store. A local SQLite database is a practical default for transactional metadata. Keep larger snapshots and transcripts in files.

Use a managed launch path for the interactive root and its child workers. Pin the resource loader and tool configuration so the sandbox and profile rules apply from startup, including to session context and resources loaded before the first tool call. Use test fixtures and a scripted model for deterministic scenarios, then run an end-to-end smoke test against the pinned Pi version.

## 1. Edit review

**Entry point** · `extensions/edit-review`  
**Proposed controls** · `/review`, `/undo-edit`, and a session review/YOLO toggle  
**Depends on** · Workspace module and sandbox

1. **Capture the working baseline.** Provide a Git adapter with a broker-managed detached worktree and a plain-directory adapter with a temporary working copy. Defer checkout in the Git adapter and populate only permitted files. Use the directory adapter when the repository has no commit yet. Seed both from the files actually visible on disk, including permitted untracked files, and capture file type, mode, and content fingerprints. Keep the user’s Git index untouched. Keep separate staging and publish paths for any additional roots the user approves.
2. **Build one diff pipeline.** Compare the captured baseline with the staged workspace after tool changes or before review. Use the same comparison for Git and plain folders, including command-generated changes. Represent additions, deletions, modifications, and renames, with hunk selection for text changes and whole-file selection for binary files and renames. Treat a rename as a display convention over related path changes so its two destinations can be validated together.
3. **Apply only the selected changes.** In the review UI, show the current proposal and selected scope. Revalidate the destination and policy immediately before writing. Preflight every selected path, record a pending transaction, write the selection, then mark it applied. Where possible use atomic per-file replacement and record recovery information for a partial multi-file failure. Recompute the remaining proposal against the newly accepted baseline. If the staged draft changes while the panel is open, require a refresh before applying.
4. **Implement undo and YOLO through the same publisher.** Journal exact before/after content and metadata for each acceptance. Undo via a reverse patch against the current contents, retaining later changes when the reverse patch applies cleanly and opening a conflict when it overlaps. YOLO publishes at a task boundary with the same preflight and journal. Recover incomplete operations explicitly when reopening a session.

### Pseudocode

```ts
function proposal(agentId) {
  const copy = workspace.stagedCopy(agentId)
  return diff(workspace.reviewBaseline(agentId), copy.snapshot())
}

async function accept(agentId, proposalRevision, selection) {
  return workspace.withPublishLock(workspace.publishTargetId(agentId), async () => {
    const currentProposal = proposal(agentId)
    requireSameRevision(proposalRevision, currentProposal.revision)
    const changes = selectChanges(currentProposal, selection)
    const destinations = await workspace.readPublishTargets(agentId, changes.paths)
    requireMatchingBaseline(changes, destinations)
    const writes = applySelectedHunksInMemory(changes, destinations)
    return publish(agentId, writes, destinations, "accept")
  })
}

async function undo(agentId, journalId) {
  return workspace.withPublishLock(workspace.publishTargetId(agentId), async () => {
    const entry = journal.requireAppliedEntry(agentId, journalId)
    const current = await workspace.readPublishTargets(agentId, entry.paths)
    const writes = reverseChanges(entry.before, entry.after, current)
    requireNoConflicts(writes)
    return publish(agentId, writes, current, "undo", journalId)
  })
}

async function publish(agentId, writes, expected, kind, undoOf?) {
  await policy.requirePublishPermission(agentId, writes.paths)
  const transaction = await journal.recordPending({ kind, expected, writes, undoOf })
  // Check expected contents again before each filesystem replacement.
  await workspace.applyOrRecover(transaction)
  await journal.commitAndUpdateReviewBaseline(agentId, transaction, {
    rebaseStagedDraft: kind === "undo"
  })
}

onTaskSettled(agentId => {
  if (reviewMode(agentId) === "yolo") {
    const draft = proposal(agentId)
    return accept(agentId, draft.revision, draft.allChanges)
  }
})
```

**Tests** · Accept and later undo disjoint hunks in both workspace types. Preserve a dirty checkout, its index, and unrelated editor changes. Cover additions, deletions, binary files, renames, concurrent child results, command-generated files, permission changes, and an injected failure halfway through publishing.

## 2. Sandbox

**Entry point** · `extensions/sandbox`  
**Depends on** · Workspace module, managed launcher, and a command backend

1. **Implement one policy evaluator.** Given an agent, operation, target, and policy revision, return allow, prompt, or deny. Distinguish read, write, command execution, and command networking. Resolve targets against approved roots and enforce the same policy in file reads, workspace staging, file suggestions, and command dispatch. Exclude protected files and credentials from the staged workspace and the command environment.
2. **Choose and verify the first backend.** Prototype a container command runner on the development platform. Mount only permitted staged paths, with read-only mounts for scopes the profile can read and writable mounts for scopes it can edit. Use a prebuilt project image and a restricted environment, keep model authentication in the host Pi process, and apply the network-off setting to the command container. Keep the user’s home, shared Git metadata, and runtime control sockets outside the command environment. When a Git workflow needs metadata, let the trusted workspace module manage it or use metadata created solely for that staged copy. Preserve the same backend interface for other operating systems or runtimes.
3. **Route every harness tool through the policy.** Provide policy-backed file, search, and shell operations. Cover Pi’s interactive shell path and indirect tool calls as well as direct model calls. Load trusted extensions through the managed configuration and expose third-party tools only after they have an explicit execution route and capability declaration. If the backend is unavailable, surface the error and block the affected call.
4. **Wire approvals.** Pass the requesting agent, operation, target, and policy revision to the supervisor or root UI. Pause the specific operation, then re-evaluate its target and policy when approved. Close pending approvals on cancellation or worker exit and record their outcome.

### Pseudocode

```ts
async function dispatch(agentId, toolName, args, signal) {
  const tool = registry.requirePolicyBackedTool(toolName)
  const request = { toolName, ...await tool.describeOperation(agentId, args) }
  let policySnapshot = policies.effective(agentId)
  let target = await workspace.resolveTarget(request)
  const decision = policySnapshot.evaluate(request, target)

  if (decision === "deny") throw new PermissionError(request)

  if (decision === "prompt") {
    const approval = await approvals.request({ request, target, policySnapshot }, signal)
    policySnapshot = policies.effective(agentId)
    target = await workspace.resolveTarget(request)
    // Bind the approval to this operation, target, and policy revision.
    policies.consumeApprovalOrReject(approval, request, target, policySnapshot)
  }

  if (tool.kind === "command") {
    return commandBackend.run({
      command: request.command,
      cwd: workspace.mappedWorkingDirectory(agentId),
      mounts: workspace.scopedMounts(agentId, policySnapshot),
      env: commandEnvironment.allowlisted(agentId),
      network: policySnapshot.commandNetwork,
      signal
    })
  }

  return tool.executeOnStagedTarget(target, args, signal)
}

bindModelToolsTo(dispatch)
bindInteractiveShellTo(dispatch)
bindIndirectToolCallsTo(dispatch)
```

**Tests** · Verify protected files never enter the staged copy, read tools, suggestions, or session context. Cover symlinks, an unavailable backend, denied command networking with hosted model connectivity, a timed-out command and its subprocess, and matching enforcement in review and YOLO modes.

## 3. Tool profiles

**Entry point** · `extensions/tool-profiles`  
**Proposed control** · `/profile` to switch, create, or duplicate a profile  
**Depends on** · Sandbox policy evaluator and the harness tool registry

1. **Define a versioned profile format.** Store tool capabilities, readable and writable root rules, command network setting, and approval rules. Use stable profile IDs separate from display names. Seed Write with the enabled policy-backed tools, Ask with an explicit read allowlist, and Minimal with an empty tool set. Keep custom profiles in the user’s local harness settings.
2. **Validate and activate.** Resolve the profile against workspace permissions and the parent’s permission ceiling. Display the resulting profile in the TUI and persist the selected ID with the session. Validate edited profile files before activation and report invalid fields or missing tool names. When a profile changes, apply the new revision to subsequent work and re-check pending approvals.
3. **Enforce at dispatch.** Update Pi’s active tool list for model visibility. Guard actual execution separately, including nested calls. Pi documents indirect availability for certain codemode and deferred tools even after active-list changes. Disable indirect dispatch in a restricted profile until it can enforce the same per-call rules. In Minimal, continue to resolve explicit user attachments under the workspace’s read policy.

### Pseudocode

```ts
const builtIns = [
  profile("write", { tools: "enabled-policy-backed-tools" }),
  profile("ask", { tools: ["read", "list", "search"] }),
  profile("minimal", { tools: [] })
]

function saveCustomProfile(draft) {
  const profile = validateProfile(draft, registry.capabilities())
  return profileStore.upsert(profile)
}

async function activateProfile(agentId, profileId) {
  const selected = profileStore.require(profileId, builtIns)
  const effective = policies.resolve({
    selected,
    workspace: workspace.policyFor(agentId),
    parentCeiling: supervisor.parentPermissionCeiling(agentId)
  })

  await policies.install(agentId, effective)
  // Internally calls Pi's setActiveTools for model visibility.
  runners.for(agentId).setVisibleTools(registry.directToolsAllowedBy(effective))
  registry.setIndirectPolicy(agentId, effective)
  await approvals.recheckPendingFor(agentId, effective.revision)
  sessionMetadata.setProfile(agentId, selected.id)
  views.emitProfileChanged(agentId, selected.name)
}
```

**Tests** · Create, duplicate, switch, and reopen a custom profile. Verify Ask cannot execute commands and Minimal exposes zero callable tools through direct or indirect paths. Verify a child cannot widen its inherited permissions without the appropriate user approval.

## 4. Subagents

**Entry point** · `extensions/subagents`  
**Depends on** · Session supervisor, working copies, policy-backed worker configuration, and edit review

1. **Create the worker adapter.** Launch child sessions with Pi RPC and persistent session storage. Carry each child’s model selection, policy ceiling, and working-copy reference into startup. Correlate RPC commands by request ID and drive state from session events. Use `agent_settled` to detect terminal task state, including when retries or follow-ups are pending. Keep tool or model text separate from protocol records.
2. **Implement ownership and scheduling.** Treat the root as level 1 and reject spawn requests from level 3. Expose the model tools `agent` (launch one child per call, or `resume` a settled one by name), `steer_subagent`, `get_subagent_result` and `list_models`; siblings launched by separate calls run concurrently. With `run_in_background: false` (default), return the child's result when it settles. With `run_in_background: true`, return immediately and deliver each result at the parent’s next safe decision boundary, or on its next input if idle. Persist results and deduplicate their delivery. Scope interruption to the selected child. Define a separate explicit subtree action if needed later.
3. **Track state and approval routing.** Persist agent ID, parent ID, task, Pi session reference, model, working copy, and state. Forward child approval requests to the interactive root independently of the blocking spawn call so the user can clear them while the parent waits. Resolve each request on the originating child.
4. **Resume sessions and integrate changes.** Launch a writing child from a snapshot of the parent’s permitted staged state. Publish the child’s reviewable diff back into the parent’s staged workspace only after applying the review and conflict rules. Reopen idle children with their persisted transcript and copy for follow-ups. After a harness restart, mark previously active workers interrupted and offer explicit resume with their preserved state.

### Pseudocode

```ts
async function spawnGroup(parentId, tasks, mode = "blocking") {
  require(supervisor.levelOf(parentId) < 3)
  const base = await workspace.snapshotPermittedState(parentId)
  const group = await supervisor.registerGroup(parentId, tasks, mode)
  const completion = Promise.all(group.children.map(child => startChild(child, base, mode)))

  if (mode === "async") {
    supervisor.trackInBackground(group.id, completion)
    return { groupId: group.id, childIds: group.childIds }
  }
  return { groupId: group.id, results: await completion }
}

async function startChild(child, base, mode) {
  const result = await supervisor.runAndCaptureOutcome(child, async () => {
    const copy = await workspace.createChildCopy(child, base)
    const rpc = await runners.startChild({ child, copy, model: child.model })
    // Route approvals independently of the parent spawn call.
    rpc.onApproval(request => approvals.forward(child.id, request))
    const settled = await rpc.promptUntilSettled(child.task)
    return { settled, proposal: await workspace.diffFromBase(child.id, base) }
  })

  // Key delivery by run ID so resumed children can report again.
  await supervisor.recordOutcome(child.runId, result, { notifyParent: mode === "async" })
  return result
}

async function followUp(childId, text) {
  const child = await supervisor.requireIdleChild(childId)
  const run = await supervisor.createRun(child)
  const runner = await runners.openExistingSession(child)
  return runner.promptRun(run, text)
}

onParentDecisionBoundary(parentId => supervisor.deliverPendingResultsOnce(parentId))
```

**Tests** · Run two blocking siblings, one asynchronous child, and one grandchild. Check the depth limit and separate working copies. Cover one child failing, overlapping changes, approval while the root is waiting, a follow-up after restart, and a single delivery of every asynchronous result.

## 5. Steer and interrupt

**Entry point** · `extensions/steering`  
**Depends on** · Session supervisor and an adapter for each supported runner

1. **Use Pi’s native input semantics.** Expose steer, follow up, and interrupt as distinct supervisor actions. Send input immediately if the selected agent is idle. If it is running, use Pi’s steering queue to guide the next response at its normal decision boundary. Use the follow-up queue for a request that should wait until the current task settles.
2. **Track delivery.** Route input to the interactive root or an identified child. Show queued, delivered, and cancelled states in the TUI. Use the runner’s session events to confirm delivery and keep blocking parents and their children controllable independently.
3. **Handle interruption separately.** For Esc-style interruption, clear queued input and restore it to the selected agent’s draft. Propagate cancellation to model streaming and sandbox commands. Close pending approvals, preserve completed tool results and staged changes, and mark the worker interrupted after the runner acknowledges the stop.

### Pseudocode

```ts
async function sendInput(agentId, intent, text) {
  return supervisor.withInputLock(agentId, async () => {
    const runner = runners.for(agentId)
    // The adapter uses Pi's prompt API with the requested streaming behavior.
    const receipt = await runner.submit(text, { whileBusy: intent })
    views.trackInput(agentId, receipt) // started or queued
    return receipt
  })
}

async function interrupt(agentId) {
  const runner = runners.for(agentId)
  await supervisor.withInputLock(agentId, async () => {
    const unsent = await runner.clearQueuedInput()
    views.restoreDraft(agentId, unsent)
    await approvals.cancelPendingFor(agentId)
    await runner.abortAndWait()
    supervisor.recordInterruption(agentId)
  })
}

onAgentEvent(event => {
  if (event.type === "input-delivered") views.markDelivered(event.agentId, event.id)
})

onSteer((agentId, text) => sendInput(agentId, "steer", text))
onFollowUp((agentId, text) => sendInput(agentId, "followUp", text))
```

**Tests** · Steer an idle agent and a running agent. Verify that steering affects the next response at Pi’s native boundary and that a follow-up waits for the current task to settle. Interrupt one blocking sibling, verify the others continue, and confirm unsent input remains available.

## 6. Agents view

**Entry point** · `extensions/agents-view`  
**Proposed control** · `/agents` and a sidebar toggle  
**Depends on** · Session supervisor event stream, approval routing, and steering actions

1. **Build a shared view model.** Derive the ownership tree, latest activity, pending approvals, and transcript by agent ID. Keep selected agent, focused component, and transcript scroll offset separate from agent state so changing layouts preserves position. Batch streaming redraws and scroll automatically only when the reader is already at the end.
2. **Start with the full-screen view and inline rows.** Use Pi’s custom TUI component surface for the full-screen tree and transcript. Render one compact, expandable child row per blocking group member in the parent chat. Use the same action to open the expanded view and focus the selected child from either entry point. For async children, add an expandable update when a result or approval arrives.
3. **Add the sidebar.** Verify during milestone 0 that the pinned Pi build can host a persistent side-by-side component while its chat editor retains focus. If the public hooks only support a custom view or overlay, use a minimal terminal layout integration for the persistent sidebar. Keep the layout change independent of agent state and command routing. Use the expanded view at narrow widths. Opening, expanding, and collapsing should preserve the selected child, transcript position, and parent draft.
4. **Wire actions to the selected agent.** Expose approval, steer, interrupt, and follow-up actions when valid for the selected state. Keep completed agents visible. Show task, status, model, and working directory in the expanded view.

### Pseudocode

```ts
const view = {
  layout: "hidden",
  selectedAgent: rootAgentId,
  scrollByAgent: new Map(),
  parentChatAnchor: null
}

supervisor.subscribe(event => {
  model.reduce(event)
  tui.scheduleRender()
})

function renderAgents(width) {
  const tree = model.ownershipTree(rootAgentId)
  const child = model.agent(view.selectedAgent)
  if (view.layout === "hidden") return null
  if (view.layout === "sidebar" && supportsSplit(width)) {
    return sidebar(tree, view.selectedAgent, child.status)
  }
  return fullScreen(tree, child, view.scrollByAgent.get(child.id))
}

function renderBlockingGroup(groupId) {
  const rows = model.group(groupId).children.map(child => ({
    task: child.task,
    status: child.status,
    activity: child.latestActivity,
    onExpand: () => openAgent(child.id, "expanded")
  }))
  return inlineGroup(rows)
}

function openAgent(agentId, layout) {
  saveCurrentAnchorAndScroll(view)
  view.selectedAgent = agentId
  view.layout = layout
  tui.scheduleRender()
}

function onAgentAction(action, value) {
  return actions.routeTo(view.selectedAgent, action, value)
}
```

**Tests** · Open the same running child from its inline row and the sidebar. Resize and expand while streaming and verify position and focus remain usable. Approve a blocked child from the expanded view, then return to the original parent chat position and draft.

## 7. Context attachments

**Entry point** · `extensions/context-attachments`  
**Depends on** · Workspace read policy and a read-only session index

1. **Integrate with the composer.** Extend Pi’s autocomplete provider for file and `@thread` suggestions. Where the built-in path provider would reveal restricted metadata, pass candidates through the workspace’s scoped listing and use its completion behavior for permitted paths. Support Tab, paths with spaces, and a file range. Display a removable draft reference before sending.
2. **Resolve files at send time.** Re-check read permission, resolve the exact file or range, and bound attachment size. Include path and range as provenance. Feed resolved content into Pi’s prompt context exactly once, with the visible reference kept in the conversation record. Avoid allowing native `@path` processing to load a second, unmanaged copy.
3. **Add thread snapshots.** Suggest accessible local sessions with title, workspace, and running status. Read the selected thread’s completed transcript entries through a chosen entry ID. Start with visible user and assistant messages, with tool arguments, tool results, and original attachment bodies excluded by default. Reapply source and destination access rules before resolving any referenced material. Bound the capture by size and mark any truncation. Store the snapshot and its source reference in the receiving session. Refresh creates a new snapshot while the source thread continues running.

### Pseudocode

```ts
async function suggest(input, sessionId) {
  if (input.kind === "thread") {
    return sessionIndex.findVisibleThreads(sessionId, input.query)
      .map(thread => threadOption(thread.id, thread.title, thread.workspace, thread.status))
  }
  return workspace.completeReadablePaths(sessionId, input.query)
}

async function captureThread(receivingId, sourceId, endpoint?) {
  await threadPolicy.requireReadable(receivingId, sourceId)
  const through = endpoint ?? await transcripts.lastCompletedEntry(sourceId)
  const messages = await transcripts.readVisibleMessagesThrough(sourceId, through)
  const capture = limitSize(messages, attachmentBudget(receivingId))
  return attachments.storeSnapshot(receivingId, { sourceId, through, ...capture })
}

async function onSend(sessionId, draft) {
  const blocks = []
  for (const ref of draft.references) {
    if (ref.kind === "file") {
      const file = await workspace.readAllowedFile(sessionId, ref.path, ref.range)
      blocks.push(boundedFileBlock(file, attachmentBudget(sessionId)))
    } else {
      blocks.push(await attachments.readAuthorizedSnapshot(sessionId, ref.snapshotId))
    }
  }
  return prompts.combineOnce(draft.text, blocks)
}

onThreadSelected((receivingId, sourceId) => captureThread(receivingId, sourceId))
onThreadRefresh((receivingId, sourceId) => captureThread(receivingId, sourceId))
```

**Tests** · Complete a path with spaces, attach a range, and reject a path whose permission changed after selection. Attach an active thread without steering or pausing it. Verify the original snapshot remains stable after the source advances and an explicit refresh changes the endpoint.

## 8. Repository map

**Entry point** · `extensions/repository-map`  
**Proposed control** · `/repo-map` to generate and attach the map  
**Depends on** · Workspace read policy and the context attachment interface

1. **Index the selected working copy.** Enumerate policy-readable source files from the current Git workspace, including relevant agent edits and permitted untracked files. Extract symbol names and signatures using Tree-sitter queries for the first supported project languages. Use file paths for unsupported languages. Cache by working-copy identity and file fingerprint so sibling worktrees do not share stale results.
2. **Rank and render within budget.** Give priority to attached files, recent edits, nearby symbols, and, where available, direct import relationships. Use stable ordering for ties. Pack whole entries within the selected model’s token budget, reserving space for the map header and path labels. Use a conservative estimate when the model’s tokenizer is unavailable and identify it as an estimate.
3. **Keep generation on demand.** Show the map and its token count before attaching it to the next prompt. Re-index only changed or deleted entries. Defer dependency-graph ranking until measurements on representative tasks show that simpler ranking misses useful files.

### Pseudocode

```ts
async function generateMap(agentId, hints, tokenBudget) {
  const copy = workspace.currentWorkingCopy(agentId)
  const files = await workspace.listReadableSourceFiles(agentId, copy)
  const records = []

  for (const file of files) {
    const key = { copyId: copy.id, path: file.path, fingerprint: file.fingerprint }
    const record = await indexCache.getOrCreate(key, async () => {
      const language = indexer.languageFor(file.path)
      if (!indexer.supports(language)) return { path: file.path, symbols: [] }
      const source = await workspace.readAllowedFile(agentId, file.path)
      return { path: file.path, symbols: indexer.signatures(language, source) }
    })
    records.push(record)
  }

  indexCache.pruneMissing(copy.id, files)
  const tokenizer = tokenizers.forSelectedModel(agentId)
  const ranked = rankEntries(records, hints.attachedPaths, hints.recentEdits)
  const header = mapHeader(copy)
  let text = tokenizer.count(header) <= tokenBudget ? header : ""
  for (const entry of ranked) {
    const candidate = appendEntry(text, entry)
    if (tokenizer.count(candidate) <= tokenBudget) text = candidate
  }
  return { text, tokenCount: tokenizer.count(text), estimated: tokenizer.estimated }
}

onRepoMap(async (agentId, hints, budget) => {
  const map = await generateMap(agentId, hints, budget)
  return previews.offerAsAttachment(agentId, map)
})
```

**Tests** · Confirm stable ranking, budget enforcement, exclusion of protected paths, changed/deleted file invalidation, and independent results for sibling working copies. Compare a few codebase-orientation tasks with and without the map to check whether it reduces exploratory reads.

## Upstream references for the integration spikes

- [Pi extension API](https://docs.pi.dev/latest/extensions) and [Pi terminal UI](https://docs.pi.dev/latest/tui)
- [Pi RPC lifecycle](https://docs.pi.dev/latest/rpc), [RPC commands](https://docs.pi.dev/latest/rpc-commands), and [RPC extension UI](https://docs.pi.dev/latest/rpc-extension-ui)
- [Pi isolation options](https://docs.pi.dev/latest/containerization), [Docker bind mounts](https://docs.docker.com/engine/storage/bind-mounts/), and [Docker network isolation](https://docs.docker.com/engine/network/drivers/none/)
- [Git worktrees](https://git-scm.com/docs/git-worktree) and [Git patch application](https://git-scm.com/docs/git-apply)
- [Aider repository map](https://aider.chat/docs/repomap.html)
