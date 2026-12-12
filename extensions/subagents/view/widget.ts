import type { ExtensionContext } from "../../../core/pi/index.ts";
import type { ChildRunMetrics, HarnessRuntime } from "../../../core/runtime/index.ts";
import type { AgentRecord } from "../../../core/sessions/index.ts";
import { requireOwnedChild, sameChildIdentity } from "./chat.ts";
import { clickOn, native, oneLine, stillDisplayed, type Theme, type Tui } from "./chat-native.ts";

const WIDGET = "subagents-background";
/** Agent rows (targets plus structural ancestors) in a generous terminal. */
const MAX_ROWS = 6;
const FAILURE_TTL = 30_000;
const SUCCESS_TTL = 10_000;
/** A recent success stays beside still-active work, but never indefinitely. */
const SUCCESS_WITH_WORK_TTL = 60_000;
const FRAME_MS = 100;
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const ACTIVE = ["starting", "running", "waiting-approval", "stopping"];
const MAX_METRICS = 64;

type Kind = "approval" | "active" | "failed" | "stopped" | "done";
interface Row { agent: AgentRecord; run: string; approvals: string[]; kind: Kind; expires?: number }
interface DisplayRow { agent: AgentRecord; row?: Row; prefix: string; subPrefix: string }
/** `rows` is a priority-sorted pre-order forest; connectors are laid out per render. */
interface Projection { rows: DisplayRow[]; overflow: number; counts: Record<Kind, number> }
interface Laid { display: DisplayRow; prefix: string; subPrefix: string }
interface Hit { row: Row; markerStart: number; markerEnd: number; markerShown: boolean; width: number; text: string; approval: boolean }
interface TreeNode { display: DisplayRow; children: TreeNode[] }
type Color = Parameters<Theme["fg"]>[0];
interface Segment { text: string; color?: Color; bold?: boolean }

const emptyCounts = (): Record<Kind, number> => ({ approval: 0, active: 0, failed: 0, stopped: 0, done: 0 });
const emptyProjection = (): Projection => ({ rows: [], overflow: 0, counts: emptyCounts() });

function liveApprovalIds(requests: readonly { id: string; status: string }[], activeRunId: string | undefined, childStatus: string): string[] {
  if (!activeRunId || (childStatus !== "running" && childStatus !== "waiting-approval")) return [];
  return requests.flatMap(request => {
    const childRunId = (request as typeof request & { childRunId?: string }).childRunId;
    return request.status === "pending" && childRunId === activeRunId ? [request.id] : [];
  });
}

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
function tokens(count: number): string {
  if (count < 1000) return `${count} tokens`;
  if (count < 1_000_000) return `${(count / 1000).toFixed(count < 100_000 ? 1 : 0)}k tokens`;
  return `${(count / 1_000_000).toFixed(1)}M tokens`;
}
function elapsed(ms: number): string {
  const seconds = Math.max(0, ms) / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m ${Math.floor(seconds % 60)}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
/** Friendly label only: stable slug from the broker record, else the generic kind. */
function label(agent: AgentRecord): string {
  const name = agent.name ? oneLine(agent.name).trim() : "";
  return name ? native.truncateToWidth(name, 24) : "Agent";
}

/** Passive projection only: no runner lookup, session reopen, or control calls. */
export function installBackgroundWidget(runtime: HarnessRuntime, ctx: ExtensionContext,
  open: (id: string, approval?: boolean) => void, signal: AbortSignal): () => void {
  let closed = false;
  let dirty = false;
  let refreshing = false;
  let revision = 0;
  let refreshEpoch = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ticker: ReturnType<typeof setInterval> | undefined;
  let paintTui: Tui | undefined;
  let projection: Projection = emptyProjection();
  let owned = new Set<string>();
  const settled = new Map<string, { run: string; at: number }>();
  /** Ephemeral counters keyed by exact child+run; an old run can never overwrite a newer one. */
  const metrics = new Map<string, ChildRunMetrics>();
  const metricsKey = (agentId: string, runId: string) => `${agentId}\u0000${runId}`;
  const subscriptions: (() => void)[] = [];
  const sessionId = ctx.sessionManager?.getSessionId();
  const sessionFile = ctx.sessionManager?.getSessionFile();
  const current = () => !closed && !signal.aborted && !runtime.native?.signal.aborted &&
    ctx.sessionManager?.getSessionId() === sessionId && ctx.sessionManager?.getSessionFile() === sessionFile;

  const openHit = async (hit: Hit, generation: number) => {
    try {
      const { row, approval } = hit;
      const valid = (agent: AgentRecord) => current() && revision === generation &&
        !(row.expires !== undefined && row.expires <= Date.now()) && sameChildIdentity(row.agent, agent) &&
        row.agent.task === agent.task && row.agent.status === agent.status &&
        row.agent.activeRunId === agent.activeRunId && row.agent.lastRunId === agent.lastRunId &&
        (agent.activeRunId ?? agent.lastRunId) === row.run;
      if (!current() || revision !== generation) return;
      let agent = await requireOwnedChild(runtime, row.agent.id);
      if (!valid(agent)) return;
      if (row.approvals.length) {
        if (agent.activeRunId !== row.run || (agent.status !== "running" && agent.status !== "waiting-approval")) return;
        const pending = await runtime.approvals.pendingFor(row.agent.id);
        const currentIds = liveApprovalIds(pending, agent.activeRunId, agent.status);
        if (currentIds.length !== row.approvals.length || !currentIds.every(id => row.approvals.includes(id))) return;
      }
      agent = await requireOwnedChild(runtime, row.agent.id);
      if (!valid(agent) || (row.approvals.length > 0 && (agent.activeRunId !== row.run ||
          (agent.status !== "running" && agent.status !== "waiting-approval")))) return;
      open(agent.id, approval);
    } catch { /* A stale, inaccessible, or replaced row is not an action target. */ }
  };
  const clearTimer = () => { if (timer) clearTimeout(timer); timer = undefined; };
  const stopTicker = () => { if (ticker) clearInterval(ticker); ticker = undefined; };
  const sameProjection = (a: Projection, b: Projection): boolean => a.overflow === b.overflow && a.rows.length === b.rows.length &&
    (Object.keys(a.counts) as Kind[]).every(kind => a.counts[kind] === b.counts[kind]) &&
    a.rows.every((left, index) => {
      const right = b.rows[index]!;
      if (left.agent.parentId !== right.agent.parentId || !sameChildIdentity(left.agent, right.agent) ||
          left.agent.task !== right.agent.task || left.agent.name !== right.agent.name ||
          left.agent.status !== right.agent.status || left.agent.latestActivity !== right.agent.latestActivity ||
          left.agent.activeRunId !== right.agent.activeRunId || left.agent.lastRunId !== right.agent.lastRunId || !!left.row !== !!right.row) return false;
      if (!left.row || !right.row) return true;
      return left.row.run === right.row.run && left.row.kind === right.row.kind && left.row.expires === right.row.expires &&
        left.row.approvals.length === right.row.approvals.length && left.row.approvals.every((id, i) => id === right.row!.approvals[i]);
    });

  /** Run metrics only for the exact displayed run; a replaced/resumed run never inherits counters. */
  const runMetrics = (row: Row): ChildRunMetrics | undefined => {
    const found = metrics.get(metricsKey(row.agent.id, row.run));
    return found && found.runId === row.run && found.agentId === row.agent.id ? found : undefined;
  };
  const activityText = (row: Row, found: ChildRunMetrics | undefined): string => {
    if (row.approvals.length || row.agent.status === "waiting-approval") return "waiting for approval";
    if (row.agent.status === "stopping") return "stopping…";
    if (row.agent.status === "starting") return "starting…";
    if (found && found.endedAt === undefined) {
      if (found.activity === "tool") return found.toolName ? `using ${oneLine(found.toolName).slice(0, 32)}…` : "using a tool…";
      if (found.activity === "writing") return "writing…";
      if (found.activity === "thinking") return "thinking…";
    }
    const latest = row.agent.latestActivity ? oneLine(row.agent.latestActivity).trim() : "";
    return latest ? native.truncateToWidth(latest, 48) : "working…";
  };
  const glyph = (row: Row, frame: number): Segment => {
    if (row.approvals.length || row.agent.status === "waiting-approval") return { text: "!", color: "warning", bold: true };
    switch (row.kind) {
      case "done": return { text: "✓", color: "success" };
      case "failed": return { text: "✗", color: "error" };
      case "stopped": return { text: "■", color: "warning" };
      default: return { text: SPINNER[frame % SPINNER.length]!, color: "accent" };
    }
  };
  const stats = (row: Row, found: ChildRunMetrics | undefined, now: number): string[] => {
    const parts: string[] = [];
    const status = row.agent.status === "starting" ? "starting" : row.agent.status === "stopping" ? "stopping"
      : row.agent.status === "waiting-approval" ? "waiting" : row.kind === "failed" ? "failed" : row.kind === "stopped" ? "stopped" : undefined;
    if (status) parts.push(status);
    if (found) {
      if (found.toolUses > 0) parts.push(plural(found.toolUses, "tool use"));
      parts.push(tokens(found.tokens));
      parts.push(elapsed((found.endedAt ?? now) - found.startedAt));
    }
    return parts;
  };

  const publish = () => {
    if (!current()) return;
    stopTicker();
    if (!projection.rows.length) { paintTui = undefined; ctx.ui.setWidget(WIDGET, undefined); return; }
    const generation = revision;
    const displayed = projection;
    const rank: Record<Kind, number> = { approval: 0, active: 1, failed: 2, stopped: 2, done: 3 };
    const prioritized = displayed.rows.filter(display => display.row)
      .map((display, index) => ({ display, index }))
      .sort((a, b) => rank[a.display.row!.kind] - rank[b.display.row!.kind] || a.index - b.index).map(item => item.display);
    const byAgent = new Map(displayed.rows.map(display => [display.agent.id, display]));
    /** Displayed ancestors, nearest first (selection keeps every chain complete). */
    const ancestorsOf = new Map(displayed.rows.map(display => {
      const chain: DisplayRow[] = [];
      for (let parent = byAgent.get(display.agent.parentId ?? ""); parent && !chain.includes(parent); parent = byAgent.get(parent.agent.parentId ?? "")) chain.push(parent);
      return [display, chain] as const;
    }));
    /** Contracts the pre-order to the chosen rows; a promoted row hangs off its nearest shown ancestor. */
    const layout = (rows: DisplayRow[], footer: boolean): Laid[] => {
      const shown = new Set(rows);
      const children = new Map<DisplayRow | undefined, DisplayRow[]>();
      for (const display of rows) {
        const parent = ancestorsOf.get(display)!.find(ancestor => shown.has(ancestor));
        children.set(parent, [...children.get(parent) ?? [], display]);
      }
      const laid: Laid[] = [];
      const walk = (parent: DisplayRow | undefined, continuation: string) => {
        const siblings = children.get(parent) ?? [];
        siblings.forEach((display, index) => {
          // The footer, when present, is the top level's final `└─`.
          const last = index === siblings.length - 1 && (parent !== undefined || !footer);
          const next = `${continuation}${last ? "   " : "│  "}`;
          laid.push({ display, prefix: `${continuation}${last ? "└─ " : "├─ "}`, subPrefix: `${next}${children.get(display)?.length ? "│ " : "  "}` });
          walk(display, next);
        });
      };
      walk(undefined, "");
      return laid;
    };
    const animated = displayed.rows.some(display => display.row && (display.row.kind === "active" || display.row.kind === "approval"));
    ctx.ui.setWidget(WIDGET, (tui, theme) => {
      paintTui = tui;
      let hits: (Hit | undefined)[] = [];
      const paint = (segments: Segment[]) => segments.map(segment => {
        if (!segment.text) return "";
        const text = segment.bold ? theme.bold(segment.text) : segment.text;
        return segment.color ? theme.fg(segment.color, text) : text;
      }).join("");
      // Animation repaints only: never re-lists agents, approvals or workspaces.
      if (animated && !ticker) {
        ticker = setInterval(() => {
          if (!current() || revision !== generation) { stopTicker(); return; }
          (tui as Tui & { requestRender?(): void }).requestRender?.();
        }, FRAME_MS);
        (ticker as { unref?(): void }).unref?.();
      }
      return {
        invalidate() { hits = []; },
        render(width) {
          hits = [];
          if (!current() || revision !== generation) return [];
          width = Math.max(1, width);
          const now = Date.now();
          const frame = Math.floor(now / FRAME_MS);
          const fit = (text: string) => native.truncateToWidth(text, width);

          // Viewport budget: about six rows with activity lines in a generous terminal,
          // compacting activity lines first and then clipping trailing rows on short screens.
          const terminalRows = (tui as Tui & { terminal?: { rows?: number } }).terminal?.rows;
          const budget = Math.max(4, Math.min(2 + MAX_ROWS * 2, Math.floor((typeof terminalRows === "number" && terminalRows > 0 ? terminalRows : 40) * 0.35)));
          const targets = displayed.rows.filter(display => display.row).length;
          // Targets (by priority) are chosen before structural ancestors, so a deep approval
          // is never squeezed out by its own context rows.
          const choose = (limit: number) => {
            const chosen = new Set<DisplayRow>();
            for (const display of prioritized) { if (chosen.size >= limit) break; chosen.add(display); }
            for (const display of prioritized) for (const ancestor of ancestorsOf.get(display) ?? []) {
              if (chosen.size >= limit) break;
              if (chosen.has(display) && !chosen.has(ancestor)) chosen.add(ancestor);
            }
            return chosen;
          };
          let limit = budget - 1;
          let chosen = choose(limit);
          let omitted = displayed.overflow + targets - [...chosen].filter(display => display.row).length;
          if (omitted > 0) { limit = budget - 2; chosen = choose(limit); omitted = displayed.overflow + targets - [...chosen].filter(display => display.row).length; }
          const visible = layout(displayed.rows.filter(display => chosen.has(display)), omitted > 0);
          const withActivity = new Set<DisplayRow>();
          let spare = limit - visible.length;
          for (const { display } of visible) {
            if (spare <= 0) break;
            if (display.row && (display.row.kind === "active" || display.row.kind === "approval")) { withActivity.add(display); spare--; }
          }

          const lines: string[] = [fit(paint([{ text: "●", color: "accent" }, { text: " " }, { text: "Agents", color: "accent", bold: true }]))];
          hits.push(undefined);
          for (const { display, prefix, subPrefix } of visible) {
            const name = label(display.agent);
            const task = oneLine(display.agent.task);
            if (!display.row) {
              hits.push(undefined);
              const plain = fit(`${prefix}${name}  ${task}`);
              lines.push(theme.fg("muted", plain));
              continue;
            }
            const { row } = display;
            const found = runMetrics(row);
            const mark = glyph(row, frame);
            const head = `${prefix}${mark.text} ${name}`;
            const headWidth = native.visibleWidth(head);
            // The approval marker sits at a fixed column right after the name, so ticking
            // stats/spinner never move the click target between press and release.
            let marker = row.approvals.length ? " · Needs approval" : "";
            if (marker && width < headWidth + native.visibleWidth(marker) + 4) marker = " · approval";
            if (marker && width < headWidth + native.visibleWidth(marker)) marker = "";
            const lead = headWidth + native.visibleWidth(marker);
            let parts = stats(row, found, now);
            const statsText = () => parts.length ? ` · ${parts.join(" · ")}` : "";
            const minTask = 8;
            while (parts.length && width < lead + 2 + minTask + native.visibleWidth(statsText())) parts = parts.slice(0, -1);
            const tail = statsText();
            const taskRoom = width - lead - 2 - native.visibleWidth(tail);
            const taskText = taskRoom > 0 ? native.truncateToWidth(task, taskRoom) : "";
            const gap = taskText ? "  " : "";
            const plain = fit(`${head}${marker}${gap}${taskText}${tail}`);
            const markerStart = headWidth;
            const markerEnd = markerStart + native.visibleWidth(marker);
            const markerShown = !!marker && markerEnd <= width && native.sliceByColumn(plain, markerStart, markerEnd - markerStart, true) === marker;
            hits.push({ row, markerStart, markerEnd, markerShown, width: native.visibleWidth(plain), text: plain, approval: false });
            if (native.visibleWidth(`${head}${marker}${gap}${taskText}${tail}`) > width) lines.push(theme.fg(row.approvals.length ? "warning" : "muted", plain));
            else lines.push(paint([
              { text: prefix, color: "muted" }, mark, { text: " " },
              { text: name, bold: true, ...(row.kind === "failed" ? { color: "error" as Color } : {}) },
              ...(marker ? [{ text: marker, color: "warning" as Color, bold: true }] : []),
              { text: gap }, { text: taskText }, { text: tail, color: "muted" },
            ]));
            if (withActivity.has(display)) {
              hits.push(undefined);
              const sub = fit(`${subPrefix}└ ${activityText(row, found)}`);
              lines.push(theme.fg(row.approvals.length ? "warning" : "muted", sub));
            }
          }
          if (omitted > 0) {
            hits.push(undefined);
            lines.push(theme.fg("muted", fit(`└─ ◦ ${omitted} more · /agents`)));
          }
          return lines;
        },
        handleMouse: clickOn(event => {
          const hit = hits[event.y];
          if (!current() || revision !== generation || !hit || event.x < 0 || event.x >= hit.width || !stillDisplayed(tui, event, hit.text)) return undefined;
          return { ...hit, approval: hit.markerShown && event.x >= hit.markerStart && event.x < hit.markerEnd };
        }, (a, b) => a.row === b.row && a.markerStart === b.markerStart && a.markerEnd === b.markerEnd && a.approval === b.approval,
        hit => { void openHit(hit, generation); }),
        dispose() { if (revision === generation) stopTicker(); },
      };
    }, { placement: "aboveEditor" });
  };

  const makeProjection = (agents: AgentRecord[], candidates: Row[], rootId: string): Projection => {
    const byId = new Map(agents.map(agent => [agent.id, agent]));
    const order = new Map(agents.map((agent, index) => [agent.id, index]));
    const rank: Record<Kind, number> = { approval: 0, active: 1, failed: 2, stopped: 2, done: 3 };
    const priority = (row: Row) => rank[row.kind];
    const sorted = [...candidates].sort((a, b) => priority(a) - priority(b) ||
      (order.get(a.agent.id) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.agent.id) ?? Number.MAX_SAFE_INTEGER));
    const selected = new Set<string>();
    for (const row of sorted) {
      const chain: AgentRecord[] = [row.agent];
      const seen = new Set([row.agent.id]);
      let parentId = row.agent.parentId;
      let valid = !!parentId;
      while (parentId && parentId !== rootId) {
        if (seen.has(parentId)) { valid = false; break; }
        seen.add(parentId);
        const parent = byId.get(parentId);
        if (!parent) { valid = false; break; }
        chain.push(parent);
        parentId = parent.parentId;
      }
      if (!valid || parentId !== rootId) continue;
      const missing = chain.filter(agent => !selected.has(agent.id));
      if (selected.size + missing.length <= MAX_ROWS) for (const agent of chain) selected.add(agent.id);
    }

    const nodes = new Map<string, TreeNode>();
    for (const id of selected) {
      const agent = byId.get(id)!;
      const row = candidates.find(candidate => candidate.agent.id === id);
      nodes.set(id, { display: { agent, ...(row ? { row } : {}), prefix: "", subPrefix: "" }, children: [] });
    }
    const roots: TreeNode[] = [];
    for (const node of nodes.values()) {
      const parent = node.display.agent.parentId ? nodes.get(node.display.agent.parentId) : undefined;
      if (parent) parent.children.push(node);
      else roots.push(node);
    }
    const branchPriority = (node: TreeNode): number => Math.min(
      node.display.row ? priority(node.display.row) : Number.MAX_SAFE_INTEGER,
      ...node.children.map(branchPriority),
    );
    const sortNodes = (siblings: TreeNode[]) => {
      siblings.sort((a, b) => branchPriority(a) - branchPriority(b) ||
        (order.get(a.display.agent.id) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.display.agent.id) ?? Number.MAX_SAFE_INTEGER));
      for (const node of siblings) sortNodes(node.children);
    };
    sortNodes(roots);
    const displayRows: DisplayRow[] = [];
    const walk = (siblings: TreeNode[]) => siblings.forEach(node => { displayRows.push(node.display); walk(node.children); });
    walk(roots);
    const counts = emptyCounts();
    for (const row of candidates) counts[row.kind]++;
    const visibleTargets = new Set(displayRows.filter(row => row.row).map(row => row.agent.id));
    return { rows: displayRows, overflow: candidates.filter(row => !visibleTargets.has(row.agent.id)).length, counts };
  };

  const request = () => {
    if (!current()) return;
    refreshEpoch++;
    dirty = true;
    if (!refreshing) void refresh();
  };
  const refresh = async () => {
    refreshing = true;
    try {
      while (dirty && current()) {
        dirty = false;
        const epoch = refreshEpoch;
        try {
          const listed = await runtime.sessions.listAgents(runtime.scope.rootAgentId);
          const ownedAgents = new Map<string, AgentRecord>();
          for (const candidate of listed) {
            if (candidate.id === runtime.scope.agentId || candidate.id === runtime.scope.rootAgentId) continue;
            try {
              const agent = await requireOwnedChild(runtime, candidate.id);
              if (agent.id === candidate.id) ownedAgents.set(agent.id, agent);
            } catch { /* Listed peers and unrelated trees are not part of this widget. */ }
          }
          for (const agent of [...ownedAgents.values()]) {
            let parentId = agent.parentId;
            const seen = new Set([agent.id]);
            while (parentId && parentId !== runtime.scope.rootAgentId && !ownedAgents.has(parentId) && !seen.has(parentId)) {
              seen.add(parentId);
              try {
                const parent = await requireOwnedChild(runtime, parentId);
                if (parent.id !== parentId) break;
                ownedAgents.set(parent.id, parent);
                parentId = parent.parentId;
              } catch { break; }
            }
          }
          const all = [...ownedAgents.values()];
          const now = Date.now();
          const candidates: Row[] = [];
          const recentSuccess: { agent: AgentRecord; run: string; at: number }[] = [];
          const deadlines: number[] = [];
          for (const agent of all) {
            const run = agent.activeRunId ?? agent.lastRunId;
            if (!run) continue;
            const approvals = liveApprovalIds(await runtime.approvals.pendingFor(agent.id), agent.activeRunId, agent.status);
            const active = ACTIVE.includes(agent.status);
            if (active) {
              if (settled.get(agent.id)?.run !== run) settled.delete(agent.id);
              candidates.push({ agent, run, approvals, kind: approvals.length ? "approval" : "active" });
              continue;
            }
            if (!["failed", "interrupted", "completed"].includes(agent.status)) continue;
            const prior = settled.get(agent.id);
            if (prior?.run !== run) {
              // Never a fresh lifetime for old history: the broker's settlement time bounds it.
              const updated = Date.parse(agent.updatedAt);
              settled.set(agent.id, { run, at: Number.isFinite(updated) ? Math.min(updated, now) : now });
            }
            const at = settled.get(agent.id)!.at;
            if (agent.status === "completed") { recentSuccess.push({ agent, run, at }); continue; }
            const expires = at + FAILURE_TTL;
            if (expires <= now) continue;
            deadlines.push(expires);
            candidates.push({ agent, run, approvals: [], kind: agent.status === "failed" ? "failed" : "stopped", expires });
          }
          const hasWork = candidates.some(row => row.kind === "active" || row.kind === "approval");
          for (const { agent, run, at } of recentSuccess) {
            const expires = at + (hasWork ? SUCCESS_WITH_WORK_TTL : SUCCESS_TTL);
            if (expires <= now) continue;
            deadlines.push(expires);
            if (hasWork && at + SUCCESS_TTL > now) deadlines.push(at + SUCCESS_TTL);
            candidates.push({ agent, run, approvals: [], kind: "done", expires });
          }
          if (!current() || epoch !== refreshEpoch) continue;
          owned = new Set(all.map(agent => agent.id));
          const liveRuns = new Set(all.flatMap(agent => [agent.activeRunId, agent.lastRunId].filter((run): run is string => !!run).map(run => metricsKey(agent.id, run))));
          for (const key of [...metrics.keys()]) if (!liveRuns.has(key)) metrics.delete(key);
          const next = makeProjection(all, candidates, runtime.scope.rootAgentId);
          clearTimer();
          const expiry = Math.min(...deadlines);
          if (Number.isFinite(expiry)) timer = setTimeout(request, Math.max(1, expiry - Date.now()));
          if (!sameProjection(projection, next)) {
            projection = next;
            revision++;
            publish();
          }
        } catch {
          if (current() && epoch === refreshEpoch) {
            clearTimer();
            const empty = emptyProjection();
            if (!sameProjection(projection, empty)) { projection = empty; revision++; publish(); }
          }
        }
      }
    } finally { refreshing = false; }
  };
  const onMetrics = (event: ChildRunMetrics) => {
    if (!current() || typeof event?.agentId !== "string" || typeof event.runId !== "string") return;
    if (event.agentId === runtime.scope.agentId || event.agentId === runtime.scope.rootAgentId) return;
    const key = metricsKey(event.agentId, event.runId);
    const prior = metrics.get(key);
    // Within one exact run, a late in-progress snapshot never reopens a finished one.
    if (prior?.endedAt !== undefined && event.endedAt === undefined) return;
    metrics.delete(key);
    while (metrics.size >= MAX_METRICS) metrics.delete(metrics.keys().next().value!);
    metrics.set(key, event);
    // Repaint only a displayed exact run; agent/approval changes arrive via their own events.
    if (projection.rows.some(display => display.row?.agent.id === event.agentId && display.row.run === event.runId))
      (paintTui as (Tui & { requestRender?(): void }) | undefined)?.requestRender?.();
  };
  const dispose = () => {
    if (closed) return;
    closed = true;
    revision++;
    clearTimer(); stopTicker();
    projection = emptyProjection(); settled.clear(); metrics.clear(); paintTui = undefined;
    for (const unsubscribe of subscriptions.splice(0)) unsubscribe();
    signal.removeEventListener("abort", dispose);
    runtime.native?.signal.removeEventListener("abort", dispose);
    ctx.ui.setWidget(WIDGET, undefined);
  };
  if (!current()) return dispose;
  for (const event of ["agent.changed", "group.created", "run.settled", "approval.requested", "approval.resolved", "policy.changed"] as const) subscriptions.push(runtime.events.subscribe(event, request));
  subscriptions.push(runtime.events.subscribe("child.metrics.changed", onMetrics));
  signal.addEventListener("abort", dispose, { once: true });
  runtime.native?.signal.addEventListener("abort", dispose, { once: true });
  request();
  return dispose;
}
