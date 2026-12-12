import type { ExtensionAPI, ExtensionContext } from "../../../core/pi/index.ts";
import type { HarnessRuntime } from "../../../core/runtime/index.ts";
import type { AgentRecord } from "../../../core/sessions/index.ts";
import { isNoVisibleMessagesError } from "../../../core/sessions/transcripts.ts";
import { ChildChat } from "./chat.ts";
import { native as terminal, safeText as terminalText, type Keys, type Theme, type Tui } from "./chat-native.ts";
import { activeApprovalRun, approvalPicker, approvalReview, isActiveChildApproval, sameApprovalBinding, type ApprovalChoice, type ChildRunApproval } from "./approvals.ts";
import { AgentPicker, handleOf, newPickerState, type OwnedRow, type Picked } from "./picker.ts";

export function safeText(text: string): string {
  return terminalText(text).replace(/[\r\n]/g, "").replace(/\t/g, "  ");
}
const clean = (text: string): string => terminalText(text);
const oneLine = (text: string): string => clean(text).replace(/[\r\n]/g, " ").replace(/[\u2028\u2029]/g, " ").trim();
const errorText = (error: unknown): string => oneLine(error instanceof Error ? error.message : String(error));

export interface AgentsViewBound {
  runtime: HarnessRuntime;
  context: ExtensionContext;
  closed: boolean;
  signal: AbortSignal;
  dismiss?: () => void;
  drafts: Map<string, string>;
}

type Inspection = { text: string; json: unknown };
type Screen = Awaited<ReturnType<Parameters<ExtensionContext["ui"]["custom"]>[0]>> & { focused?: boolean };
type ScreenFactory<T> = (tui: Tui, theme: Theme, keys: Keys, finish: (value?: T) => void, availableRows: () => number) => Screen;
type Present = <T>(create: ScreenFactory<T>) => Promise<T | undefined>;
type Flow = { signal: AbortSignal; present: Present; loading(message: string): void };
type ActionOpener = (id: string, ctx: ExtensionContext, bound: AgentsViewBound, approvalsOnly?: boolean) => Promise<void>;

/** Most recent activity first: `updatedAt` moves on run start/settle; ties fall back to newest creation. */
export function byRecency<T>(items: readonly T[], at: (item: T) => string | number | undefined): T[] {
  const time = (item: T) => { const value = at(item); const n = typeof value === "number" ? value : Date.parse(value ?? ""); return Number.isFinite(n) ? n : -Infinity; };
  return items.map((item, index) => ({ item, index, t: time(item) }))
    .sort((a, b) => b.t - a.t || (Number.isFinite(a.t) ? b.index - a.index : a.index - b.index)).map(({ item }) => item);
}

function ownedTree(runtime: HarnessRuntime, unordered: readonly AgentRecord[]): OwnedRow[] {
  const root = runtime.scope.agentId;
  const rows = byRecency(unordered, (agent) => agent.updatedAt);
  const byId = new Map(rows.map((row) => [row.id, row]));
  const result: OwnedRow[] = [];
  const visit = (parent: string, depth: number, seen: Set<string>) => {
    for (const agent of rows) {
      if (agent.parentId !== parent || seen.has(agent.id)) continue;
      seen.add(agent.id);
      result.push({ agent, depth });
      visit(agent.id, depth + 1, seen);
    }
  };
  if (!byId.has(root)) throw new Error("Current agent is unavailable.");
  visit(root, 0, new Set([root]));
  return result;
}


function rowsAboveFooter(tui: Tui, width: number): number {
  const rows = tui.terminal.rows;
  if (!tui.children || tui.children.length < 3) return rows;
  // Stock Pi mounts below-editor widgets and the footer as the final two children in both modes.
  const belowEditor = tui.children.slice(-2).reduce((height, child) => height + child.render(width).length, 0);
  // Regular mode may end above the bottom of the terminal; an overlay itself pads that buffer.
  if (tui.mode !== "fullscreen") return Math.max(0, Math.min(rows, tui.render(width).length) - belowEditor);
  // The fullscreen transcript owns at least the top row even when the dock is compressed.
  return Math.max(1, rows - belowEditor);
}

function emitJsonMessage(customType: string, content: string): void {
  const message = { role: "custom", customType, content, display: true, timestamp: Date.now() };
  process.stdout.write(`${JSON.stringify({ type: "message_start", message })}\n`);
  process.stdout.write(`${JSON.stringify({ type: "message_end", message })}\n`);
}

function emitInspection(ctx: ExtensionContext, result: Inspection): void {
  if (ctx.mode === "tui" || ctx.mode === "rpc") {
    ctx.ui.notify(result.text, "info");
    return;
  }
  if (ctx.mode === "json") emitJsonMessage("subagents.command-output.v1", JSON.stringify(result.json));
  else process.stdout.write(`${result.text}\n`);
}

function emitError(ctx: ExtensionContext, message: string): void {
  if (ctx.mode === "tui" || ctx.mode === "rpc") {
    ctx.ui.notify(message, "warning");
    return;
  }
  if (ctx.mode === "json") emitJsonMessage("subagents.command-error.v1", message);
  else process.stdout.write(`${message}\n`);
}

export function registerAgentsMenu(
  pi: ExtensionAPI,
  resolve: (ctx: ExtensionContext) => AgentsViewBound,
  options?: { overlay: boolean },
): ActionOpener {
  const exact = async (runtime: HarnessRuntime, id: string): Promise<AgentRecord> => {
    const agent = await runtime.sessions.requireAgent(id);
    const rows = ownedTree(runtime, await runtime.sessions.listAgents(runtime.scope.rootAgentId));
    if (agent.id !== id || !rows.some((row) => row.agent.id === id)) throw new Error("Child is outside your ownership tree.");
    return agent;
  };

  /** `/agents show|open <name>`: resolve a public name (optionally `@name`) to the owned agent's internal ID. */
  const byName = async (runtime: HarnessRuntime, name: string): Promise<string> => {
    const handle = name.replace(/^@/, "");
    const matches = ownedTree(runtime, await runtime.sessions.listAgents(runtime.scope.rootAgentId)).filter(({ agent }) => handleOf(agent) === handle);
    if (matches.length !== 1) throw new Error(`No agent named "${oneLine(handle).slice(0, 64)}" in your tree.`);
    return matches[0]!.agent.id;
  };

  const textOutput = async (runtime: HarnessRuntime, id?: string, check: () => void = () => {}): Promise<Inspection> => {
    const rows = ownedTree(runtime, await runtime.sessions.listAgents(runtime.scope.rootAgentId));
    check();
    if (!id) {
      const names = new Map(rows.map(({ agent }) => [agent.id, handleOf(agent)]));
      const agents = rows.map(({ agent, depth }) => ({ ...(handleOf(agent) ? { name: handleOf(agent) } : {}), ...(agent.description ? { description: agent.description } : {}),
        ...(agent.parentId && names.get(agent.parentId) ? { parent: names.get(agent.parentId) } : {}), depth, task: agent.task, status: agent.status }));
      check();
      return {
        text: ["Agents", ...rows.map(({ agent, depth }) => `${"  ".repeat(depth)}${handleOf(agent) ? `@${oneLine(handleOf(agent)!)}` : "(unnamed)"} [${agent.status}] ${oneLine(agent.description ?? agent.task)}`)].join("\n"),
        json: { agents },
      };
    }
    const agent = await exact(runtime, id);
    check();
    let transcript = "No readable completed transcript is currently available.";
    let outcome: Awaited<ReturnType<NonNullable<HarnessRuntime["sessions"]["latestOutcome"]>>>;
    try {
      await runtime.transcripts.requireReadable(runtime.scope.agentId, id);
      check();
      const empty = Symbol("verified empty transcript");
      const through = await runtime.transcripts.lastCompletedEntry(runtime.scope.agentId, id).catch((error: unknown) => {
        if (isNoVisibleMessagesError(error)) return empty;
        throw error;
      });
      check();
      if (through === empty) transcript = "No completed visible messages.";
      else {
        if (typeof through !== "string" || !through) throw new Error("Invalid transcript endpoint.");
        const projection = await runtime.transcripts.readVisibleMessagesThrough(runtime.scope.agentId, id, through, 256 * 1024);
        check();
        transcript = projection.messages.map((message) => `${message.role}: ${clean(message.text)}`).join("\n") || "No completed visible messages.";
      }
      if (runtime.sessions.latestOutcome) outcome = await runtime.sessions.latestOutcome(id);
      check();
      await runtime.transcripts.requireReadable(runtime.scope.agentId, id);
      check();
      const current = await exact(runtime, id);
      check();
      if (current.session.id !== agent.session.id || current.session.file !== agent.session.file || current.policyRevision !== agent.policyRevision) {
        throw new Error("Transcript authorization changed.");
      }
    } catch {
      transcript = "Transcript unavailable; access could not be verified.";
      outcome = undefined;
    }
    check();
    const authorizedOutcome = outcome?.agentId === id ? { status: outcome.status, summary: clean(outcome.summary) } : undefined;
    const task = oneLine(agent.task);
    return {
      text: [`Agent: ${handleOf(agent) ? `@${oneLine(handleOf(agent)!)}` : "(unnamed)"} [${agent.status}]`, ...(agent.description ? [`Description: ${oneLine(agent.description)}`] : []), `Task: ${task}`,
        ...(authorizedOutcome ? [`Latest result: ${authorizedOutcome.summary}`] : []), "Transcript:", transcript].join("\n"),
      json: {
        agent: { ...(handleOf(agent) ? { name: handleOf(agent) } : {}), ...(agent.description ? { description: agent.description } : {}), task: agent.task, status: agent.status },
        ...(authorizedOutcome ? { latestResult: authorizedOutcome } : {}),
        transcript,
      },
    };
  };

  const isCurrent = (ctx: ExtensionContext, bound: AgentsViewBound): boolean => {
    if (bound.closed || bound.signal.aborted) return false;
    try { return resolve(ctx) === bound; } catch { return false; }
  };

  const assertCurrent = (ctx: ExtensionContext, bound: AgentsViewBound, signal = bound.signal): void => {
    if (signal.aborted || !isCurrent(ctx, bound)) throw new Error("Agents view is no longer current.");
  };

  const chat = async (agentId: string, ctx: ExtensionContext, bound: AgentsViewBound, flow: Flow, readOnly: boolean) => {
    const { present, signal } = flow;
    assertCurrent(ctx, bound, signal);
    flow.loading("Opening agent…");
    const target = await exact(bound.runtime, agentId);
    assertCurrent(ctx, bound, signal);
    return present<"back">((tui, theme, keys, finish, availableRows) => {
      const chat = new ChildChat({ id: target.id, runtime: bound.runtime, tui, theme, keys,
        back: () => finish("back"), changed: () => tui.requestRender(),
        readDraft: (childId) => bound.drafts.get(childId),
        saveDraft: (childId, text) => { if (isCurrent(ctx, bound)) bound.drafts.set(childId, text); },
        isCurrent: () => !signal.aborted && isCurrent(ctx, bound),
        draftLifetime: bound.signal,
        readOnly,
      });
      return {
        capturesViewportInput: true,
        get focused() { return chat.focused; },
        set focused(value: boolean) { chat.focused = value; },
        render: (width: number) => chat.render(width, availableRows()),
        invalidate: () => chat.invalidate(),
        handleInput: (data: string) => chat.handleInput(data, availableRows()),
        handleMouse: (event) => chat.handleMouse(event),
        dispose: () => chat.dispose(),
      };
    });
  };

  const reviewOne = async (expected: ChildRunApproval, ctx: ExtensionContext, bound: AgentsViewBound, flow: Flow, childName?: string): Promise<void> => {
    const { present, signal } = flow;
    const { runtime } = bound;
    const { agentId, policyRevision } = expected.binding;
    const runId = expected.childRunId;
    const current = () => !signal.aborted && isCurrent(ctx, bound);
    const changed = () => ctx.ui.notify("Approval, policy, or child run changed; no decision recorded here.", "warning");
    let invalidated = false;
    let closeReview: (() => void) | undefined;
    const invalidate = () => { invalidated = true; closeReview?.(); };
    const offResolved = runtime.events.subscribe("approval.resolved", event => {
      if (event.id === expected.id) invalidate();
    });
    const offPolicy = runtime.events.subscribe("policy.changed", event => {
      if (event.agentId === agentId && event.revision !== policyRevision) invalidate();
    });
    const offAgent = runtime.events.subscribe("agent.changed", agent => {
      if (agent.id === agentId && activeApprovalRun(agent) !== runId) invalidate();
    });
    const stopWatching = () => { offResolved(); offPolicy(); offAgent(); signal.removeEventListener("abort", stopWatching); };
    signal.addEventListener("abort", stopWatching, { once: true });
    const stillPending = async () => {
      assertCurrent(ctx, bound, signal);
      const child = await exact(runtime, agentId);
      assertCurrent(ctx, bound, signal);
      if (!isActiveChildApproval(expected, child) || invalidated) return false;
      const policy = await runtime.policy.effective(agentId);
      assertCurrent(ctx, bound, signal);
      const fresh = (await runtime.approvals.pendingFor(agentId)).find(item => item.id === expected.id);
      assertCurrent(ctx, bound, signal);
      return !invalidated && fresh?.status === "pending" && fresh.childRunId === runId &&
        sameApprovalBinding(fresh.binding, expected.binding) && fresh.description === expected.description && policy.revision === policyRevision;
    };
    let submitting = false;
    try {
      flow.loading("Checking approval…");
      if (!await stillPending() || invalidated) { if (current()) changed(); return; }
      const choice = await present<ApprovalChoice>((tui, theme, keys, finish, availableRows) => {
        closeReview = finish;
        return approvalReview(tui, theme, keys, expected, finish, availableRows, childName);
      });
      closeReview = undefined;
      if (!current()) return;
      if (invalidated) { changed(); return; }
      if (choice !== "approve" && choice !== "deny") return;
      flow.loading("Submitting approval decision…");
      if (!await stillPending() || invalidated) { if (current()) changed(); return; }
      assertCurrent(ctx, bound, signal);
      // The broker owns admission and reports the result, including a race after our last check.
      stopWatching();
      submitting = true;
      const result = await runtime.approvals.resolve(runtime.scope.agentId, expected.id, expected.binding, choice, { signal, expectedRunId: runId });
      if (!current()) return;
      const outcome = result?.id === expected.id ? result.outcome : undefined;
      if (outcome === "stale") ctx.ui.notify("Policy or child run changed; no decision recorded.", "warning");
      else if (outcome === "cancelled") ctx.ui.notify("Approval was cancelled; no decision recorded.", "warning");
      else if (outcome === (choice === "approve" ? "approved" : "denied")) {
        ctx.ui.notify(`${choice === "approve" ? "Approved once" : "Denied"} · ${safeText(expected.id)}`, "info");
      } else ctx.ui.notify("Could not confirm the approval decision.", "warning");
    } catch {
      if (current()) ctx.ui.notify(submitting ? "Could not confirm the approval decision." : "Approval unavailable; no decision recorded.", "warning");
    } finally { stopWatching(); }
  };

  const reviewApprovals = async (ctx: ExtensionContext, bound: AgentsViewBound, flow: Flow, childId?: string): Promise<void> => {
    const { runtime } = bound;
    const { present, signal } = flow;
    if (ctx.mode !== "tui" || !ctx.hasUI || runtime.scope.agentId !== runtime.scope.rootAgentId) {
      throw new Error("Reviewing child approvals requires the owning root's interactive Pi TUI.");
    }
    let listed = false;
    let preferred: string | undefined;
    while (!signal.aborted) {
      flow.loading("Checking pending approvals…");
      let snapshot: ChildRunApproval[];
      const names = new Map<string, string>();
      let unavailableRun = false;
      try {
        assertCurrent(ctx, bound, signal);
        const children = childId === undefined
          ? ownedTree(runtime, await runtime.sessions.listAgents(runtime.scope.rootAgentId)).map(({ agent }) => agent)
          : [await exact(runtime, childId)];
        assertCurrent(ctx, bound, signal);
        const owned = new Map(children.map(child => [child.id, child]));
        for (const child of children) { const name = handleOf(child); if (name) names.set(child.id, name); }
        const pending = await runtime.approvals.pendingFor(childId);
        assertCurrent(ctx, bound, signal);
        snapshot = pending.flatMap(request => {
          const child = owned.get(request.binding.agentId);
          if (!child || request.status !== "pending") return [];
          if (!isActiveChildApproval(request, child)) { unavailableRun = true; return []; }
          return [structuredClone(request)];
        });
      } catch {
        if (!signal.aborted && isCurrent(ctx, bound)) ctx.ui.notify("Child approvals are unavailable.", "warning");
        return;
      }
      if (!snapshot.length) {
        if (!listed) {
          if (unavailableRun) ctx.ui.notify("Pending approval unavailable: no matching active child run.", "warning");
          else ctx.ui.notify("No pending approvals.", "info");
        }
        return;
      }
      listed ||= snapshot.length > 1;
      const expected = listed ? await present<ChildRunApproval>((tui, theme, keys, finish, availableRows) =>
        approvalPicker(tui, theme, keys, snapshot, preferred, finish, availableRows, names)) : snapshot[0];
      if (!expected || signal.aborted || !isCurrent(ctx, bound)) return;
      preferred = expected.id;
      await reviewOne(expected, ctx, bound, flow, names.get(expected.binding.agentId));
      if (!listed) return;
    }
  };

  /** Opens the viewer directly; an agent with a live approval opens on its approval review first. */
  const openViewer = async (id: string, ctx: ExtensionContext, bound: AgentsViewBound, flow: Flow): Promise<"back" | undefined> => {
    const { signal } = flow;
    const runtime = bound.runtime;
    assertCurrent(ctx, bound, signal);
    flow.loading("Opening agent…");
    const target = await exact(runtime, id);
    assertCurrent(ctx, bound, signal);
    const pending = await runtime.approvals.pendingFor(id);
    assertCurrent(ctx, bound, signal);
    if (pending.some(request => isActiveChildApproval(request, target))) {
      await reviewApprovals(ctx, bound, flow, id);
      assertCurrent(ctx, bound, signal);
    }
    return chat(id, ctx, bound, flow, false);
  };

  const reportActionError = (ctx: ExtensionContext, error: unknown) => {
    if (ctx.mode === "tui" || ctx.mode === "rpc") ctx.ui.notify(errorText(error), "warning");
    else emitError(ctx, errorText(error));
  };

  const withFlow = async (ctx: ExtensionContext, bound: AgentsViewBound, run: (flow: Flow) => Promise<void>): Promise<void> => {
    assertCurrent(ctx, bound);
    if (bound.dismiss) return; // Widget clicks cannot compete with an open Agents flow.
    const controller = new AbortController();
    const signal = AbortSignal.any([bound.signal, controller.signal]);
    const dismiss = () => controller.abort();
    let markDetached!: () => void;
    const detachedFromHost = new Promise<void>(resolve => { markDetached = resolve; });
    bound.dismiss = dismiss;
    const report = (error: unknown) => { if (!signal.aborted && isCurrent(ctx, bound)) reportActionError(ctx, error); };
    // Native inline custom dialogs rewrite the root editor on close, even if its draft did not change.
    const margin = { bottom: 0 };
    const placement = options?.overlay ? { overlay: true, overlayOptions: { anchor: "bottom-center", width: "100%", margin } } as const : undefined;
    try {
      const hosted = ctx.ui.custom<void>((tui, theme, keys, done) => {
        if (signal.aborted || !isCurrent(ctx, bound)) { done(); return { render: () => [], invalidate() {} }; }
        let inner: { component: Screen; cancel: () => void; rendered: boolean } | undefined;
        let focused = false;
        let detached = false;
        let closing = false;
        let closingFrame: ReturnType<typeof setImmediate> | undefined;
        let shownRows = 0;
        let message = "Loading agents…";
        const availableRows = () => Math.max(0, tui.terminal.rows - margin.bottom);
        const dispose = () => {
          if (detached) return;
          detached = true;
          if (closingFrame) clearImmediate(closingFrame);
          signal.removeEventListener("abort", close);
          inner?.cancel();
          dismiss();
          // Reset owns unmounting. In particular, never call SDK done() from dispose().
          markDetached();
        };
        const close = () => {
          if (detached || closing) return;
          closing = true;
          inner?.cancel();
          // Keep the focus sink through the current input batch, even on deliberate cancellation.
          closingFrame = setImmediate(() => {
            if (detached) return;
            try { done(); } catch (error) { report(error); }
            finally { dispose(); }
          });
        };
        signal.addEventListener("abort", close, { once: true });
        const present: Present = <T>(create: ScreenFactory<T>) => new Promise<T | undefined>((resolve, reject) => {
          if (detached || closing || signal.aborted) { resolve(undefined); return; }
          if (inner) { reject(new Error("An Agents screen is already active.")); return; }
          let component: Screen | undefined;
          let finished = false;
          const finish = (value?: T) => {
            if (finished) return;
            finished = true;
            if (inner?.component === component) inner = undefined;
            try {
              if (component && "focused" in component) component.focused = false;
              component?.dispose?.();
              resolve(value);
            } catch (error) { reject(error); }
            if (!detached && !closing) tui.requestRender();
          };
          component = create(tui, theme, keys, finish, availableRows);
          if (finished || detached || closing) {
            component.dispose?.();
            resolve(undefined);
            return;
          }
          inner = { component, cancel: () => finish(), rendered: false };
          if ("focused" in component) component.focused = focused;
          tui.requestRender();
        });
        const loading = (text: string) => {
          if (detached || closing) return;
          message = text;
          tui.requestRender();
        };
        void Promise.resolve().then(() => run({ signal, present, loading })).catch(report).finally(close);
        return {
          capturesViewportInput: true,
          get focused() { return focused; },
          set focused(value: boolean) {
            focused = value;
            if (inner && "focused" in inner.component) inner.component.focused = value;
          },
          render(width) {
            if (detached) return [];
            // Pi resolves the overlay's final position after rendering its content. Measure each
            // frame so footer status lines, custom footers and terminal resizes all take effect.
            if (placement) margin.bottom = tui.terminal.rows - rowsAboveFooter(tui, width);
            const active = inner;
            const rows = availableRows();
            if (!rows) {
              if (active?.rendered) { active.component.invalidate(); active.rendered = false; }
              return [];
            }
            let status = closing ? "Closing agents…" : `${message} · Esc/Ctrl+C close`;
            if (active && !closing) {
              const lines = active.component.render(width);
              active.rendered = lines.length > 0 && lines.length <= rows;
              if (active.rendered) {
                shownRows = lines.length;
                return lines;
              }
              status = "Resize terminal · Esc/Ctrl+C close";
            }
            // Do not uncover the root composer while the transition still owns input.
            const height = Math.min(rows, Math.max(shownRows, 5));
            const lines = Array<string>(height).fill("");
            lines[0] = theme.fg("muted", terminal.truncateToWidth(status, Math.max(1, width)));
            return lines;
          },
          invalidate() { inner?.component.invalidate(); },
          handleInput(data) {
            if (detached || closing) return;
            if (!isCurrent(ctx, bound)) { dismiss(); return; }
            // No buffered input may skip the loading state and activate an unseen screen.
            if (inner?.rendered) inner.component.handleInput?.(data);
            else if (keys.matches(data, "tui.select.cancel")) dismiss();
          },
          handleMouse(event) { return !detached && !closing && inner?.rendered ? inner.component.handleMouse?.(event) : undefined; },
          dispose,
        };
      }, placement);
      // Pi leaves custom() pending when it resets a surface; do not hold the flow lock in that case.
      await Promise.race([hosted, detachedFromHost]);
    } catch (error) { report(error); }
    finally {
      if (bound.dismiss === dismiss) delete bound.dismiss;
      dismiss();
    }
  };

  const openAction: ActionOpener = (id, ctx, bound, approvalsOnly) =>
    withFlow(ctx, bound, async flow => { if (approvalsOnly) await reviewApprovals(ctx, bound, flow, id); else await openViewer(id, ctx, bound, flow); });

  pi.registerCommand("agents", { description: "Open child agents; approvals | status | show <name> | open <name>", async handler(args, ctx) {
    try {
      const bound = resolve(ctx);
      const arg = args.trim();
      if (arg === "approvals") {
        if (ctx.mode !== "tui" || !ctx.hasUI) { emitError(ctx, "Reviewing child approvals requires the interactive Pi TUI."); return; }
        await withFlow(ctx, bound, flow => reviewApprovals(ctx, bound, flow));
        return;
      }
      if (arg === "status") { emitInspection(ctx, await textOutput(bound.runtime, undefined, () => assertCurrent(ctx, bound))); return; }
      const show = /^show\s+(.+)$/.exec(arg);
      if (show) { emitInspection(ctx, await textOutput(bound.runtime, await byName(bound.runtime, show[1]!.trim()), () => assertCurrent(ctx, bound))); return; }
      const open = /^open\s+(.+)$/.exec(arg);
      if (open) {
        if (ctx.mode !== "tui" || !ctx.hasUI) { emitError(ctx, "Opening an agent requires the interactive Pi TUI."); return; }
        await openAction(await byName(bound.runtime, open[1]!.trim()), ctx, bound);
        return;
      }
      if (arg) throw new Error("Usage: /agents | /agents approvals | /agents status | /agents show <name> | /agents open <name>");
      if (ctx.mode !== "tui" || !ctx.hasUI) { emitInspection(ctx, await textOutput(bound.runtime, undefined, () => assertCurrent(ctx, bound))); return; }
      await withFlow(ctx, bound, async flow => {
        const { signal } = flow;
        const state = newPickerState();
        while (!signal.aborted && isCurrent(ctx, bound)) {
          const selected = await pickChild(ctx, bound, flow, state);
          if (!selected || signal.aborted || !isCurrent(ctx, bound)) return;
          try {
            if (await openViewer(selected.id, ctx, bound, flow) !== "back") return;
          }
          catch (error) {
            if (signal.aborted || !isCurrent(ctx, bound)) return;
            reportActionError(ctx, error);
          }
        }
      });
    } catch (error) { reportActionError(ctx, error); }
  } });

  function pickChild(ctx: ExtensionContext, bound: AgentsViewBound, { present, signal }: Flow, state: ReturnType<typeof newPickerState>) {
    const runtime = bound.runtime;
    return present<Picked>((tui, theme, keys, finish, availableRows) => {
      const picker = new AgentPicker(tui, theme, keys, state, oneLine, finish, availableRows);
      let dirty = false;
      let refreshing = false;
      let disposed = false;
      const current = () => !disposed && !signal.aborted && isCurrent(ctx, bound);
      const refresh = async () => {
        if (!current()) return;
        dirty = true;
        if (refreshing) return;
        refreshing = true;
        try {
          while (dirty && current()) {
            dirty = false;
            const rows = ownedTree(runtime, await runtime.sessions.listAgents(runtime.scope.rootAgentId));
            const pending = new Set<string>();
            for (const { agent } of rows) {
              if (!current()) return;
              if ((await runtime.approvals.pendingFor(agent.id)).some(request => isActiveChildApproval(request, agent))) pending.add(agent.id);
            }
            if (current() && !dirty) picker.update(rows, pending);
          }
        } catch (error) { if (current()) { reportActionError(ctx, error); finish(); } }
        finally { refreshing = false; }
      };
      const subscriptions = (["agent.changed", "approval.requested", "approval.resolved", "group.created"] as const)
        .map(event => runtime.events.subscribe(event, () => { void refresh(); }));
      void refresh();
      return Object.assign(picker, { dispose() {
        disposed = true;
        picker.focused = false;
        for (const unsubscribe of subscriptions.splice(0)) unsubscribe();
      } });
    });
  }

  return openAction;
}
