import type { ExtensionAPI, ExtensionContext, NativeFeatureAccess } from "../../../core/pi/index.ts";
import type { HarnessRuntime } from "../../../core/runtime/index.ts";
import type { PendingApproval } from "../../../core/sessions/index.ts";
import type { RunId } from "../../../core/types.ts";
import { registerAgentsMenu, safeText, type AgentsViewBound } from "./menu.ts";
import { native } from "./chat-native.ts";
import { requireOwnedChild } from "./chat.ts";
import { activeApprovalRun, isActiveChildApproval, sameApprovalBinding } from "./approvals.ts";
import { installBackgroundWidget } from "./widget.ts";
import { installFleetView } from "./fleet.ts";
import { MentionIndex, mentionAutocomplete, routeMention } from "./mentions.ts";
import { installLifecycleBus } from "./events.ts";
import { registerCompletionRenderer, registerResultRenderer } from "./completion.ts";

/** Shared per-registration root binding for mentions, the lifecycle bus and completion cards. */
function registerRootExtras(pi: ExtensionAPI): (runtime: HarnessRuntime, ctx: ExtensionContext, signal: AbortSignal) => () => void {
  let index: MentionIndex | undefined;
  const wrapped = new WeakSet<object>();
  // Legacy `subagents.completion.v1` entries in older sessions still render; new background results
  // render once, as the delivered result message itself (no separate completion card).
  registerCompletionRenderer(pi);
  registerResultRenderer(pi);
  pi.on("input", (event, ctx) => routeMention(event, index && !index.closed && index.binding.context.sessionManager.getSessionId() === ctx.sessionManager.getSessionId() ? index : undefined, ctx));
  return (runtime, ctx, signal) => {
    if (signal.aborted || runtime.scope.agentId !== runtime.scope.rootAgentId) return () => {};
    const mine = new MentionIndex({ runtime, context: ctx, signal });
    index = mine;
    if (ctx.mode === "tui" && ctx.hasUI && typeof ctx.ui.addAutocompleteProvider === "function" && !wrapped.has(ctx.ui)) {
      wrapped.add(ctx.ui);
      // Pi has no removal API; the wrapper defers to the base provider whenever unbound.
      ctx.ui.addAutocompleteProvider(mentionAutocomplete(() => index));
    }
    const offBus = installLifecycleBus(pi, runtime, signal);
    return () => {
      offBus();
      mine.close();
      if (index === mine) index = undefined;
    };
  };
}

const APPROVAL_NOTICE_TYPE = "subagents.approval-notice.v1";
interface ApprovalNotice { version: 1; approvalId: string; childId: string; operation: string; label?: string }
type ActiveApprovalNotice = ApprovalNotice & { childRunId: RunId };

/** Public label only: the agent's name, never its internal ID. */
function noticeWho(notice: ApprovalNotice): string { return notice.label ? `@${safeText(notice.label)}` : "a subagent"; }

function noticeData(value: unknown): ApprovalNotice | undefined {
  if (!value || typeof value !== "object") return undefined;
  const data = value as Partial<ApprovalNotice>;
  return data.version === 1 && typeof data.approvalId === "string" && typeof data.childId === "string" && typeof data.operation === "string"
    ? { version: 1, approvalId: data.approvalId, childId: data.childId, operation: data.operation, ...(typeof data.label === "string" ? { label: data.label } : {}) }
    : undefined;
}

function registerApprovalNoticeRenderer(pi: ExtensionAPI, pending: ReadonlyMap<string, ActiveApprovalNotice>): void {
  if (typeof pi.registerEntryRenderer !== "function") return;
  pi.registerEntryRenderer<ApprovalNotice>(APPROVAL_NOTICE_TYPE, (entry, _options, theme) => {
    const notice = noticeData(entry.data);
    if (!notice) return undefined;
    return {
      invalidate() {},
      render(width: number) {
        // Pi retains this component between approval events and may build it before hydration.
        const active = pending.get(notice.approvalId);
        if (!active || active.childId !== notice.childId || active.operation !== notice.operation) return [];
        const line = `/agents approvals · Child approval pending · ${noticeWho(notice)} · ${safeText(notice.operation)}`;
        return [theme.fg("accent", native.truncateToWidth(line, Math.max(1, width)))];
      },
    };
  });
}

function installApprovalNotices(pi: ExtensionAPI, runtime: HarnessRuntime, ctx: ExtensionContext, signal: AbortSignal,
  states: Map<string, ActiveApprovalNotice>): () => void {
  if (signal.aborted || ctx.mode !== "tui" || !ctx.hasUI || typeof ctx.ui.setWidget !== "function" || typeof ctx.ui.notify !== "function") return () => {};
  let closed = false;
  const current = () => !closed && !signal.aborted;
  const existing = new Set(ctx.sessionManager.getEntries().flatMap((entry) => {
    if (entry.type !== "custom" || entry.customType !== APPROVAL_NOTICE_TYPE) return [];
    const notice = noticeData(entry.data);
    return notice ? [notice.approvalId] : [];
  }));
  const resolved = new Set<string>();
  const observedRuns = new Map<string, { runId: RunId | undefined }>();
  // Clearing an unused widget key requests a stock Pi render without adding chat entries.
  const redraw = () => ctx.ui.setWidget(APPROVAL_NOTICE_TYPE, undefined);
  const publishPending = async (request: PendingApproval): Promise<void> => {
    const { id: approvalId, childRunId } = request;
    if (!childRunId) return;
    const childId = request.binding.agentId;
    const before = observedRuns.get(childId);
    // A run change observed during the async lookup also invalidates the notice.
    const live = () => {
      const observed = observedRuns.get(childId);
      return current() && !resolved.has(approvalId) && (observed === before || observed?.runId === childRunId);
    };
    const child = await requireOwnedChild(runtime, childId);
    if (!live() || !isActiveChildApproval(request, child) || !live()) return;
    const pending = await runtime.approvals.pendingFor(childId);
    if (!live()) return;
    const fresh = pending.find((item) => item.id === approvalId);
    if (fresh?.status !== "pending" || fresh.childRunId !== childRunId || !sameApprovalBinding(fresh.binding, request.binding)) return;
    const notice: ApprovalNotice = { version: 1, approvalId, childId, operation: fresh.binding.operation, ...(child.name ? { label: child.name } : {}) };
    states.set(approvalId, { ...notice, childRunId });
    if (existing.has(approvalId)) { redraw(); return; }
    existing.add(approvalId);
    try { pi.appendEntry(APPROVAL_NOTICE_TYPE, notice); }
    catch {
      existing.delete(approvalId);
      if (live()) ctx.ui.notify(`Child approval pending for ${noticeWho(notice)}; review with /agents approvals.`, "warning");
    }
  };
  const publish = (request: PendingApproval) => publishPending(request).catch(() => {
    // Ownership or broker lookups can fail during settlement. The menu and widget recheck independently.
  });
  const offRequested = runtime.events.subscribe("approval.requested", (request) => { void publish(request); });
  const offResolved = runtime.events.subscribe("approval.resolved", ({ id }) => {
    if (!current()) return;
    resolved.add(id);
    if (states.delete(id)) redraw();
  });
  const offAgent = runtime.events.subscribe("agent.changed", agent => {
    if (!current()) return;
    const runId = activeApprovalRun(agent);
    observedRuns.set(agent.id, { runId });
    let changed = false;
    for (const [id, notice] of states) if (notice.childId === agent.id && notice.childRunId !== runId) {
      states.delete(id);
      changed = true;
    }
    if (changed) redraw();
  });
  const hydrate = async () => {
    try {
      for (const request of await runtime.approvals.pendingFor()) {
        if (!current()) return;
        await publish(request);
      }
    } catch { /* A missing baseline cannot establish that an approval is pending. */ }
  };
  const dispose = () => {
    if (closed) return;
    closed = true;
    offRequested(); offResolved(); offAgent();
    resolved.clear();
    observedRuns.clear();
    signal.removeEventListener("abort", dispose);
  };
  signal.addEventListener("abort", dispose, { once: true });
  void hydrate();
  return dispose;
}

interface NativeBound extends AgentsViewBound {}
interface ManagedBound extends AgentsViewBound { lifetime: AbortController }

export function registerNativeAgentsView(pi: ExtensionAPI, access: NativeFeatureAccess): void {
  let bound: NativeBound | undefined;
  const current = (ctx: ExtensionContext): NativeBound => {
    const runtime = access.requireRuntime(ctx);
    if (!bound || bound.closed || bound.signal.aborted || bound.runtime !== runtime) throw new Error("Agents view is not bound to this root session.");
    return bound;
  };
  const openAction = registerAgentsMenu(pi, current, { overlay: true });
  const bindExtras = registerRootExtras(pi);
  const noticeStates = new Map<string, ActiveApprovalNotice>();
  registerApprovalNoticeRenderer(pi, noticeStates);
  access.onLifecycle({ ready(runtime, host) {
    if (runtime.scope.agentId !== runtime.scope.rootAgentId) return;
    const view: NativeBound = { runtime, context: host.context, closed: false, signal: host.signal, drafts: new Map() };
    bound = view;
    let offWidget = () => {};
    const offNotices = installApprovalNotices(pi, runtime, host.context, host.signal, noticeStates);
    const offExtras = bindExtras(runtime, host.context, host.signal);
    const close = () => {
      if (view.closed) return;
      view.closed = true;
      offExtras();
      view.dismiss?.();
      view.drafts.clear();
      offWidget();
      offNotices();
      noticeStates.clear();
      host.signal.removeEventListener("abort", close);
      if (bound === view) bound = undefined;
    };
    host.signal.addEventListener("abort", close, { once: true });
    if (host.context.mode === "tui" && host.context.hasUI && typeof host.context.ui.setWidget === "function") {
      offWidget = installBackgroundWidget(runtime, host.context, (id: string, approval?: boolean) => {
        if (view.closed || host.signal.aborted) return;
        void openAction(id, host.context, view, approval).catch((error) => {
          if (!view.closed && !host.signal.aborted) host.context.ui.notify(error instanceof Error ? error.message : String(error), "warning");
        });
      }, host.signal);
      const offTree = offWidget;
      const offFleet = installFleetView(runtime, host.context, (id: string) => {
        if (view.closed || host.signal.aborted) return;
        void openAction(id, host.context, view).catch((error) => {
          if (!view.closed && !host.signal.aborted) host.context.ui.notify(error instanceof Error ? error.message : String(error), "warning");
        });
      }, host.signal);
      offWidget = () => { offTree(); offFleet(); };
    }
    return close;
  } });
}

export function registerManagedAgentsView(pi: ExtensionAPI, runtime: HarnessRuntime): void {
  if (runtime.scope.agentId !== runtime.scope.rootAgentId) return;
  let bound: ManagedBound | undefined;
  const current = (ctx: ExtensionContext): ManagedBound => {
    if (!bound || bound.closed || bound.signal.aborted || bound.context.sessionManager.getSessionId() !== ctx.sessionManager.getSessionId() || bound.context.sessionManager.getSessionFile() !== ctx.sessionManager.getSessionFile()) throw new Error("Agents view is not bound to this root session.");
    return bound;
  };
  const openAction = registerAgentsMenu(pi, current);
  const bindExtras = registerRootExtras(pi);
  const noticeStates = new Map<string, ActiveApprovalNotice>();
  registerApprovalNoticeRenderer(pi, noticeStates);
  let extrasCleanup: (() => void) | undefined;
  let noticeCleanup: (() => void) | undefined;
  let widgetCleanup: (() => void) | undefined;
  const closeBound = () => {
    if (bound) {
      bound.closed = true;
      bound.lifetime.abort();
      bound.dismiss?.();
      bound.drafts.clear();
    }
    widgetCleanup?.();
    widgetCleanup = undefined;
    noticeCleanup?.();
    noticeCleanup = undefined;
    extrasCleanup?.();
    extrasCleanup = undefined;
    noticeStates.clear();
    bound = undefined;
  };
  pi.on("session_start", (_event, ctx) => {
    closeBound();
    const lifetime = new AbortController();
    const view: ManagedBound = { runtime, context: ctx, closed: false, signal: lifetime.signal, lifetime, drafts: new Map() };
    bound = view;
    noticeCleanup = installApprovalNotices(pi, runtime, ctx, lifetime.signal, noticeStates);
    extrasCleanup = bindExtras(runtime, ctx, lifetime.signal);
    if (ctx.mode === "tui" && ctx.hasUI && typeof ctx.ui.setWidget === "function") {
      widgetCleanup = installBackgroundWidget(runtime, ctx, (id: string, approval?: boolean) => {
        if (view.closed || lifetime.signal.aborted) return;
        void openAction(id, ctx, view, approval).catch((error) => {
          if (!view.closed && !lifetime.signal.aborted) ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
        });
      }, lifetime.signal);
      const offTree = widgetCleanup;
      const offFleet = installFleetView(runtime, ctx, (id: string) => {
        if (view.closed || lifetime.signal.aborted) return;
        void openAction(id, ctx, view).catch((error) => {
          if (!view.closed && !lifetime.signal.aborted) ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
        });
      }, lifetime.signal);
      widgetCleanup = () => { offTree(); offFleet(); };
    }
  });
  pi.on("session_shutdown", () => closeBound());
}
