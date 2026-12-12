import { createRequire } from "node:module";
import type { ExtensionContext } from "../../core/pi/index.ts";
const requirePi = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
const { visibleWidth, truncateToWidth } = requirePi("@earendil-works/pi-tui") as {
  visibleWidth(text: string): number;
  truncateToWidth(text: string, width: number, ellipsis?: string): string;
};
type CustomFactory = Parameters<ExtensionContext["ui"]["custom"]>[0];
type Component = Awaited<ReturnType<CustomFactory>>;
type TUI = Parameters<CustomFactory>[0];
type Keys = Parameters<CustomFactory>[2];
import type { ProposedChange } from "../../core/workspace/index.ts";

export interface PendingMenuEntry {
  readonly change: ProposedChange;
  readonly id: string;
  readonly label: string;
  /** Rendered path prefix of `label`; the rest is root/source metadata. */
  readonly path: string;
  /** Rendered root label when shown, plus every root label shown in the same list. */
  readonly root?: string;
  readonly roots?: readonly string[];
  readonly added: number;
  readonly removed: number;
}

export const ACTION_IDS = {
  rejectAll: "reject-all", keepAll: "keep-all", review: "review-all",
  rejectLiveAll: "reject-live-all", keepLiveAll: "keep-live-all",
  rejectStagedAll: "reject-staged-all", keepStagedAll: "keep-staged-all",
} as const;
interface MenuLabel { readonly label: string; readonly path?: string; readonly root?: string; readonly roots?: readonly string[];
  readonly added?: number; readonly removed?: number; }
interface MenuOption extends MenuLabel { readonly id: string; }

function diffCountSuffix({ added, removed }: MenuLabel, colored = false): string {
  if (added === undefined || removed === undefined || !(added > 0 || removed > 0)) return "";
  return colored ? ` \x1b[32m+${added}\x1b[39m \x1b[31m-${removed}\x1b[39m` : ` +${added} -${removed}`;
}


function safeMenuText(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u206f]/g,
    (char) => `\\u${char.codePointAt(0)!.toString(16).padStart(4, "0")}`);
}

function menuPath(change: ProposedChange): string {
  const previous = change.before.find((image) => image.version.kind !== "absent");
  const next = change.after.find((image) => image.version.kind !== "absent");
  if (change.kind === "rename") return `${safeMenuText(previous!.file.path)} → ${safeMenuText(next!.file.path)}`;
  const path = safeMenuText((next ?? previous)!.file.path);
  return ["Reject All", "Keep All", "Review Changes"].includes(path) ? `./${path}` : path;
}

export function hunkCounts(change: ProposedChange): { added: number; removed: number } {
  let added = 0, removed = 0;
  for (const hunk of change.hunks) {
    let inBody = false;
    for (const line of hunk.patch.split("\n")) {
      if (line.startsWith("@@")) { inBody = true; continue; }
      if (!inBody) continue;
      if (line.startsWith("+")) added++;
      else if (line.startsWith("-")) removed++;
    }
  }
  return { added, removed };
}

export function pendingMenuEntries(changes: readonly ProposedChange[], origins: Readonly<Record<string, string>>,
  rootAgentId: string, sourceLabels: ReadonlyMap<string, string>): PendingMenuEntry[] {
  const rootFor = (change: ProposedChange) => change.before[0]?.file.rootId ?? change.after[0]?.file.rootId ?? "root";
  const visiblePathCounts = new Map<string, Set<string>>();
  for (const change of changes) {
    const path = menuPath(change);
    const roots = visiblePathCounts.get(path) ?? new Set<string>();
    roots.add(rootFor(change)); visiblePathCounts.set(path, roots);
  }
  const shownRoot = (change: ProposedChange) =>
    (visiblePathCounts.get(menuPath(change))?.size ?? 0) > 1 ? safeMenuText(rootFor(change)) : undefined;
  const roots = [...new Set(changes.map(shownRoot).filter((root): root is string => root !== undefined))];
  const baseLabels = changes.map((change) => {
    const path = menuPath(change);
    const shown = shownRoot(change);
    const root = shown !== undefined ? ` · ${shown}` : "";
    const sourceId = origins[change.id];
    const source = sourceId && sourceId !== rootAgentId ? ` · ${safeMenuText(sourceLabels.get(sourceId) ?? "Subagent")}` : "";
    return `${path}${root}${source}`;
  });
  const counts = new Map<string, number>();
  for (const label of baseLabels) counts.set(label, (counts.get(label) ?? 0) + 1);
  const seen = new Map<string, number>();
  return changes.map((change, index) => {
    const { added, removed } = hunkCounts(change);
    const base = baseLabels[index]!;
    const ordinal = (seen.get(base) ?? 0) + 1;
    seen.set(base, ordinal);
    const label = (counts.get(base) ?? 0) > 1 ? `${base} [${ordinal}]` : base;
    const root = shownRoot(change);
    return { change, id: `change-${change.id}`, label, path: menuPath(change), ...(root !== undefined ? { root, roots } : {}), added, removed };
  });
}

export function pendingMenuOptions(entries: readonly PendingMenuEntry[], mixedLiveAndStaged = false): MenuOption[] {
  const bulk = mixedLiveAndStaged ? [
    { id: ACTION_IDS.keepLiveAll, label: "Keep All · live changes from this chat" },
    { id: ACTION_IDS.rejectLiveAll, label: "Reject All · live changes from this chat" },
    { id: ACTION_IDS.keepStagedAll, label: "Keep All · staged descendant proposals" },
    { id: ACTION_IDS.rejectStagedAll, label: "Reject All · staged descendant proposals" },
  ] : [
    { id: ACTION_IDS.keepAll, label: "Keep All" },
    { id: ACTION_IDS.rejectAll, label: "Reject All" },
  ];
  return [
    { id: ACTION_IDS.review, label: "Review Changes" },
    ...bulk,
    ...entries.map(({ id, label, path, root, roots, added, removed }) =>
      ({ id, label, path, ...(root !== undefined ? { root, roots } : {}), added, removed })),
  ];
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const cellLength = visibleWidth;
/** Clip to at most `width` cells using Pi's measurement, never splitting graphemes. */
function clip(text: string, width: number): string {
  if (width <= 0) return "";
  if (visibleWidth(text) <= width) return text;
  // Pi's truncation is the fast path; verify with whole-prefix measurement so conjuncts never overflow.
  let result = "";
  for (const { segment } of graphemes.segment(text)) {
    if (visibleWidth(result + segment) > width) break;
    result += segment;
  }
  const pi = truncateToWidth(text, width, "").replace(/\x1b\[[0-9;]*m/g, "");
  return text.startsWith(pi) && visibleWidth(pi) <= width && pi.length > result.length ? pi : result;
}
/** Keep the widest grapheme-aligned suffix fitting `width` cells. */
function clipTail(text: string, width: number): string {
  if (width <= 0) return "";
  const parts = [...graphemes.segment(text)].map(({ segment }) => segment);
  let tail = "";
  for (let index = parts.length - 1; index >= 0; index--) {
    if (visibleWidth(parts[index]! + tail) > width) break;
    tail = parts[index]! + tail;
  }
  return tail;
}
/** Clip to `width` cells, marking truncation with a trailing ellipsis. */
function clipEllipsis(text: string, width: number): string {
  if (cellLength(text) <= width) return text;
  const mark = cellLength("…");
  return width <= mark ? clip(text, width) : `${clip(text, width - mark)}…`;
}
function clipPath(path: string, width: number): string {
  if (cellLength(path) <= width || width <= 1) return clip(path, width);
  if (!path.includes("/")) return clipEllipsis(path, width);
  return `…${clipTail(path, width - cellLength("…"))}`;
}
/** Clip a label, preserving the path tail (filename) and shrinking root/source metadata first. */
function clipLabel(text: string, width: number, path?: string, root?: RootContext): string {
  if (cellLength(text) <= width || width <= 1) return clip(text, width);
  if (path === undefined || !text.startsWith(path)) return text.includes("/") ? clipPath(text, width) : clipEllipsis(text, width);
  const meta = text.slice(path.length);
  // Shortest useful path: `…/filename` (or the whole name when unnested / already short).
  const slash = path.lastIndexOf("/");
  const minPath = Math.min(cellLength(path), slash < 0 ? cellLength(path) : cellLength(`…${path.slice(slash)}`));
  // Priority: `…/filename` > full root label > source label > directory text. Reserve the minimal path,
  // give metadata (root first, then source) everything else, and let the directory expand into leftovers.
  // The root is only middle-clipped when even it cannot fit beside `…/filename`.
  const metaBudget = Math.min(cellLength(meta), Math.max(0, width - minPath));
  const metaText = fitMeta(meta, metaBudget, root);
  return clipPath(path, width - cellLength(metaText)) + metaText;
}
const SEP = " · ";
/** Clip in the middle, keeping head and tail graphemes (e.g. `rootA` → `r…A`) so similar labels stay distinct. */
function clipMiddle(text: string, width: number): string {
  if (cellLength(text) <= width) return text;
  if (width < 3) return "";
  const tail = clipTail(text, Math.floor((width - 1) / 2));
  return `${clip(text, width - 1 - cellLength(tail))}…${tail}`;
}
interface RootContext { readonly root: string; readonly roots: readonly string[]; }
/** Clip a root label to the segment that differs from its sibling roots (`…alpha…`), else middle-clip. */
function clipRoot(text: string, width: number, context?: RootContext): string {
  if (cellLength(text) <= width) return text;
  const siblings = context && context.root === text ? [...new Set(context.roots)] : [];
  if (siblings.length < 2) return clipMiddle(text, width);
  const split = (value: string) => [...graphemes.segment(value)].map(({ segment }) => segment);
  const all = siblings.map(split);
  const minLength = Math.min(...all.map((parts) => parts.length));
  let prefix = 0;
  while (prefix < minLength && all.every((parts) => parts[prefix] === all[0]![prefix])) prefix++;
  let suffix = 0;
  while (suffix < minLength - prefix && all.every((parts) => parts[parts.length - 1 - suffix] === all[0]![all[0]!.length - 1 - suffix])) suffix++;
  const parts = split(text);
  const middle = parts.slice(prefix, parts.length - suffix).join("");
  if (!middle) return clipMiddle(text, width);
  const head = prefix > 0 ? "…" : "", tail = suffix > 0 ? "…" : "";
  const inner = width - cellLength(head + tail);
  if (inner <= 0) return "";
  return head + (cellLength(middle) <= inner ? middle : clipEllipsis(middle, inner)) + tail;
}
/** Fit ` · a · b` metadata into `budget` cells, or "" when not even a minimal first label fits. */
function fitMeta(meta: string, budget: number, root?: RootContext): string {
  if (cellLength(meta) <= budget) return meta;
  if (!meta.startsWith(SEP)) return budget >= 5 ? clipEllipsis(meta, budget) : "";
  const [first, ...rest] = meta.slice(SEP.length).split(SEP);
  const head = SEP + first!;
  const remaining = budget - cellLength(head);
  if (remaining >= 0) {
    const tail = rest.length ? SEP + rest.join(SEP) : "";
    return head + (remaining >= 5 ? clipEllipsis(tail, remaining) : "");
  }
  const short = clipRoot(first!, budget - cellLength(SEP), root);
  return short ? SEP + short : "";
}

/** Same row cap as Pi's ExtensionSelector and the subagent picker. */
export const MAX_VISIBLE = 10;

export class PendingMenu {
  private cursor = 0;
  private offset = 0;
  private done = false;
  private readonly finish: (id: string | undefined) => void;
  private readonly options: readonly MenuOption[];
  private readonly title: string | MenuLabel;
  private readonly tui: TUI;
  private readonly theme: ExtensionContext["ui"]["theme"];
  private readonly keys: Keys;
  private readonly toggleTools: (() => void) | undefined;
  private readonly onAbort: () => void;
  constructor(options: { title: string | MenuLabel; entries: readonly MenuOption[]; tui: TUI; theme: ExtensionContext["ui"]["theme"];
    keys: Keys; finish: (id: string | undefined) => void; signal: AbortSignal; toggleTools?: () => void }) {
    this.title = options.title; this.options = options.entries; this.tui = options.tui; this.theme = options.theme;
    this.keys = options.keys; this.finish = options.finish; this.toggleTools = options.toggleTools;
    this.onAbort = () => this.close(undefined);
    options.signal.addEventListener("abort", this.onAbort, { once: true });
    this.signal = options.signal;
  }
  private readonly signal: AbortSignal;
  private close(id: string | undefined): void {
    if (this.done) return;
    this.done = true;
    this.signal.removeEventListener("abort", this.onAbort);
    this.finish(id);
  }
  invalidate(): void { this.tui.requestRender(); }
  dispose(): void { this.signal.removeEventListener("abort", this.onAbort); }
  handleInput(data: string): void {
    if (this.done) return;
    if (this.toggleTools && this.keys.matches(data, "app.tools.expand")) { this.toggleTools(); return; }
    if (this.keys.matches(data, "tui.select.cancel")) { this.close(undefined); return; }
    if (this.keys.matches(data, "tui.select.confirm") || (typeof this.title !== "string" && data === "\n")) { this.close(this.options[this.cursor]?.id); return; }
    if (this.keys.matches(data, "tui.select.down") || data === "j") this.cursor = Math.min(this.options.length - 1, this.cursor + 1);
    else if (this.keys.matches(data, "tui.select.up") || data === "k") this.cursor = Math.max(0, this.cursor - 1);
    else return;
    this.tui.requestRender();
  }
  private renderLabel(option: MenuLabel, columns: number, prefix = "", selected = false): string {
    const available = columns - cellLength(prefix);
    const countWidth = cellLength(diffCountSuffix(option));
    const count = countWidth <= available ? diffCountSuffix(option, true) : "";
    const root = option.root !== undefined && option.roots ? { root: option.root, roots: option.roots } : undefined;
    const label = clipLabel(option.label, count ? available - countWidth : available, option.path, root);
    return (selected ? this.theme.fg("accent", prefix + label) : prefix + label) + count;
  }
  render(width: number): string[] {
    if (this.done) return [];
    const columns = Math.max(1, Math.min(width, this.tui.terminal.columns));
    const rows = Math.max(1, this.tui.terminal.rows);
    // Drop the footer and then the border before hiding the focused option.
    const border = rows >= 4 ? this.theme.fg("border", "─".repeat(columns)) : undefined;
    const showTitle = rows >= 2;
    const showLegend = rows >= 6;
    const visible = Math.max(1, Math.min(MAX_VISIBLE, rows - Number(showTitle) - (border === undefined ? 0 : 2) - (showLegend ? 2 : 0)));
    // Center the window on the selection, then clamp it to the list boundaries (as Pi's selectors do).
    this.offset = Math.max(0, Math.min(this.cursor - Math.floor(visible / 2), this.options.length - visible));
    const end = Math.min(this.options.length, this.offset + visible);
    const output: string[] = [];
    if (border !== undefined) output.push(border);
    if (showTitle) output.push(typeof this.title === "string" ? clipEllipsis(this.title, columns) : this.renderLabel(this.title, columns));
    for (let index = this.offset; index < end; index++) {
      const selected = index === this.cursor;
      const prefix = clip(selected ? "→ " : "  ", columns);
      output.push(this.renderLabel(this.options[index]!, columns, prefix, selected));
    }
    if (showLegend) {
      // Priority: range > Enter/Esc > ↑↓ navigate.
      const range = this.options.length > visible ? `${this.offset + 1}-${end}/${this.options.length}` : "";
      const actions = "Enter select · Esc cancel";
      const join = (...parts: string[]) => parts.filter(Boolean).join(" · ");
      const footer = [join(range, actions, "↑↓ navigate"), join(range, actions)]
        .find((candidate) => cellLength(candidate) <= columns) ?? join(range, actions);
      output.push("", this.theme.fg("dim", clip(footer, columns)));
    }
    if (border !== undefined) output.push(border);
    return output;
  }
}

export function showPendingMenu(ctx: ExtensionContext, title: string | MenuLabel, options: readonly MenuOption[], signal: AbortSignal): Promise<string | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  const submenu = typeof title !== "string";
  return ctx.ui.custom((tui, theme, keys, done) => new PendingMenu({
    title, entries: options, tui, theme, keys, finish: done, signal,
    ...(submenu ? { toggleTools: () => ctx.ui.setToolsExpanded(!ctx.ui.getToolsExpanded()) } : {}),
  }), { blocked: { kind: "question", message: submenu ? title.label + diffCountSuffix(title) : title } });
}
