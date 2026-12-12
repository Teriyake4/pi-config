import type { AgentRecord, PendingApproval } from "../../../core/sessions/index.ts";
import type { RunId } from "../../../core/types.ts";
import { native, oneLine, unclaimedKeys, type Keys, type Theme, type Tui } from "./chat-native.ts";
import { clock, titleRule } from "./chat.ts";

export function sameApprovalBinding(left: PendingApproval["binding"], right: PendingApproval["binding"]): boolean {
  return left.agentId === right.agentId && left.requestId === right.requestId && left.operation === right.operation &&
    left.operationFingerprint === right.operationFingerprint && left.targetFingerprint === right.targetFingerprint &&
    left.policyRevision === right.policyRevision;
}

export type ChildRunApproval = PendingApproval & { readonly childRunId: RunId };

export function activeApprovalRun(child: AgentRecord): RunId | undefined {
  return child.status === "running" || child.status === "waiting-approval" ? child.activeRunId : undefined;
}

export function isActiveChildApproval(request: PendingApproval, child: AgentRecord): request is ChildRunApproval {
  return request.status === "pending" && request.binding.agentId === child.id &&
    !!request.childRunId && request.childRunId === activeApprovalRun(child);
}

const escapeUnits = (value: string) => value.split("").map(unit => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
const literal = (value: string) => value.replace(/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/gu, escapeUnits);
const json = (value: unknown) => literal(JSON.stringify(value));
const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

function describe(request: PendingApproval) {
  const [lead = "", ...body] = request.description.split("\n");
  let fields: Record<string, unknown> | undefined;
  try { fields = record(JSON.parse(body.join("\n"))); } catch { /* Older descriptions can be plain text. */ }
  const tool = typeof fields?.toolId === "string" ? fields.toolId : request.binding.operation;
  return { lead, body, fields, tool };
}

function mountDetail(value: unknown, cwd: unknown): string {
  const mount = record(value);
  if (mount) {
    const { guestPath, hostPath, writable, ...other } = mount;
    if (typeof guestPath === "string" && typeof hostPath === "string" && typeof writable === "boolean" && !Object.keys(other).length) {
      const path = (value: string) => value === cwd ? "cwd" : json(value);
      return `Mount (${writable ? "read/write" : "read-only"}): ${path(guestPath)}${hostPath === guestPath ? "" : ` from ${path(hostPath)}`}`;
    }
  }
  return `Mount: ${json(value)}`;
}

/** Project only safe broker fields; keep opaque user arguments even when their keys resemble metadata. */
export function approvalDetails(request: PendingApproval, childName?: string): string[] {
  const { lead, body, fields, tool } = describe(request);
  const { agentId, operation } = request.binding;
  const lines = [
    `Tool: ${literal(tool)} · Operation: ${literal(operation)}`,
    `Child: ${literal(childName ?? "unnamed")} · Approval: ${literal(request.id)}`,
  ];
  if (!fields) return [...lines, `Request: ${literal(lead)}`, ...body.map(literal)];

  const add = (label: string, value: unknown) => { if (value !== undefined) lines.push(`${label}: ${json(value)}`); };
  const args = record(fields.parameters);
  const bash = tool === "bash" && (operation === "command" || operation === "command-network");
  let cwd: unknown;
  if (bash && args) {
    const { command, network, timeoutMs, maxOutputBytes, scope, arguments: invocation, ...other } = args;
    add("Command", command);
    cwd = record(scope)?.cwd;
    add("Cwd", cwd);
    const policy = fields.commandNetwork;
    const networkLabel = network === "approved" ? operation === "command" ? "on (separate authorization)" : "on" : network === "off" ? "off" : undefined;
    const networking = [network === undefined ? "" : `Network request: ${networkLabel ?? json(network)}`,
      policy === undefined ? "" : `Network policy: ${policy === "off" ? "off" : policy === "approved" ? "permitted" : json(policy)}`].filter(Boolean);
    if (networking.length) lines.push(networking.join(" · "));
    const limits = [timeoutMs === undefined ? "" : `Timeout: ${json(timeoutMs)} ms`, maxOutputBytes === undefined ? "" : `Max output: ${json(maxOutputBytes)} bytes`].filter(Boolean);
    if (limits.length) lines.push(limits.join(" · "));
    const scoped = record(scope);
    if (scoped) {
      const { cwd: _cwd, mounts, env, ...rest } = scoped;
      if (Array.isArray(mounts) && mounts.length) lines.push(...mounts.map(mount => mountDetail(mount, cwd)));
      else add("Mounts", mounts);
      add("Environment", env);
      for (const [key, value] of Object.entries(rest)) add(`Scope ${json(key)}`, value);
    } else add('Argument "scope"', scope);
    const raw = record(invocation);
    // The registry preserves the original invocation separately from the normalized parameters.
    if (raw && typeof command === "string" && raw.command === command) {
      const { command: _copy, ...remaining } = raw;
      if (Object.keys(remaining).length) add("Original arguments", remaining);
    } else add("Original arguments", invocation);
    for (const [key, value] of Object.entries(other)) add(`Argument ${json(key)}`, value);
  } else {
    if (args) for (const [key, value] of Object.entries(args)) add(`Argument ${json(key)}`, value);
    else add("Arguments", fields.parameters);
    add("Network policy", fields.commandNetwork);
  }
  add("Target", fields.target);
  const paths = fields.canonicalPaths;
  // The actual process cwd, broker target, and mount paths can differ (e.g. guest aliases).
  if (record(fields.target)?.kind !== "command" || typeof cwd !== "string" || !Array.isArray(paths) || paths.length !== 1 || paths[0] !== cwd) add("Canonical paths", paths);
  add("Reason", fields.reason);
  if (lead && lead !== `Approve ${operation} for agent ${json(agentId)} using tool ${json(tool)}?`) lines.push(`Request: ${literal(lead)}`);
  return lines;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function wrapDetail(text: string, width: number): string[] {
  const output: string[] = [];
  for (const source of text.split("\n")) {
    let line = "", used = 0;
    const append = (value: string, cells: number) => {
      if (used && used + cells > width) { output.push(line); line = ""; used = 0; }
      line += value;
      used += cells;
    };
    // Do not trim whitespace at the wrap boundary: spaces can be command arguments.
    for (const { segment } of graphemes.segment(source)) {
      const cells = native.visibleWidth(segment);
      if (cells > 0 && cells <= width) append(segment, cells);
      else for (const character of escapeUnits(segment)) append(character, 1);
    }
    output.push(line);
  }
  return output;
}

function viewport(tui: Tui, availableRows: () => number) {
  return { columns: tui.terminal.columns, rows: tui.terminal.rows, available: availableRows() };
}
type Viewport = ReturnType<typeof viewport>;
const sameViewport = (left: Viewport, right: Viewport) => left.columns === right.columns && left.rows === right.rows && left.available === right.available;

export function approvalPicker(tui: Tui, theme: Theme, keys: Keys, requests: readonly ChildRunApproval[], preferred: string | undefined,
  finish: (value?: ChildRunApproval) => void, availableRows: () => number, names: ReadonlyMap<string, string> = new Map()) {
  const rows = requests.map(request => {
    const { tool, fields, lead } = describe(request);
    const command = record(fields?.parameters)?.command;
    const path = Array.isArray(fields?.canonicalPaths) ? fields.canonicalPaths[0] as unknown : undefined;
    const preview = typeof command === "string" ? json(command) : typeof path === "string" ? json(path) : literal(lead);
    const operation = request.binding.operation;
    return { request, label: `${literal(tool === operation ? operation : `${tool} · ${operation}`)} · ${preview} · ${literal(names.get(request.binding.agentId) ?? "unnamed")}` };
  });
  let focused = Math.max(0, rows.findIndex(row => row.request.id === preferred));
  let frame: { view: Viewport; index: number; capacity: number } | undefined;
  return {
    capturesViewportInput: true,
    invalidate() { frame = undefined; },
    handleInput(data: string) {
      if (keys.matches(data, "tui.select.cancel")) { finish(); return; }
      if (!frame || !sameViewport(frame.view, viewport(tui, availableRows))) return;
      if (keys.matches(data, "tui.select.confirm")) {
        if (frame.index === focused) finish(rows[focused]?.request);
        return;
      }
      if (keys.matches(data, "tui.select.up")) focused--;
      else if (keys.matches(data, "tui.select.down")) focused++;
      else if (keys.matches(data, "tui.select.pageUp")) focused -= frame.capacity;
      else if (keys.matches(data, "tui.select.pageDown")) focused += frame.capacity;
      else return;
      focused = Math.max(0, Math.min(focused, rows.length - 1));
      tui.requestRender();
    },
    render(columns: number) {
      const view = viewport(tui, availableRows);
      const width = Math.max(1, Math.min(columns, view.columns));
      const header = view.available >= 2;
      const hint = view.available >= 4;
      const gap = view.available >= 6;
      const framed = view.available >= 8;
      const capacity = Math.min(10, Math.max(0, view.available - Number(header) - Number(hint) - Number(gap) - 2 * Number(framed)));
      const clip = (line: string) => native.truncateToWidth(line, width);
      const border = theme.fg("border", "─".repeat(width));
      const start = Math.max(0, Math.min(focused - Math.floor(capacity / 2), rows.length - capacity));
      const output = framed ? [border] : [];
      if (header) output.push(theme.fg("muted", clip(`Pending child approvals (${rows.length})`)));
      for (const [offset, { request, label }] of rows.slice(start, start + capacity).entries()) {
        const active = start + offset === focused;
        const prefix = active ? "→ " : "  ";
        const id = literal(request.id);
        const idWidth = native.visibleWidth(id);
        const suffix = width < 18 ? "" : ` · ${native.truncateToWidth(id, idWidth + 18 <= width ? idWidth : Math.floor(width / 3))}`;
        const room = width - native.visibleWidth(prefix + suffix);
        const line = room > 0 ? prefix + native.truncateToWidth(label, room) + suffix : clip(prefix);
        output.push(active ? theme.fg("accent", line) : line);
      }
      if (gap) output.push("");
      if (hint) output.push(theme.fg("muted", clip("↑↓ navigate · Enter review · Esc back")));
      if (framed) output.push(border);
      frame = capacity && width > 2 && rows.length ? { view, index: focused, capacity } : undefined;
      return output;
    },
  };
}

export type ApprovalChoice = "approve" | "deny";

/**
 * Approval review in the agent viewer: `y` approves only after every detail line has been
 * painted at the current geometry (read-all gating); `d` denies. Both decisions are taken from a
 * painted frame and rechecked against the viewport on the next turn before `finish`.
 */
export function approvalReview(tui: Tui, theme: Theme, keys: Keys, request: PendingApproval, finish: (value?: ApprovalChoice) => void, availableRows: () => number, childName?: string) {
  const details = approvalDetails(request, childName).join("\n");
  const { tool } = describe(request);
  let layout: { view: Viewport; width: number } | undefined;
  let lines: string[] = [], start = 0, page = 1, shownThrough = 0, ownsFocus = false;
  let frame: { start: number; ready: boolean } | undefined;
  let confirmation: ReturnType<typeof setImmediate> | undefined;
  const cancelConfirmation = () => { if (confirmation) clearImmediate(confirmation); confirmation = undefined; };
  const reset = () => { cancelConfirmation(); start = shownThrough = 0; frame = undefined; };
  // Laptop aliases for detail paging, only when no Pi action claims Shift+arrows.
  const shiftPaging = unclaimedKeys(keys, ["shift+up", "shift+down"]).size === 2;
  const backKey = unclaimedKeys(keys, ["shift+left"]).size === 1;
  const pagingKeys = shiftPaging ? "shift+↑↓" : "PgUp/PgDn";
  const pageUp = (data: string) => keys.matches(data, "tui.select.pageUp") || shiftPaging && native.matchesKey(data, "shift+up");
  const pageDown = (data: string) => keys.matches(data, "tui.select.pageDown") || shiftPaging && native.matchesKey(data, "shift+down");
  const created = Date.parse(String(request.createdAt));
  const decide = (choice: ApprovalChoice) => {
    if (!layout || !frame || frame.start !== start || confirmation) return;
    if (choice === "approve" && !frame.ready) return;
    const captured = layout;
    // TTY resize and input notifications can arrive in either order. Give Pi a turn
    // to update its dimensions before accepting a decision from the painted frame.
    confirmation = setImmediate(() => {
      confirmation = undefined;
      if (!sameViewport(captured.view, viewport(tui, availableRows))) { reset(); tui.requestRender(); return; }
      if (ownsFocus && frame && (choice === "deny" || frame.ready) && layout?.width === captured.width) finish(choice);
    });
  };
  return {
    capturesViewportInput: true,
    get focused() { return ownsFocus; },
    set focused(value: boolean) {
      if (ownsFocus !== value) reset();
      ownsFocus = value;
    },
    invalidate: reset,
    handleInput(data: string) {
      if (keys.matches(data, "tui.select.cancel") || backKey && native.matchesKey(data, "shift+left")) { finish(); return; }
      if (!ownsFocus) return;
      if (!layout || !sameViewport(layout.view, viewport(tui, availableRows))) { reset(); tui.requestRender(); return; }
      // Decisions require a deliberate press; a held key (Kitty repeat) must never approve or deny.
      if (native.matchesKey(data, "y")) { if (!native.isKeyRepeat(data)) decide("approve"); return; }
      if (native.matchesKey(data, "d")) { if (!native.isKeyRepeat(data)) decide("deny"); return; }
      if (frame?.start !== start) return;
      if (pageUp(data) || pageDown(data)) {
        const amount = pageUp(data) ? -page : page;
        start = Math.max(0, Math.min(start + amount, lines.length - page));
        frame = undefined;
      } else return;
      cancelConfirmation();
      tui.requestRender();
    },
    render(columns: number) {
      const view = viewport(tui, availableRows);
      const width = Math.max(1, Math.min(columns, view.columns));
      const height = view.available;
      if (!layout || layout.width !== width || !sameViewport(layout.view, view)) reset();
      if (layout?.width !== width) lines = wrapDetail(details, Math.max(1, width - 3)).map(line => `   ${line}`);
      layout = { view, width };
      const clip = (text: string) => native.truncateToWidth(text, width);
      if (width < 24 || height < 5) {
        frame = undefined;
        return [theme.fg("muted", clip("Resize to decide")), theme.fg("muted", clip("esc back"))].slice(0, height);
      }
      const time = Number.isFinite(created) ? clock(Date.now() - created) : undefined;
      const title = titleRule(width, undefined, undefined, `needs approval${time ? ` · ${time}` : ""}`)
        .replace(/^─ agent /, `─ ${oneLine(childName ?? "agent")} `);
      const head = [theme.fg("border", clip(title)), clip(` Wants to run: ${literal(tool)}`)];
      page = Math.max(1, Math.min(14, height - head.length - 3));
      const end = Math.min(start + page, lines.length);
      // Only count contiguous pages actually rendered at this geometry, not requested scrolls.
      if (ownsFocus && start <= shownThrough) shownThrough = Math.max(shownThrough, end);
      const ready = shownThrough === lines.length;
      frame = ownsFocus ? { start, ready } : undefined;
      const pages = Math.max(1, Math.ceil(lines.length / page));
      const read = Math.min(pages, Math.max(1, Math.ceil(shownThrough / page)));
      const progress = ready ? ` [details ${pages}/${pages} read]` : ` [details ${read}/${pages} read — scroll to read all before approving]`;
      const hint = [`y approve${ready ? "" : " (locked)"}`, "d deny", `${pagingKeys} page`, backKey ? "shift+← back" : "esc back"].join(" · ");
      return [...head, ...lines.slice(start, end), theme.fg(ready ? "muted" : "warning", clip(progress)),
        theme.fg("border", "─".repeat(width)), theme.fg("dim", clip(` ${hint}`))];
    },
  };
}
