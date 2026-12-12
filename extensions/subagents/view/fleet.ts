import { createRequire } from "node:module";
import { CustomEditor } from "@earendil-works/pi-coding-agent";
import type { ExtensionContext } from "../../../core/pi/index.ts";
import type { ChildRunMetrics, HarnessRuntime } from "../../../core/runtime/index.ts";
import type { AgentRecord } from "../../../core/sessions/index.ts";
import { clock, requireOwnedChild } from "./chat.ts";
import { native, oneLine, type Theme, type Tui } from "./chat-native.ts";

const { isKeyRelease, decodeKittyPrintable } = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"))("@earendil-works/pi-tui") as {
  isKeyRelease(data: string): boolean;
  decodeKittyPrintable(data: string): string | undefined;
};

export const FLEET_WIDGET = "subagents-fleet";
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const ACTIVE = ["starting", "running", "waiting-approval", "stopping"];
const SETTLED = ["completed", "failed", "interrupted"];
/** A settled agent stays listed this long after its last update. */
export const RECENT_MS = 60_000;

export type FleetKind = "running" | "approval" | "done" | "failed" | "stopped";
export interface FleetRow { id: string; name: string; kind: FleetKind; model: string; startedAt?: number; endedAt?: number }

interface FleetTui { getFocusedComponent?(): unknown; hasOverlay?(): boolean; requestRender?(): void }

const statusWord: Record<FleetKind, string> = { running: "running", approval: "approval", done: "done", failed: "failed", stopped: "stopped" };

export function fleetSummary(rows: readonly FleetRow[]): string {
  const running = rows.filter(row => row.kind === "running").length;
  const approval = rows.filter(row => row.kind === "approval").length;
  const parts = [running ? `${running} running` : "", approval ? `${approval} needs approval` : ""].filter(Boolean);
  return ` ● main · ${rows.length} ${rows.length === 1 ? "agent" : "agents"}${parts.length ? ` (${parts.join(", ")})` : ""} · ↓ manage`;
}

export function fleetLines(rows: readonly FleetRow[], selected: number, width: number, now: number, theme: Pick<Theme, "fg">): string[] {
  const fit = (text: string) => native.truncateToWidth(text, Math.max(1, width));
  const nameWidth = Math.min(20, Math.max(...rows.map(row => native.visibleWidth(row.name)), 4));
  const modelWidth = Math.min(24, Math.max(...rows.map(row => native.visibleWidth(row.model)), 4));
  const pad = (text: string, cells: number) => {
    const cut = native.truncateToWidth(text, cells);
    return cut + " ".repeat(Math.max(0, cells - native.visibleWidth(cut)));
  };
  const frame = Math.floor(now / 100);
  const glyph = (kind: FleetKind) => kind === "running" ? SPINNER[frame % SPINNER.length]! : kind === "approval" ? "!" : kind === "done" ? "✓" : kind === "failed" ? "✗" : "■";
  const color = (kind: FleetKind) => kind === "approval" ? "warning" : kind === "failed" ? "error" : kind === "done" ? "success" : kind === "running" ? "accent" : "muted";
  const lines = [fit("   main")];
  rows.forEach((row, index) => {
    const time = row.startedAt === undefined ? "" : ` · ${clock((row.endedAt ?? now) - row.startedAt)}`;
    const text = fit(`${index === selected ? " ▸ " : "   "}${glyph(row.kind)} ${pad(row.name, nameWidth)} ${pad(statusWord[row.kind], 9)} · ${pad(row.model, modelWidth)}${time}`);
    lines.push(index === selected ? theme.fg("accent", text) : theme.fg(color(row.kind) as Parameters<Theme["fg"]>[0], text));
  });
  lines.push(theme.fg("dim", fit(" ↑↓ select · enter open · esc back")));
  return lines;
}

/** Plain text, bracketed paste, or a Kitty/modifyOtherKeys-encoded printable key. */
export function isPrintable(data: string): boolean {
  if (!data.length) return false;
  if (data.startsWith("\x1b[200~")) return true;
  if (!/[\x00-\x1f\x7f]/.test(data)) return true;
  try { if (decodeKittyPrintable(data) !== undefined) return true; } catch { /* Not Kitty-encoded. */ }
  // xterm modifyOtherKeys: CSI 27;mod;code~ is printable only when unmodified or Shift-only.
  const other = /^\x1b\[27;([12]);(\d+)~$/.exec(data);
  return !!other && Number(other[2]) >= 0x20 && Number(other[2]) !== 0x7f;
}

/**
 * Below-editor fleet list. Collapsed it is one summary row; `↓`/`←` on an empty, focused prompt
 * editor with no overlay expands it. Only keys it handles while expanded are consumed.
 */
export function installFleetView(runtime: HarnessRuntime, ctx: ExtensionContext, open: (id: string) => void, signal: AbortSignal,
  clock_: () => number = Date.now): () => void {
  if (typeof ctx.ui.setWidget !== "function") return () => {};
  let closed = false, refreshing = false, dirty = false;
  let rows: FleetRow[] = [];
  let expanded = false, selected = 0;
  let paintedId: string | undefined;
  let paintTui: FleetTui | undefined;
  let ticker: ReturnType<typeof setInterval> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const metrics = new Map<string, ChildRunMetrics>();
  const settledAt = new Map<string, { run: string; at: number }>();
  const subscriptions: (() => void)[] = [];
  const sessionId = ctx.sessionManager?.getSessionId();
  const current = () => !closed && !signal.aborted && !runtime.native?.signal.aborted && ctx.sessionManager?.getSessionId() === sessionId;
  const render = () => paintTui?.requestRender?.();
  const stopTicker = () => { if (ticker) clearInterval(ticker); ticker = undefined; };

  const publish = () => {
    if (!current()) return;
    if (!rows.length) {
      expanded = false; stopTicker(); paintTui = undefined;
      ctx.ui.setWidget(FLEET_WIDGET, undefined);
      return;
    }
    selected = Math.min(selected, rows.length - 1);
    ctx.ui.setWidget(FLEET_WIDGET, (tui: Tui, theme: Theme) => {
      paintTui = tui as unknown as FleetTui;
      if (!ticker && rows.some(row => row.kind === "running")) {
        ticker = setInterval(() => { if (!current()) stopTicker(); else if (expanded) render(); }, 100);
        (ticker as { unref?(): void }).unref?.();
      }
      return {
        invalidate() {},
        render(width: number) {
          if (!current() || !rows.length) return [];
          paintedId = expanded ? rows[selected]?.id : undefined;
          if (!expanded) return [theme.fg("muted", native.truncateToWidth(fleetSummary(rows), Math.max(1, width)))];
          return fleetLines(rows, selected, width, clock_(), theme);
        },
      };
    }, { placement: "belowEditor" });
  };

  const refresh = async () => {
    if (refreshing) { dirty = true; return; }
    refreshing = true;
    try {
      do {
        dirty = false;
        const listed = await runtime.sessions.listAgents(runtime.scope.rootAgentId);
        const root = listed.find(agent => agent.id === runtime.scope.rootAgentId);
        const now = clock_();
        const next: FleetRow[] = [];
        const recency = new Map<string, number>();
        let wake = Infinity;
        for (const candidate of listed) {
          if (candidate.id === runtime.scope.agentId || candidate.id === runtime.scope.rootAgentId) continue;
          let agent: AgentRecord;
          try { agent = await requireOwnedChild(runtime, candidate.id); } catch { continue; }
          const run = agent.activeRunId ?? agent.lastRunId;
          if (!run) continue;
          let kind: FleetKind;
          if (ACTIVE.includes(agent.status)) {
            const pending = agent.activeRunId ? await runtime.approvals.pendingFor(agent.id) : [];
            kind = agent.status === "waiting-approval" || pending.some(request => request.status === "pending" && request.childRunId === agent.activeRunId) ? "approval" : "running";
          } else if (SETTLED.includes(agent.status)) {
            if (settledAt.get(agent.id)?.run !== run) {
              const updated = Date.parse(agent.updatedAt);
              settledAt.set(agent.id, { run, at: Number.isFinite(updated) ? Math.min(updated, now) : now });
            }
            const expires = settledAt.get(agent.id)!.at + RECENT_MS;
            if (expires <= now) continue;
            wake = Math.min(wake, expires);
            kind = agent.status === "completed" ? "done" : agent.status === "failed" ? "failed" : "stopped";
          } else continue;
          const found = metrics.get(`${agent.id}\u0000${run}`);
          const inherited = !!root && root.model?.provider === agent.model?.provider && root.model?.id === agent.model?.id;
          const model = inherited || !agent.model ? "inherited model" : oneLine(`${agent.model.provider}/${agent.model.id}`);
          const updated = Date.parse(agent.updatedAt);
          recency.set(agent.id, Math.max(found?.endedAt ?? -Infinity, found?.startedAt ?? -Infinity, Number.isFinite(updated) ? updated : -Infinity));
          next.push({ id: agent.id, name: oneLine(agent.name ?? "agent"), kind, model,
            ...(found ? { startedAt: found.startedAt, ...(found.endedAt === undefined ? {} : { endedAt: found.endedAt }) } : {}) });
        }
        // Most recent activity first; equal times keep newest creation (later listing) first.
        const order = new Map(next.map((row, index) => [row.id, index]));
        next.sort((a, b) => recency.get(b.id)! - recency.get(a.id)! || order.get(b.id)! - order.get(a.id)!);
        if (!current()) return;
        const focusedId = rows[selected]?.id;
        rows = next;
        const keep = rows.findIndex(row => row.id === focusedId);
        selected = keep >= 0 ? keep : Math.min(selected, Math.max(0, rows.length - 1));
        if (timer) clearTimeout(timer);
        timer = Number.isFinite(wake) ? setTimeout(request, Math.max(1, wake - clock_())) : undefined;
        (timer as { unref?(): void } | undefined)?.unref?.();
        publish();
      } while (dirty && current());
    } catch { /* Listing failures leave the last projection; the next event retries. */ }
    finally { refreshing = false; }
  };
  const request = () => { if (current()) void refresh(); };

  const editorReady = (): boolean => {
    const tui = paintTui;
    if (!tui || typeof tui.getFocusedComponent !== "function") return false;
    if (typeof tui.hasOverlay === "function" && tui.hasOverlay()) return false;
    if (!(tui.getFocusedComponent() instanceof CustomEditor)) return false;
    try { return ctx.ui.getEditorText() === ""; } catch { return false; }
  };
  const collapse = () => { expanded = false; render(); };
  const offInput = typeof ctx.ui.onTerminalInput === "function" ? ctx.ui.onTerminalInput(data => {
    if (!current() || !rows.length || isKeyRelease(data)) return undefined;
    if (!editorReady()) { if (expanded) collapse(); return undefined; }
    const key = (name: string) => native.matchesKey(data, name);
    if (!expanded) {
      if (key("down") || key("left")) { expanded = true; selected = Math.min(selected, rows.length - 1); render(); return { consume: true }; }
      return undefined;
    }
    if (key("escape")) { collapse(); return { consume: true }; }
    if (key("up")) { if (selected === 0) collapse(); else { selected--; render(); } return { consume: true }; }
    if (key("down")) { selected = Math.min(rows.length - 1, selected + 1); render(); return { consume: true }; }
    if (key("enter") || key("return")) {
      const row = rows[selected];
      // Open only what the user saw highlighted; a moved selection just repaints.
      if (!row || row.id !== paintedId) { render(); return { consume: true }; }
      collapse();
      void requireOwnedChild(runtime, row.id).then(agent => {
        if (current() && agent.id === row.id && editorReady()) open(row.id);
      }, () => {});
      return { consume: true };
    }
    // Printable text collapses the list and falls through to the editor; other keys pass through untouched.
    if (isPrintable(data)) collapse();
    return undefined;
  }) : () => {};

  const dispose = () => {
    if (closed) return;
    closed = true;
    stopTicker();
    if (timer) clearTimeout(timer);
    offInput();
    for (const off of subscriptions.splice(0)) off();
    signal.removeEventListener("abort", dispose);
    try { ctx.ui.setWidget(FLEET_WIDGET, undefined); } catch { /* Closed UI. */ }
  };
  for (const event of ["agent.changed", "group.created", "run.settled", "approval.requested", "approval.resolved"] as const) subscriptions.push(runtime.events.subscribe(event, request));
  subscriptions.push(runtime.events.subscribe("child.metrics.changed", event => {
    if (!current() || typeof event?.agentId !== "string" || typeof event.runId !== "string") return;
    metrics.set(`${event.agentId}\u0000${event.runId}`, event);
    if (metrics.size > 64) metrics.delete(metrics.keys().next().value!);
    const row = rows.find(row => row.id === event.agentId);
    if (row) {
      rows = rows.map(item => item === row ? { ...row, startedAt: event.startedAt, ...(event.endedAt === undefined ? {} : { endedAt: event.endedAt }) } : item);
      render();
    }
  }));
  signal.addEventListener("abort", dispose, { once: true });
  request();
  return dispose;
}
