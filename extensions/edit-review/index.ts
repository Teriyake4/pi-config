import { defineManagedExtension } from "../../core/pi/index.ts";
import { confirmMenu, selectMenu } from "../../core/pi/menu.ts";
import type { ExtensionAPI, ExtensionContext, NativeFeatureAccess } from "../../core/pi/index.ts";
import type { NativeHostPorts } from "../../core/runtime/native-services.ts";
import type { HarnessRuntime } from "../../core/runtime/index.ts";
import { ReviewError } from "./controller.ts";
import type { EditReviewPorts, ReviewMutationOutcome, ReviewMutationReporter, ReviewScope } from "./controller.ts";
import { ReviewSession, reportReviewError } from "./session.ts";
import { openExternalDiff, openExternalSnippet } from "./editor.ts";
import type { ChangeSelection, ProposedChange } from "../../core/workspace/index.ts";
import { changeLabel, changeMetadata, statusLine, displayChangeLine, duplicateChangePaths, sourceLabels, recoveryMessage, reviewConfirmation, safeText, showPanel, showScopeConfirmation } from "./ui.ts";
import { ACTION_IDS, pendingMenuEntries, pendingMenuOptions, showPendingMenu } from "./menu.ts";

export { createEditReviewController, EditReviewController, ReviewError } from "./controller.ts";
export type { EditReviewPorts, RecoveryState, ReviewMode, ReviewSnapshot, TaskBoundary } from "./controller.ts";
import { EDIT_REVIEW_OPERATION_SIGNAL_EVENT, parseReview } from "../../core/review/contract.ts";
export { EDIT_REVIEW_OPERATION_SIGNAL_EVENT, parseReview, REVIEW_HELP } from "../../core/review/contract.ts";
export type { ReviewAction } from "../../core/review/contract.ts";

export interface NativeEditReviewOptions {
  /** Resolve ports from the SAME lifetime as runtime. Never retain another session's backend. */
  readonly portsFor?: (runtime: HarnessRuntime, host: NativeHostPorts) => EditReviewPorts;
}
export interface NativeEditReviewHandle {
  /** Feature-owned UI work only; does not wait for or control the native agent. */
  waitForIdle(): Promise<void>;
}

type ResolveSession = (ctx: ExtensionContext) => ReviewSession;
function reviewChangeKey(change: ProposedChange, origins: ReviewScope["origins"]): string | undefined {
  const origin = origins[change.id];
  if (origin === undefined) return undefined;
  // Stringify each entry once; the sorted JSON fragments splice into the same output as JSON.stringify([origin, files]).
  const files = [...change.before, ...change.after].map(({ file }) => JSON.stringify([file.workspaceId, file.rootId, file.path]))
    .sort((a, b) => a.localeCompare(b));
  return `[${JSON.stringify(origin)},[${files.join(",")}]]`;
}
function changesWithReviewKeys(scope: ReviewScope, keys: ReadonlySet<string>): ProposedChange[] {
  return scope.proposal.changes.filter((change) => {
    const key = reviewChangeKey(change, scope.origins);
    return key !== undefined && keys.has(key);
  });
}
const operationSignalEvent = EDIT_REVIEW_OPERATION_SIGNAL_EVENT;

function commandBinding(pi: ExtensionAPI, ctx: ExtensionContext, lifetime: AbortSignal) {
  let operation: AbortSignal | undefined;
  let report: ReviewMutationReporter | undefined;
  let querying = true;
  pi.events.emit(operationSignalEvent, { reply(signal: AbortSignal, reporter?: ReviewMutationReporter) {
    if (!querying || operation || !(signal instanceof AbortSignal)) return;
    operation = signal;
    if (typeof reporter === "function") report = reporter;
  } });
  querying = false;
  const signal = AbortSignal.any([lifetime, ...(ctx.signal ? [ctx.signal] : []), ...(operation ? [operation] : [])]);
  return { signal, report };
}


function registerControls(pi: ExtensionAPI, resolve: ResolveSession, background: boolean, isMemoryOnly?: (ctx: ExtensionContext) => boolean): void {
  pi.registerCommand("review", {
    description: "Preview staged proposals, show status, accept/reject, undo the latest publication, or set skip/on",
    handler: async (args, ctx) => {
      try {
        if (isMemoryOnly?.(ctx)) {
          ctx.ui.notify("In a memory-only session, load tool-profiles and edit-review in Pi TUI, then run /review.", "warning");
          return;
        }
        const session = resolve(ctx);
        const { signal, report } = commandBinding(pi, ctx, session.signal);
        const outcomes = { committed: new Set<string>(), "recovery-required": new Set<string>() };
        const collect = report ? ({ kind, journalIds }: ReviewMutationOutcome) => {
          for (const id of journalIds) outcomes[kind].add(id);
        } : undefined;
        const job = session.run(ctx, async () => {
          const check = () => signal.throwIfAborted();
          const checked = async <T>(result: Promise<T>): Promise<T> => {
            const value = await session.checked(ctx, result);
            check();
            return value;
          };
          try {
            check();
            const { action, path } = parseReview(args);
            const controller = session.controller;
            const safe = () => session.isCurrent(ctx) && ctx.isIdle() && !ctx.hasPendingMessages() && !signal.aborted;
            const assertSameScope = async (snapshot: ReviewScope): Promise<void> => {
              if (!safe()) throw new ReviewError("Review session changed; reopen /review.");
              if (!controller.isScopeCurrent(snapshot)) throw new ReviewError("Pending snapshot changed; reopen /review and confirm again.");
              const current = await checked(controller.scope(snapshot.path));
              const expectedLive = snapshot.liveRoot;
              const currentLive = current.liveRoot;
              if (current.identity !== snapshot.identity || currentLive !== expectedLive) {
                throw new ReviewError("Pending snapshot changed; reopen /review and confirm again.");
              }
              if (!safe()) throw new ReviewError("Review session changed; reopen /review.");
            };
            const confirm = async (title: string, message: string): Promise<boolean> => {
              check();
              if (!ctx.hasUI || !safe()) throw new ReviewError("A current idle session with explicit confirmation support is required.");
              return await checked(confirmMenu(ctx, title, safeText(message), { signal })) === true && safe();
            };
            const confirmReview = async (title: string, message: string, scrollable = false): Promise<boolean> => {
              check();
              if (!ctx.hasUI || !safe()) throw new ReviewError("A current idle session with explicit confirmation support is required.");
              if (ctx.mode !== "tui") return confirm(title, message);
              if (scrollable) return await checked(showScopeConfirmation(ctx, title, message, signal)) && safe();
              const choice = await checked(selectMenu(ctx, `${title}\n${safeText(message)}`, ["No", "Yes"], { signal }));
              return choice === "Yes" && safe();
            };
            if (action === "skip" || action === "on") {
              controller.setMode(action === "skip" ? "skip" : "review");
              ctx.ui.notify(action === "skip" ? "Skip enabled for future successful tasks only. Older proposals stay pending. Disable with /review on." :
                "Review enabled. Staged edits require explicit acceptance.", "info");
              return;
            }
            if (action === "undo") {
              if (!safe()) throw new ReviewError("Wait for the current task to settle before undo.");
              const currentScope = await checked(controller.scope(path));
              if (currentScope.liveRoot) {
                if (ctx.mode !== "tui" || !ctx.hasUI) throw new ReviewError("Live undo requires the interactive Pi TUI.");
                const liveUndo = await session.checked(ctx, controller.undoLiveDecision(safe, signal, collect));
                if (liveUndo) { ctx.ui.notify(`Undo committed. Journal: ${safeText(liveUndo)}`, "info"); return; }
              }
              const snapshot = await checked(controller.latestUndo());
              if (!snapshot) { ctx.ui.notify("No latest publication to undo.", "info"); return; }
              if (!await confirm("Undo latest edit publication", `Reverse ${snapshot.entry.id} only? Conflicting edits stop undo; pending proposals are not discarded.\n` +
                snapshot.plan.writes.map(({ file }) => JSON.stringify(file.path)).join("\n"))) return;
              const id = await session.checked(ctx, controller.undoConfirmed(snapshot, safe, signal, collect));
              ctx.ui.notify(`Undo committed. Journal: ${safeText(id)}`, "info");
              return;
            }
            if (action === "recovery" || action === "recheck") {
              const states = await checked(controller.scopedRecovery(action === "recheck"));
              const pending = states.flatMap((state) => state.transactions);
              const state = { transactions: pending, uncertainty: states.map((entry) => entry.uncertainty).filter(Boolean).join("; ") || undefined };
              ctx.ui.notify(recoveryMessage(state), pending.length || state.uncertainty ? "warning" : "info");
              if (!controller.canRecover && pending.length) ctx.ui.notify("Forward recovery is not wired; publication stays blocked.", "warning");
              if (action === "recheck" || !controller.canRecover || !pending.length || !ctx.hasUI || !safe()) return;
              const id = pending.length === 1 ? pending[0]!.id : ctx.mode === "tui" ? await checked(
                selectMenu(ctx, "Select an incomplete journal to recover", pending.map((entry) => entry.id), { signal })) : undefined;
              const entry = pending.find((candidate) => candidate.id === id);
              if (!entry) return;
              const recoveryPolicy = ctx.sessionManager.getSessionFile() === undefined && background
                ? "Use the original journal permissions only if the receipt can prove them. Your active profile will not change."
                : "Check the journal against current contents and policy.";
              const intent = entry.recoveryMetadataOnly ? "Metadata checks only; no file exchange planned." : "Only verified changes can proceed.";
              if (!await confirm("Recover edit transaction", `${entry.id} (${entry.plan.kind}, ${entry.plan.agentId})\n${recoveryPolicy} ${intent}\n${entry.plan.writes.map(({ file }) => JSON.stringify(file.path)).join("\n")}`)) return;
              const recovered = await session.checked(ctx, controller.recoverTransaction(entry.id, entry.plan.agentId, entry, safe, signal));
              const result = recovered.status === "rolled-back" ? "Recovery rolled back the journal without changing project files." :
                entry.recoveryMetadataOnly ? "Recovery committed review metadata without a file exchange." : "Recovery committed.";
              const reason = recovered.recoveryReason ? `\nReason: ${recovered.recoveryReason}` : "";
              ctx.ui.notify(safeText(`${result} Journal: ${recovered.id}${reason}`), "info");
              return;
            }
            const act = async (snapshot: ReviewScope, selection: ReviewScope["selection"], operation: "accept" | "reject"): Promise<boolean> => {
              if (snapshot.unavailable.length) throw new ReviewError("Wait for active descendants to settle before changing this scope.");
              await assertSameScope(snapshot);
              const selected = selection.map(({ changeId, scope }) => ({
                change: snapshot.proposal.changes.find(({ id }) => id === changeId)!, changeId, scope,
              }));
              const liveRoot = snapshot.liveRoot === true;
              const isLive = (changeId: string) => liveRoot && snapshot.origins[changeId] === snapshot.proposal.agentId;
              const liveSelection = selection.filter(({ changeId }) => isLive(changeId));
              const stagedSelection = selection.filter(({ changeId }) => !isLive(changeId));
              if (liveSelection.length && stagedSelection.length) {
                throw new ReviewError("This selection combines live changes and staged descendant proposals. Decide them in separate, explicitly scoped actions; nothing was changed.");
              }
              const labels = sourceLabels(snapshot.proposal.changes, snapshot.origins, controller.agentId);
              const duplicatePaths = duplicateChangePaths(selected.map(({ change }) => change));
              const stagedSelected = selected.filter(({ changeId }) => !isLive(changeId));

              const stagedConfirmation = stagedSelection.length ? reviewConfirmation({ ...snapshot, liveRoot }, stagedSelection, operation,
                labels, duplicateChangePaths(stagedSelected.map(({ change }) => change))) : "";
              const stagedMessage = `${operation === "accept" ? "Apply only these staged edits (child edits move into their immediate parent’s draft)" : "Discard only these staged edits"}?\n` +
                stagedSelected.map(({ change, changeId, scope }) => `${displayChangeLine(change, changeId, snapshot.origins, labels, duplicatePaths)}${scope.kind === "hunks" ? ` (${scope.hunkIds.length} selected hunk${scope.hunkIds.length === 1 ? "" : "s"})` : ""}`).join("\n") +
                (duplicatePaths.size ? "\nSame paths from different proposal sources are listed separately; check the source labels." : "");
              const confirmTitle = ctx.mode === "tui" ? operation === "accept" ? "Keep selected changes" : "Reject selected changes" :
                operation === "accept" ? "Accept pending edits" : "Reject pending edits";
              const confirmScope = async (): Promise<boolean> => {
                const lines = stagedConfirmation.split("\n");
                if (ctx.mode === "tui" && (stagedConfirmation.length > 8000 || lines.some((line) => line.length > 320))) {
                  throw new ReviewError("This selection is too large to confirm safely. Choose fewer files or smaller hunks and review again.");
                }
                const scrollable = ctx.mode === "tui" && (stagedSelection.length > 4 || stagedConfirmation.length > 650);
                return ctx.mode === "tui" ? confirmReview(confirmTitle, stagedConfirmation, scrollable) : confirm(confirmTitle, stagedMessage);
              };
              if (liveSelection.length && (ctx.mode !== "tui" || !ctx.hasUI)) throw new ReviewError("Live decisions require the interactive Pi TUI.");
              if (stagedSelection.length && !await confirmScope()) return false;
              await assertSameScope(snapshot);
              if (liveSelection.length) {
                await session.checked(ctx, controller.applyLiveDecision(snapshot,
                  operation === "accept" ? liveSelection : [], operation === "reject" ? liveSelection : [], safe, signal, collect));
              }
              if (stagedSelection.length) await session.checked(ctx, controller.applyScope(snapshot, stagedSelection, operation, safe, signal, collect));
              const hasLive = liveSelection.length > 0;
              const hasStaged = stagedSelection.length > 0;
              const message = operation === "accept"
                ? hasLive && hasStaged ? "Kept live changes and applied staged proposals." : hasLive ? "Kept selected proposals." : "Applied selected proposals."
                : hasLive && hasStaged ? "Rejected live changes and discarded staged proposals." : hasLive ? "Rejected selected proposals." : "Discarded selected proposals.";
              ctx.ui.notify(message, "info");
              return true;
            };
            scopes: for (;;) {
              const snapshot = await checked(controller.scope(path));
              const changes = snapshot.proposal.changes;
              if (action === "status") {
                if (snapshot.unavailable.length) ctx.ui.notify(stillRunning(snapshot), "warning");
                const labels = sourceLabels(changes, snapshot.origins, controller.agentId);
                const duplicatePaths = duplicateChangePaths(changes);
                ctx.ui.notify(changes.length ? changes.map((change) => displayChangeLine(change, change.id, snapshot.origins, labels, duplicatePaths)).join("\n") : "No pending proposals in scope.", "info");
                return;
              }
              if (snapshot.unavailable.length) ctx.ui.notify(stillRunning(snapshot), "warning");
              if (!changes.length) { ctx.ui.notify("No pending proposals in scope.", "info"); return; }
              if (action === "accept" || action === "reject") {
                await act(snapshot, changes.map(({ id }) => ({ changeId: id, scope: { kind: "whole" } })), action);
                return;
              }
              if (ctx.mode !== "tui" || !ctx.hasUI) {
                const labels = sourceLabels(changes, snapshot.origins, controller.agentId);
                const duplicatePaths = duplicateChangePaths(changes);
                ctx.ui.notify(safeText(changes.flatMap((change) => [displayChangeLine(change, change.id, snapshot.origins, labels, duplicatePaths),
                  ...changeMetadata(change), ...change.hunks.map((hunk) => hunk.patch)]).join("\n")), "info");
                return;
              }
              const labels = sourceLabels(changes, snapshot.origins, controller.agentId);
              const duplicatePaths = duplicateChangePaths(changes);
              const fileOptions = pendingMenuEntries(changes, snapshot.origins, controller.agentId, labels);
              const liveChanges = snapshot.liveRoot ? changes.filter(({ id }) => snapshot.origins[id] === snapshot.proposal.agentId) : [];
              const stagedChanges = changes.filter(({ id }) => !liveChanges.some((live) => live.id === id));
              const mixedLiveAndStaged = liveChanges.length > 0 && stagedChanges.length > 0;

              let refreshMenu = false;
              const review = async (selectedChanges: typeof changes): Promise<boolean> => {
                let currentSnapshot = snapshot;
                let activeChanges = selectedChanges;
                const defaultFocus = (): number => {
                  let index = 0;
                  for (const change of activeChanges) {
                    const hunkCount = !change.binary && change.kind !== "rename" ? change.hunks.length : 0;
                    if (currentSnapshot.liveRoot && currentSnapshot.origins[change.id] === currentSnapshot.proposal.agentId) {
                      return index + (hunkCount ? 1 : 0);
                    }
                    index += 1 + hunkCount;
                  }
                  return 0;
                };
                let initialFocusIndex = defaultFocus();
                // Set only right after `controller.scope(path)` returned currentSnapshot; skips the immediately
                // redundant re-fetch in assertSameScope while keeping its cheap session/epoch checks.
                let freshScope = false;
                for (;;) {
                if (freshScope) {
                  if (!safe()) throw new ReviewError("Review session changed; reopen /review.");
                  if (!controller.isScopeCurrent(currentSnapshot)) throw new ReviewError("Pending snapshot changed; reopen /review and confirm again.");
                  freshScope = false;
                } else await assertSameScope(currentSnapshot);
                const selectedIds = new Set(activeChanges.map(({ id }) => id));
                const activeKeys = new Set(activeChanges.map((change) => reviewChangeKey(change, currentSnapshot.origins))
                  .filter((key) => key !== undefined));
                let selection: ChangeSelection = currentSnapshot.selection.filter(({ changeId }) => selectedIds.has(changeId));
                let visibleProposal = { ...currentSnapshot.proposal, changes: activeChanges };
                const panelController = {
                  snapshot: () => ({ proposal: visibleProposal, identity: currentSnapshot.identity,
                                      selection: structuredClone(selection), stale: !safe() || !controller.isScopeCurrent(currentSnapshot) }),
                  select: (next: ChangeSelection) => { selection = structuredClone(next); },
                  selectAll: () => { selection = activeChanges.map(({ id }) => ({ changeId: id, scope: { kind: "whole" as const } })); },
                  subscribe: (listener: () => void) => controller.subscribe(listener),
                };
                const panelOrigins = { ...currentSnapshot.origins };
                const liveChangeIds = new Set(currentSnapshot.proposal.changes.filter(({ id }) =>
                  currentSnapshot.liveRoot === true && currentSnapshot.origins[id] === currentSnapshot.proposal.agentId).map(({ id }) => id));
                let recoverableSnippet: { changeId: string; hunkId: string; content: string } | undefined;

                const panelAction = await session.checked(ctx, showPanel(ctx, panelController, controller.agentId, signal, panelOrigins,
                  (tui, content, abortSignal, onRestored) => openExternalDiff(tui, content, abortSignal, onRestored),
                  activeChanges.some(({ id }) => liveChangeIds.has(id)) ? { liveChangeIds,
                    canRecoverHunk: (changeId, hunkId) => recoverableSnippet?.changeId === changeId && recoverableSnippet.hunkId === hunkId,
                    editHunk: async (tui, changeId, hunkId) => {
                    const recoverable = recoverableSnippet?.changeId === changeId && recoverableSnippet.hunkId === hunkId;
                    if (!recoverable) await assertSameScope(currentSnapshot);
                    const before = recoverable ? recoverableSnippet!.content : await checked(controller.readLiveHunk(currentSnapshot, changeId, hunkId, safe, signal));
                    const content = await openExternalSnippet(tui, before, signal);
                    if (content === undefined || signal.aborted) return;
                    recoverableSnippet = { changeId, hunkId, content };
                    try {
                      await session.checked(ctx, controller.saveLiveHunk(currentSnapshot, changeId, hunkId, content, safe, signal, collect));
                      recoverableSnippet = undefined;
                    } catch (error) {
                      ctx.ui.notify("The saved replacement remains available: press Edit on this hunk again to reopen it.", "warning");
                      throw error;
                    }
                    // publish() already invalidated the controller (footer/panel repaint); only the scoped view is needed.
                    currentSnapshot = await checked(controller.scope(path));
                    activeChanges = changesWithReviewKeys(currentSnapshot, activeKeys);
                    Object.assign(panelOrigins, currentSnapshot.origins);
                    liveChangeIds.clear();
                    for (const { id } of activeChanges) {
                      if (currentSnapshot.liveRoot && currentSnapshot.origins[id] === currentSnapshot.proposal.agentId) liveChangeIds.add(id);
                    }
                    visibleProposal = { ...currentSnapshot.proposal, changes: activeChanges };
                    selection = [];
                  } } : undefined, initialFocusIndex));
                if (typeof panelAction === "object") {
                  const { keep, reject } = panelAction;
                  selection = [...keep, ...reject];
                  if (!selection.length) return false;
                  if (currentSnapshot.liveRoot !== true || selection.some(({ changeId }) =>
                    currentSnapshot.origins[changeId] !== currentSnapshot.proposal.agentId || !activeChanges.some(({ id }) => id === changeId))) {
                    throw new ReviewError("A marked live change is no longer in scope; nothing was changed.");
                  }
                  if (currentSnapshot.unavailable.length) throw new ReviewError("Wait for active descendants to settle before changing this scope.");
                  await assertSameScope(currentSnapshot);
                  await session.checked(ctx, controller.applyLiveDecision(currentSnapshot, keep, reject, safe, signal, collect));
                  ctx.ui.notify(keep.length && reject.length ? "Applied marked Keep and Reject decisions." :
                    keep.length ? "Kept selected proposals." : "Rejected selected proposals.", "info");
                } else {
                  if (panelAction !== "accept" && panelAction !== "reject") {
                    // The selector may have refreshed after a snippet save or a live decision.
                    refreshMenu = currentSnapshot !== snapshot || (currentSnapshot.liveRoot === true && panelAction === "refresh");
                    return false;
                  }
                  if (!await act(currentSnapshot, selection, panelAction)) return false;
                }
                const selected = selection.flatMap(({ changeId, scope }) => {
                  if (scope.kind !== "hunks") return [];
                  const change = currentSnapshot.proposal.changes.find(({ id }) => id === changeId);
                  const hunk = change?.hunks.find(({ id }) => scope.hunkIds.includes(id));
                  return change && hunk ? [{ key: reviewChangeKey(change, currentSnapshot.origins), hunk }] : [];
                })[0];
                if (!currentSnapshot.liveRoot) return true;
                currentSnapshot = await checked(controller.scope(path));
                freshScope = true;
                activeChanges = changesWithReviewKeys(currentSnapshot, activeKeys);
                if (!activeChanges.length) return true;
                initialFocusIndex = defaultFocus();
                if (selected?.key !== undefined) {
                  let panelIndex = 0, first = -1, after = -1, sameFilePassed = false;
                  for (const change of activeChanges) {
                    panelIndex++;
                    const changeKey = reviewChangeKey(change, currentSnapshot.origins);
                    for (const hunk of !change.binary && change.kind !== "rename" ? change.hunks : []) {
                      if (currentSnapshot.origins[change.id] !== currentSnapshot.proposal.agentId) { panelIndex++; continue; }
                      if (first < 0) first = panelIndex;
                      if (changeKey === selected.key) {
                        if (hunk.oldStart > selected.hunk.oldStart && after < 0) after = panelIndex;
                        else if (hunk.oldStart <= selected.hunk.oldStart) sameFilePassed = true;
                      } else if (sameFilePassed && after < 0) after = panelIndex;
                      panelIndex++;
                    }
                  }
                  initialFocusIndex = after >= 0 ? after : first >= 0 ? first : initialFocusIndex;
                }
                continue;
              }
              };

              const perform = async (selectedChanges: typeof changes, operation: "accept" | "reject"): Promise<boolean> => {
                const selection = selectedChanges.map(({ id }) => ({ changeId: id, scope: { kind: "whole" as const } }));
                return act(snapshot, selection, operation);
              };
              const fileAction = async (entry: (typeof fileOptions)[number]): Promise<boolean> => {
                const subActions = ["Review", "Keep", "Reject", "Back"].map((label) => ({ id: label, label }));
                for (;;) {
                  await assertSameScope(snapshot);
                  const action = await checked(showPendingMenu(ctx, entry, subActions, signal));
                  await assertSameScope(snapshot);
                  if (!action || action === "Back") return false;
                  if (action === "Review") {
                    if (await review([entry.change])) return true;
                    if (refreshMenu) return false;
                    continue;
                  }
                  if (action === "Keep" || action === "Reject") {
                    if (await perform([entry.change], action === "Keep" ? "accept" : "reject")) return true;
                  }
                }
              };
              if (path !== undefined) {
                if (fileOptions.length !== 1) {
                  const byOption = new Map(fileOptions.map((entry) => [entry.id, entry]));
                  await assertSameScope(snapshot);
                  const chosen = await checked(showPendingMenu(ctx, "Choose changed file", fileOptions, signal));
                  await assertSameScope(snapshot);
                  const entry = chosen === undefined ? undefined : byOption.get(chosen);
                  if (entry) await fileAction(entry);
                } else await fileAction(fileOptions[0]!);
                if (refreshMenu) continue scopes;
                return;
              }
              for (;;) {
                const byOption = new Map(fileOptions.map((entry) => [entry.id, entry]));
                const options = pendingMenuOptions(fileOptions, mixedLiveAndStaged);
                await assertSameScope(snapshot);
                const choice = await checked(showPendingMenu(ctx, "Review pending changes", options, signal));
                await assertSameScope(snapshot);
                if (!choice) return;
                if (choice === ACTION_IDS.rejectAll || choice === ACTION_IDS.rejectLiveAll) {
                  if (await perform(mixedLiveAndStaged ? liveChanges : changes, "reject")) return; continue;
                }
                if (choice === ACTION_IDS.keepAll || choice === ACTION_IDS.keepLiveAll) {
                  if (await perform(mixedLiveAndStaged ? liveChanges : changes, "accept")) return; continue;
                }
                if (choice === ACTION_IDS.keepStagedAll) { if (await perform(stagedChanges, "accept")) return; continue; }
                if (choice === ACTION_IDS.rejectStagedAll) { if (await perform(stagedChanges, "reject")) return; continue; }
                if (choice === ACTION_IDS.review) {
                  if (await review(changes)) return;
                  if (refreshMenu) continue scopes;
                  continue;
                }
                const entry = byOption.get(choice);
                if (entry && await fileAction(entry)) return;
                if (refreshMenu) continue scopes;
              }
            }
          } catch (error) {
            // Don't replace journal-aware partial/commit reporting with a generic cancellation.
            if (signal.aborted && (error === signal.reason || (error instanceof Error && "code" in error && error.code === "ABORT_ERR" && error.cause === signal.reason))) {
              throw new ReviewError("Review canceled before any new journal was committed. No new file writes were started.");
            }
            throw error;
          } finally {
            // Report only confirmed journal state, even if approval was followed by cancellation.
            // In a mixed result, publish committed IDs first and the recovery requirement last.
            for (const kind of ["committed", "recovery-required"] as const) {
              if (!outcomes[kind].size) continue;
              try { void Promise.resolve(report?.({ kind, journalIds: [...outcomes[kind]] })).catch(() => {}); }
              catch { /* The observer cannot change the command result. */ }
            }
          }
        });
        // Pi TUI command submission cannot stay open while a custom component is active.
        if (!background || ctx.mode !== "tui") await job;
      } catch (error) { reportReviewError(ctx, error); }
    },
  });
}

function registerTaskEvents(pi: ExtensionAPI, resolve: ResolveSession, isMemoryOnly?: (ctx: ExtensionContext) => boolean): void {
  pi.on("agent_start", async (_event, ctx) => {
    if (isMemoryOnly?.(ctx)) return;
    try { await resolve(ctx).controller.taskStarted(); } catch (error) { reportReviewError(ctx, error); }
  });
  pi.on("agent_before_settle", (event, ctx) => {
    if (isMemoryOnly?.(ctx)) return;
    try { resolve(ctx).controller.taskBeforeSettle(event.outcome); } catch (error) { reportReviewError(ctx, error); }
  });
  pi.on("agent_settled", async (event, ctx) => {
    if (isMemoryOnly?.(ctx)) return;
    try {
      const session = resolve(ctx);
      const job = session.run(ctx, async () => {
        const journalId = await session.checked(ctx, session.controller.taskSettled({ aborted: event.aborted,
          ...(session.native ? { waitForSettlement: () => session.waitForNativeSettlement() } : {}),
          isSafe: () => session.isCurrent(ctx) && ctx.isIdle() && !ctx.hasPendingMessages() && !ctx.signal?.aborted }));
        if (journalId) ctx.ui.notify(`Skip published settled task. Journal: ${safeText(journalId)}`, "info");
      });
      if (!session.native) await job;
    } catch (error) { reportReviewError(ctx, error); }
  });
  pi.on("session_tree", (_event, ctx) => {
    if (isMemoryOnly?.(ctx)) return;
    try { resolve(ctx).controller.resetSession(true); } catch (error) { reportReviewError(ctx, error); }
  });
}

/** Names (never IDs) of descendants whose edits are not in this scope yet. */
export function stillRunning(snapshot: { unavailable: readonly string[]; unavailableNames?: readonly string[] }): string {
  const names = snapshot.unavailable.map((_id, index) => snapshot.unavailableNames?.[index] || "unnamed agent");
  return safeText(`Still running, edits not included yet: ${names.join(", ")}`);
}

/** Legacy managed workers/tests retain their explicit injected runtime and awaited commands. */
export function registerEditReview(pi: ExtensionAPI, runtime: HarnessRuntime, ports: EditReviewPorts = {}): ReviewSession["controller"] {
  const session = new ReviewSession(runtime, ports);
  const resolve: ResolveSession = (ctx) => { session.require(ctx); return session; };
  registerControls(pi, resolve, false);
  registerTaskEvents(pi, resolve);
  pi.on("session_start", (_event, ctx) => session.start(ctx));
  pi.on("session_shutdown", () => session.dispose());
  return session.controller;
}

/** Called synchronously by normal Pi discovery; ready creates no commands or root host. */
export function registerNativeEditReview(pi: ExtensionAPI, native: NativeFeatureAccess, options: NativeEditReviewOptions = {}): NativeEditReviewHandle {
  let current: { runtime: HarnessRuntime; session: ReviewSession } | undefined;
  const resolve: ResolveSession = (ctx) => {
    const runtime = native.requireRuntime(ctx);
    if (!current || current.runtime !== runtime) throw new ReviewError("Edit review is not bound to the current native session.");
    current.session.require(ctx);
    return current.session;
  };
  registerControls(pi, resolve, true, (ctx) => native.isMemoryOnly(ctx) && !native.hasMemoryRuntime?.(ctx));
  registerTaskEvents(pi, resolve, (ctx) => native.isMemoryOnly(ctx) && !native.hasMemoryRuntime?.(ctx));
  native.onLifecycle({ async ready(runtime, host) {
    if (host.signal.aborted) return;
    const injectedPorts = options.portsFor?.(runtime, host);
    const workspace = runtime.workspace;
    const recover = injectedPorts?.recover ?? ("recover" in workspace && typeof workspace.recover === "function"
      ? workspace.recover.bind(workspace)
      : undefined);
    const session = new ReviewSession(runtime, { ...injectedPorts, ...(recover ? { recover } : {}) }, {
      signal: host.signal,
      guard: (ctx) => { if (native.requireRuntime(ctx) !== runtime) throw new ReviewError("Native edit review session changed."); },
    });
    const binding = { runtime, session };
    current = binding;
    try { await session.start(host.context); }
    catch (error) {
      if (current === binding) current = undefined;
      await session.dispose();
      throw error;
    }
    return async () => {
      if (current === binding) current = undefined;
      await session.dispose();
    };
  } });
  return { async waitForIdle() { await current?.session.waitForIdle(); } };
}

export default defineManagedExtension("edit-review", (pi, runtime) => { registerEditReview(pi, runtime); },
  (pi, native) => { registerNativeEditReview(pi, native); });
