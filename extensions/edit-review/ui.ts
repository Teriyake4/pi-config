import type { ExtensionContext } from "../../core/pi/index.ts";
import type { FileIdentity } from "../../core/types.ts";
import type { ChangeSelection, FileImage, ProposedChange } from "../../core/workspace/index.ts";
import type { EditReviewController, RecoveryState, ReviewScope, ReviewSnapshot } from "./controller.ts";
import type { ExternalDiffHost } from "./editor.ts";
import { presentDiff, presentHunk, unifiedDiff, wordSegmentsForHunk, type WordSegment } from "./diff-presentation.ts";


type PanelSnapshot = ReviewSnapshot & { identity?: string };
type PanelController = Pick<EditReviewController, "select" | "selectAll" | "subscribe"> & {
  snapshot(agentId: string): PanelSnapshot;
};
export interface LivePanelOptions {
  readonly liveChangeIds: ReadonlySet<string>;
  readonly canRecoverHunk?: (changeId: string, hunkId: string) => boolean;
  readonly editHunk: (changeId: string, hunkId: string) => Promise<void>;
}
type LivePanelBridge = Omit<LivePanelOptions, "editHunk"> & {
  readonly editHunk: (tui: ExternalDiffHost, changeId: string, hunkId: string) => Promise<void>;
};

export function statusLine(change: ProposedChange): string {
  const label = (image: FileImage) => `${safeText(image.file.rootId)}:${JSON.stringify(image.file.path)}`;
  const previous = change.before.find((image) => image.version.kind !== "absent");
  const next = change.after.find((image) => image.version.kind !== "absent");
  const code = { add: "A", modify: "M", delete: "D", rename: "R" }[change.kind];
  const paths = change.kind === "rename" ? `${label(previous!)} -> ${label(next!)}` : label((next ?? previous)!);
  return safeText(`${code} ${paths}`);
}

export function sourceLabels(changes: readonly ProposedChange[], origins: Readonly<Record<string, string>>, rootAgentId: string): ReadonlyMap<string, string> {
  const sourceIds = new Set(changes.flatMap((change) => [origins[change.id], ...(change.contributors ?? [])])
    .filter((id): id is string => Boolean(id) && id !== rootAgentId));
  const descendants = [...sourceIds].sort();
  return new Map([[rootAgentId, "This chat"], ...descendants.map((id, index) => [id, `Subagent ${index + 1}`] as const)]);
}

function sourceSuffix(change: ProposedChange, changeId: string, origins: Readonly<Record<string, string>>,
  labels: ReadonlyMap<string, string>, isDuplicate: boolean): string {
  const sourceId = origins[changeId];
  const source = sourceId ? labels.get(sourceId) : undefined;
  const contributors = [...new Set(change.contributors ?? [])].map((id) => labels.get(id)).filter(Boolean).join(", ");
  const showSource = source && (sourceId !== [...labels.keys()][0] || isDuplicate || contributors.length > 0);
  return showSource ? ` · ${source}${contributors ? ` via ${contributors}` : ""}` : "";
}

export function displayChangeLine(change: ProposedChange, changeId: string, origins: Readonly<Record<string, string>>,
  labels: ReadonlyMap<string, string>, duplicatePaths: ReadonlySet<string> = new Set()): string {
  const base = statusLine(change);
  return `${base}${sourceSuffix(change, changeId, origins, labels, duplicatePaths.has(base))}`;
}

function panelChangeBases(changes: readonly ProposedChange[]): Map<string, string> {
  const locations = new Map<string, Map<string, FileIdentity>>();
  const identity = (image: FileImage): string => JSON.stringify([image.file.workspaceId, image.file.rootId, image.file.path]);
  for (const image of changes.flatMap((change) => [...change.before, ...change.after])) {
    if (image.version.kind === "absent") continue;
    const pathLocations = locations.get(image.file.path) ?? new Map<string, FileIdentity>();
    pathLocations.set(identity(image), image.file);
    locations.set(image.file.path, pathLocations);
  }
  const path = (image: FileImage): string => {
    const pathLocations = [...(locations.get(image.file.path)?.values() ?? [])];
    if (pathLocations.length < 2) return safeText(image.file.path);
    const workspaces = new Set(pathLocations.map((file) => file.workspaceId));
    const root = workspaces.size > 1 ? `${safeText(image.file.workspaceId)}/` : "";
    return `${root}${safeText(image.file.rootId)}:${safeText(image.file.path)}`;
  };
  const present = (images: readonly FileImage[]): FileImage[] =>
    [...new Map(images.filter((image) => image.version.kind !== "absent").map((image) => [identity(image), image])).values()];
  const paths = (images: readonly FileImage[]): string => present(images).map(path).join(", ") || "(unknown path)";
  return new Map(changes.map((change) => {
    const before = present(change.before);
    const after = present(change.after);
    const all = present([...change.before, ...change.after]);
    const file = (change.kind === "delete" ? before[0] : after[0]) ?? all[0];
    const symlink = file?.version.kind === "symlink";
    const executable = file?.version.kind === "file" && (file.version.mode & 0o111) !== 0;
    const type = `${executable ? "executable " : ""}${symlink ? "symbolic link" : "file"}`;
    let descriptor = "";
    if (change.kind === "add") descriptor = `New ${change.binary ? "binary " : ""}${type}`;
    else if (change.kind === "delete") descriptor = `Deleted ${change.binary ? "binary " : ""}${type}`;
    else if (change.kind === "rename") descriptor = `Renamed ${change.binary ? "binary " : ""}${type}`;
    else if (change.binary) descriptor = "Binary change";
    else if (symlink) descriptor = "Symbolic link change";
    const label = change.kind === "rename" ? `${paths(before)} → ${paths(after)}` : paths(all);
    return [change.id, `${label}${descriptor ? ` · ${descriptor}` : ""}`];
  }));
}

function panelChangeLine(change: ProposedChange, base: string, origins: Readonly<Record<string, string>>,
  labels: ReadonlyMap<string, string>, duplicateBases: ReadonlySet<string>): string {
  return `${base}${sourceSuffix(change, change.id, origins, labels, duplicateBases.has(base))}`;
}

export function duplicateChangePaths(changes: readonly ProposedChange[]): ReadonlySet<string> {
  const counts = new Map<string, number>();
  for (const change of changes) counts.set(statusLine(change), (counts.get(statusLine(change)) ?? 0) + 1);
  return new Set([...counts].filter(([, count]) => count > 1).map(([line]) => line));
}

export function uniqueOptionLabels<T>(entries: readonly T[], label: (entry: T) => string): Array<{ entry: T; option: string }> {
  const totals = new Map<string, number>();
  for (const entry of entries) totals.set(label(entry), (totals.get(label(entry)) ?? 0) + 1);
  const seen = new Map<string, number>();
  return entries.map((entry) => {
    const base = label(entry);
    const ordinal = (seen.get(base) ?? 0) + 1;
    seen.set(base, ordinal);
    return { entry, option: (totals.get(base) ?? 0) > 1 ? `${base} [${ordinal}]` : base };
  });
}

export function reviewConfirmation(scope: Pick<ReviewScope, "proposal" | "origins"> & { liveRoot?: boolean },
  selected: readonly { changeId: string; scope: ChangeSelection[number]["scope"] }[], operation: "accept" | "reject",
  labels: ReadonlyMap<string, string>, duplicatePaths: ReadonlySet<string>): string {
  const live = scope.liveRoot === true;
  const selectedLines = selected.map(({ changeId, scope: selectedScope }) => {
    const change = scope.proposal.changes.find(({ id }) => id === changeId);
    if (!change) return undefined;
    const line = displayChangeLine(change, changeId, scope.origins, labels, duplicatePaths);
    const isRootChange = scope.origins[changeId] === scope.proposal.agentId;
    const isLive = live && isRootChange;
    const kind = isLive ? "live change" : isRootChange ? "staged edit" : "staged descendant edit";
    const details = selectedScope.kind === "whole" ? ["  Whole file"] : selectedScope.hunkIds.map((id) => {
      const hunk = change.hunks.find((candidate) => candidate.id === id);
      const header = hunk?.patch.split("\n").find((line) => line.startsWith("@@"));
      return `  Hunk ${header ?? id}`;
    });
    return `${isLive ? "[live]" : "[staged]"} ${line} — ${kind}\n${details.join("\n")}`;
  }).filter((line): line is string => line !== undefined);
  const liveCount = selected.filter(({ changeId }) => live && scope.origins[changeId] === scope.proposal.agentId).length;
  const stagedCount = selected.length - liveCount;
  const actions: string[] = [];
  if (operation === "accept") {
    if (liveCount) actions.push("Retain these already-applied live changes");
    if (stagedCount) actions.push("Keep these staged edits (child edits move into their immediate parent’s draft)");
  } else {
    if (liveCount) actions.push("Roll back these selected live files and preserve later saves");
    if (stagedCount) actions.push("Reject these staged edits");
  }
  return `${actions.join("; ")}?:\n${selectedLines.join("\n")}`;
}

type Decision = "accept" | "reject";
export type PanelAction = Decision | "refresh" | "close" |
  { kind: "live-batch"; keep: ChangeSelection; reject: ChangeSelection };

export class ScopeConfirmation {
  private readonly title: string;
  private readonly content: string;
  private readonly done: (confirmed: boolean) => void;
  private readonly key: (data: string, action: KeyAction) => boolean;
  private readonly theme: Pick<ExtensionContext["ui"]["theme"], "fg"> | undefined;
  private finished = false;
  private offset = 0;
  private pageSize = 1;
  private yes = false;
  constructor(options: { title: string; content: string; done: (confirmed: boolean) => void;
    key?: (data: string, action: KeyAction) => boolean; theme?: Pick<ExtensionContext["ui"]["theme"], "fg"> }) {
    this.title = options.title;
    this.content = options.content;
    this.done = options.done;
    this.key = options.key ?? (() => false);
    this.theme = options.theme;
  }
  handleInput(data: string, height: number): void {
    if (this.finished) return;
    const page = Math.max(1, Math.min(this.pageSize, height));
    if (data === "\u001b" || data === "q" || this.key(data, "cancel")) return this.finish(false);
    if (data === "\t") this.yes = !this.yes;
    else if (data === "\r" || this.key(data, "confirm")) return this.finish(this.yes);
    else if (data === "j" || this.key(data, "down")) this.offset += 1;
    else if (data === "k" || this.key(data, "up")) this.offset = Math.max(0, this.offset - 1);
    else if (data === "f" || this.key(data, "pageDown")) this.offset += page;
    else if (data === "b" || this.key(data, "pageUp")) this.offset = Math.max(0, this.offset - page);
  }
  private finish(confirmed: boolean): void {
    if (this.finished) return;
    this.finished = true;
    this.done(confirmed);
  }
  render(width: number, height: number): string[] {
    const columns = Math.max(1, width);
    const rows = Math.max(1, height);
    const framed = rows >= 4;
    const choices = this.yes ? "No   [Yes]" : "[No]   Yes";
    let footerLines = 0;
    if (rows >= 8 && columns >= 76) footerLines = 3;
    else if (rows >= 8 && columns >= 32) footerLines = 4;
    else if (rows >= 8) footerLines = 5;
    else if (rows >= 7) footerLines = 3;
    else if (rows >= 6) footerLines = columns >= 32 ? 2 : 3;
    // Keep wide code points in the scope even when the terminal is narrower than two cells.
    const body = this.content.split("\n").flatMap((line) => wrap(line, Math.max(2, columns)));
    const chrome = (framed ? 2 : 0) + footerLines;
    const title = rows >= 2 && chrome + 2 <= rows ? [wrap(this.title, Math.max(2, columns))[0] ?? ""] : [];
    const available = Math.max(1, rows - chrome - title.length);
    this.pageSize = available;
    this.offset = Math.min(this.offset, Math.max(0, body.length - available));
    const end = Math.min(body.length, this.offset + available);
    const output: string[] = [];
    const border = "─".repeat(columns);
    if (framed) output.push(this.theme?.fg("border", border) ?? border);
    output.push(...title, ...body.slice(this.offset, end));
    if (footerLines) {
      const range = `${this.offset + 1}-${end}/${body.length}`;
      let details: string[];
      if (rows >= 8 && columns >= 84) details = [range, `${choices} · Tab choose · f/b page · Enter confirm · Esc cancel · ↑↓ scroll`];
      else if (rows >= 8 && columns >= 32) details = [range, `↑↓ scroll · ${choices} · Tab`, "f/b page · Enter confirm · Esc cancel"];
      else if (rows >= 8) details = [range, choices, columns >= 17 ? "↑↓ scroll · Tab/f-b" : "Tab/f-b", "Enter Esc"];
      else if (rows >= 7) details = columns >= 32
        ? [`${choices} · Tab`, "↑↓ scroll · f/b · Enter/Esc"] : [choices, columns >= 17 ? "↑↓ scroll · Tab/f-b" : "Tab/f-b"];
      else if (columns >= 40) details = [`${choices} · Tab · f/b · ↑↓ scroll`];
      else if (columns >= 32) details = [`${choices} · Tab · f/b`];
      else if (columns >= 17) details = [`${choices} · Tab`, "↑↓ scroll · f/b"];
      else details = [choices, "Tab/f-b"];
      output.push("");
      for (const line of details) {
        const rendered = wrap(line, Math.max(1, columns))[0] ?? "";
        output.push(this.theme?.fg("dim", rendered) ?? rendered);
      }
    }
    if (framed) output.push(this.theme?.fg("border", border) ?? border);
    return output;
  }
}

export function showScopeConfirmation(ctx: ExtensionContext, title: string, content: string, signal?: AbortSignal): Promise<boolean> {
  if (ctx.mode !== "tui") return Promise.resolve(false);
  if (signal?.aborted) return Promise.resolve(false);
  return ctx.ui.custom<boolean>((tui, theme, keybindings, done) => {
    let finished = false;
    const finish = (result: boolean): void => {
      if (finished) return;
      finished = true;
      signal?.removeEventListener("abort", onAbort);
      done(result);
    };
    const onAbort = (): void => finish(false);
    const confirmation = new ScopeConfirmation({ title, content, done: finish, theme,
      key: (data, action) => keybindings.matches(data, `tui.select.${action}`) });
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) queueMicrotask(onAbort);
    return {
      render: (width) => signal?.aborted ? [] : confirmation.render(width, tui.terminal.rows),
      handleInput: (data) => { if (!signal?.aborted) confirmation.handleInput(data, tui.terminal.rows); },
      invalidate() {},
      dispose: () => signal?.removeEventListener("abort", onAbort),
    };
  }, { overlay: true, overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%" } });
}
type KeyAction = "up" | "down" | "pageUp" | "pageDown" | "confirm" | "cancel";
interface Item { change: ProposedChange; hunkId?: string }
type DiffTheme = Pick<Parameters<Parameters<ExtensionContext["ui"]["custom"]>[0]>[1], "fg">;
const liveGreen = "\x1b[32m";
const liveRed = "\x1b[31m";
const resetColor = "\x1b[39m";

/** Never let patch/file-name control sequences execute in the user's terminal. */
export function safeText(text: string): string {
  return text.replace(/\t/g, "    ").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g,
    (char) => `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`);
}
export function changeLabel(change: ProposedChange): string {
  const paths = (images: ProposedChange["before"]): string =>
    [...new Set(images.map((image) => `${image.file.rootId}:${image.file.path}`))].join(", ") || "(absent)";
  return safeText(`${change.kind}${change.binary ? " binary" : ""} ${paths(change.before)} -> ${paths(change.after)}`);
}


/** Present the broker's exact metadata separately from selectable text patches. */
export function changeMetadata(change: ProposedChange, changedOnly = false): string[] {
  const key = (image: FileImage): string => JSON.stringify([image.file.workspaceId, image.file.rootId, image.file.path]);
  const before = new Map(change.before.map((image) => [key(image), image]));
  const after = new Map(change.after.map((image) => [key(image), image]));
  const describe = (image: FileImage | undefined): string => {
    if (!image || image.version.kind === "absent") return "absent";
    const { kind, mode, linkTarget } = image.version;
    return `${kind} mode=${mode.toString(8).padStart(4, "0")}${linkTarget === undefined ? "" : ` target=${JSON.stringify(linkTarget)}`}`;
  };
  return [...new Set([...before.keys(), ...after.keys()])].flatMap((id) => {
    const old = before.get(id); const next = after.get(id);
    const oldMetadata = describe(old); const newMetadata = describe(next);
    if (changedOnly && oldMetadata === newMetadata) return [];
    const file = (old ?? next)!.file;
    return [safeText(`Metadata ${file.rootId}:${file.path}: before ${oldMetadata} -> after ${newMetadata}${oldMetadata === newMetadata ? " (unchanged)" : " (CHANGED)"}`)];
  });
}

function materialMetadata(change: ProposedChange): string[] {
  const key = (image: FileImage): string => `${image.file.rootId}:${image.file.path}`;
  const before = new Map(change.before.filter((image) => image.version.kind !== "absent").map((image) => [key(image), image]));
  const after = new Map(change.after.filter((image) => image.version.kind !== "absent").map((image) => [key(image), image]));
  const messages: string[] = [];
  for (const [path, old] of before) {
    const next = after.get(path);
    if (!next || old.version.kind === "absent" || next.version.kind === "absent") continue;
    const details: string[] = [];
    if (old.version.mode !== next.version.mode) details.push(`mode ${old.version.mode.toString(8).padStart(4, "0")} → ${next.version.mode.toString(8).padStart(4, "0")}`);
    if (old.version.kind !== next.version.kind) details.push(`type ${old.version.kind} → ${next.version.kind}`);
    if (details.length) messages.push(`${path}: ${details.join(", ")}`);
  }
  return messages.map(safeText);
}

function wrap(text: string, width: number): string[] {
  const result: string[] = [];
  for (const line of safeText(text).split("\n")) {
    let row = "";
    let columns = 0;
    for (const character of line) {
      // Conservatively budget non-Latin code points at two cells without a runtime SDK dependency.
      const cells = character.codePointAt(0)! > 255 ? 2 : 1;
      if (columns + cells > width && row) { result.push(row); row = ""; columns = 0; }
      if (cells <= width) { row += character; columns += cells; }
    }
    result.push(row);
  }
  return result;
}

/** Structural Pi Component, using the SDK's actual custom()/keybinding adapter below. */
export class ReviewPanel {
  private readonly controller: PanelController;
  private readonly origins: Readonly<Record<string, string>>;
  private readonly agentId: string;
  private readonly done: (action: PanelAction) => void;
  private readonly redraw: () => void;
  private readonly height: () => number;
  private readonly key: (data: string, action: KeyAction) => boolean;
  private readonly openDiff: (onRestored: () => void) => Promise<boolean>;
  private readonly theme: DiffTheme | undefined;
  private readonly unsubscribe: () => void;
  private cursor = 0;
  private offset = 0;
  private followCursor = true;
  private error = "";
  private finished = false;
  private openingDiff = false;
  private readonly live: LivePanelOptions | undefined;
  private readonly marks = new Map<string, Map<string | undefined, Decision>>();
  private markedIdentity = "";

  constructor(options: {
    controller: PanelController; agentId: string; origins?: Readonly<Record<string, string>>; done: (action: PanelAction) => void;
    redraw: () => void; height: () => number; key?: (data: string, action: KeyAction) => boolean;
    openDiff?: (onRestored: () => void) => Promise<boolean>; theme?: DiffTheme; live?: LivePanelOptions; initialFocusIndex?: number;
  }) {
    this.controller = options.controller;
    this.origins = options.origins ?? {};
    this.agentId = options.agentId;
    this.done = options.done;
    this.redraw = options.redraw;
    this.height = options.height;
    this.key = options.key ?? (() => false);
    this.openDiff = options.openDiff ?? (async () => false);
    this.theme = options.theme;
    this.live = options.live;
    this.cursor = options.initialFocusIndex ?? (options.live ? 1 : 0);
    this.unsubscribe = this.controller.subscribe(this.redraw);
  }
  dispose(): void { this.unsubscribe(); }
  invalidate(): void {}
  private items(snapshot: ReviewSnapshot): Item[] {
    return snapshot.proposal.changes.flatMap((change): Item[] => [
      { change },
      ...(!change.binary && change.kind !== "rename" ? change.hunks.map((hunk) => ({ change, hunkId: hunk.id })) : []),
    ]);
  }
  private finish(action: PanelAction): void {
    if (this.finished) return;
    this.finished = true;
    this.done(action);
  }

  private snapshotIdentity({ identity, proposal }: PanelSnapshot): string {
    return identity ?? JSON.stringify([proposal.agentId, proposal.copyId, proposal.baselineRevision, proposal.revision]);
  }
  private checkMarks(snapshot: PanelSnapshot): void {
    if (this.marks.size && (snapshot.stale || this.markedIdentity !== this.snapshotIdentity(snapshot))) {
      this.marks.clear();
      this.error = "Snapshot changed; decisions cleared. Nothing was applied.";
    }
  }
  private mark(item: Item, decision: Decision): void {
    const marks = this.marks.get(item.change.id) ?? new Map<string | undefined, Decision>();
    const previous = marks.get(item.hunkId);
    // A whole-file decision and individual hunk decisions cannot coexist.
    if (item.hunkId === undefined) marks.clear();
    else marks.delete(undefined);
    if (previous === decision) marks.delete(item.hunkId);
    else marks.set(item.hunkId, decision);
    if (marks.size) this.marks.set(item.change.id, marks);
    else this.marks.delete(item.change.id);
  }
  private markedSelection(decision: Decision): ChangeSelection {
    const selection: Array<ChangeSelection[number]> = [];
    for (const [changeId, marks] of this.marks) {
      if (marks.get(undefined) === decision) selection.push({ changeId, scope: { kind: "whole" } });
      const hunkIds = [...marks].flatMap(([id, value]) => id !== undefined && value === decision ? [id] : []);
      if (hunkIds.length) selection.push({ changeId, scope: { kind: "hunks", hunkIds } });
    }
    return selection;
  }
  handleInput(data: string): void {
    if (this.finished || this.openingDiff) return;
    const snapshot = this.controller.snapshot(this.agentId);
    this.checkMarks(snapshot);
    const items = this.items(snapshot);
    const page = Math.max(1, this.height() - 8);
    if (data === "q" || data === "\u001b" || this.key(data, "cancel")) return this.finish("close");
    if (data === "r") return this.finish("refresh");
    if (data === "\r" || this.key(data, "confirm")) {
      if (this.live) {
        if (!this.marks.size) { this.redraw(); return; }
        return this.finish({ kind: "live-batch", keep: this.markedSelection("accept"), reject: this.markedSelection("reject") });
      }
      if (snapshot.stale) this.error = "Stale proposal: press r to refresh. Nothing was applied.";
      else if (!snapshot.selection.length) this.error = "Select changes/hunks first with Space or a.";
      else return this.finish("accept");
    } else if (data === "j" || this.key(data, "down")) {
      this.cursor = Math.min(items.length - 1, this.cursor + 1); this.followCursor = true;
    } else if (data === "k" || this.key(data, "up")) {
      this.cursor = Math.max(0, this.cursor - 1); this.followCursor = true;
    } else if (this.key(data, "pageDown") || data === "f") {
      this.offset += page; this.followCursor = false;
    } else if (this.key(data, "pageUp") || data === "b") {
      this.offset = Math.max(0, this.offset - page); this.followCursor = false;
    } else if (this.live && (data === "y" || data === "d")) {
      const item = items[this.cursor];
      if (snapshot.stale) this.error = "Stale proposal: refresh before deciding. Nothing was changed.";
      else if (!item) this.error = "No focused change is available.";
      else if (!this.live.liveChangeIds.has(item.change.id)) this.error = "Staged proposal: open its file separately to decide.";
      else {
        this.mark(item, data === "y" ? "accept" : "reject");
        this.markedIdentity = this.snapshotIdentity(snapshot);
        this.error = "";
      }
    } else if (!this.live && data === "d") {
      if (snapshot.stale) this.error = "Stale proposal: press r to refresh. Nothing was discarded.";
      else if (!snapshot.selection.length) this.error = "Select changes/hunks first with Space or a.";
      else return this.finish("reject");
    } else if (this.live && data === "e") {
      const item = items[this.cursor];
      if (!item?.hunkId || !this.live.liveChangeIds.has(item.change.id)) this.error = "Edit is available only on a focused live text hunk.";
      else if (snapshot.stale && !this.live.canRecoverHunk?.(item.change.id, item.hunkId)) this.error = "Stale proposal: refresh before editing.";
      else {
        this.openingDiff = true;
        const hadMarks = this.marks.size > 0;
        this.marks.clear();
        const opening = `Opening replacement snippet in Vim…${hadMarks ? " Decisions cleared." : ""}`;
        this.error = opening;
        this.redraw();
        void this.live.editHunk(item.change.id, item.hunkId).catch((error: unknown) => {
          this.error = error instanceof Error ? error.message : "Snippet edit failed.";
        }).finally(() => {
          this.openingDiff = false;
          if (this.error === opening) this.error = hadMarks ? "Decisions cleared before snippet edit." : "";
          this.redraw();
        });
      }
    } else if (data === "v") {
      this.openingDiff = true;
      this.error = "Opening read-only diff editor…";
      this.redraw();
      const restored = (): void => {
        this.openingDiff = false;
        if (this.error === "Opening read-only diff editor…") this.error = "";
        this.redraw();
      };
      void this.openDiff(restored).then((opened) => { if (!opened) this.error = "No supported Vim or Neovim editor is available."; })
        .catch(() => { this.error = "External diff editor failed; returned to review."; })
        .finally(restored);
    } else if (!this.live && data === "a") this.controller.selectAll(this.agentId);
    else if (!this.live && data === "n") this.controller.select([], this.agentId);
    else if (!this.live && (data === " " || data === "x")) {
      const item = items[this.cursor];
      if (item) this.toggle(snapshot, item);
    }
    this.redraw();
  }
  private toggle(snapshot: ReviewSnapshot, item: Item): void {
    const current = snapshot.selection.find((selected) => selected.changeId === item.change.id);
    const selection: Array<ChangeSelection[number]> = snapshot.selection.filter((selected) => selected.changeId !== item.change.id);
    if (!item.hunkId) {
      if (current?.scope.kind !== "whole") selection.push({ changeId: item.change.id, scope: { kind: "whole" } });
    } else {
      const ids = new Set(current?.scope.kind === "whole" ? item.change.hunks.map((hunk) => hunk.id) :
        current?.scope.kind === "hunks" ? current.scope.hunkIds : []);
      if (ids.has(item.hunkId)) ids.delete(item.hunkId); else ids.add(item.hunkId);
      if (ids.size) selection.push({ changeId: item.change.id, scope: { kind: "hunks", hunkIds: [...ids] } });
    }
    this.controller.select(selection, this.agentId);
    this.error = "";
  }
  render(width: number): string[] {
    const snapshot = this.controller.snapshot(this.agentId);
    this.checkMarks(snapshot);
    const { proposal, selection } = snapshot;
    const columns = Math.max(1, width);
    const rows = Math.max(1, this.height());
    const title = rows >= 5
      ? `Edit review${snapshot.stale ? " | STALE - refresh required" : this.live ? "" : " | staged proposals"}`
      : this.live ? `Live${snapshot.stale ? " STALE" : ""}`
        : `Review${snapshot.stale ? " STALE" : ""} ${selection.length}/${proposal.changes.length}`;
    const firstLine = (line: string): string => wrap(line, columns)[0] ?? "";
    const header = [firstLine(title)];
    if (rows >= 5 && !this.live) header.push(firstLine(`selected ${selection.length}/${proposal.changes.length}`));
    const liveLegend = "Keep[y] Reject[d] Edit[e] · Apply[enter]";
    const liveNavigation = `${liveLegend} · ↑↓ navigate`;
    const liveNavigationFits = wrap(liveNavigation, columns).length === 1;
    const shortcuts = this.live
      ? [liveNavigationFits ? liveNavigation : "y/d/e · Enter",
        rows >= 5 ? `v diff · r refresh · q/Esc close${liveNavigationFits ? "" : " · ↑↓ navigate"}`
          : `q/Esc close${liveNavigationFits ? "" : " · ↑↓ navigate"}`]
      : rows >= 5 ? ["Space toggle a/n all/none r refresh v diff", "Enter accept d discard q close · ↑↓ navigate"]
        : ["Space toggle | Enter accept | d discard | q close · ↑↓ navigate"];
    for (const shortcut of shortcuts) {
      const line = firstLine(shortcut);
      header.push(this.theme?.fg("dim", line) ?? line);
    }
    header.push("");
    header.length = Math.min(header.length, Math.max(1, rows - 2));
    const body: string[] = [];
    let focusedLine = 0;
    // Pi's theme proxy resolves fg on access. Keep the existing diff and divider color fallback.
    const diffTheme = this.theme && "fg" in this.theme ? this.theme : undefined;

    const append = (line: string, color: Parameters<DiffTheme["fg"]>[0], segments?: readonly WordSegment[], gutter = ""): void => {
      const palette = segments && (color === "toolDiffAdded" ? liveGreen : color === "toolDiffRemoved" ? liveRed : undefined);
      const width = columns - gutter.length;
      const lines = wrap(line, width);
      const prefix = (index: number): string => index === 0 ? gutter : " ".repeat(gutter.length);
      if (!palette) {
        for (const [index, row] of lines.entries()) body.push(prefix(index) + (diffTheme && row ? diffTheme.fg(color, row) : row));
        return;
      }
      // Sanitize and wrap first. Only trusted color and weight escapes reach the terminal.
      const emphasized: Array<[number, number]> = [];
      let position = 0;
      for (const segment of segments ?? []) {
        const end = position + safeText(segment.text).length;
        if (segment.changed) emphasized.push([position, end]);
        position = end;
      }
      let offset = 0;
      for (const [index, row] of lines.entries()) {
        let styled = "", start = 0;
        // At width one, wrap can omit wide characters, so original offsets no longer match.
        if (width > 1) for (const [from, to] of emphasized) {
          const left = Math.max(0, from - offset), right = Math.min(row.length, to - offset);
          if (right <= left) continue;
          styled += `${row.slice(start, left)}\x1b[1m${row.slice(left, right)}\x1b[22m`;
          start = right;
        }
        body.push(`${prefix(index)}${palette}${styled}${row.slice(start)}${resetColor}`);
        offset += row.length;
      }
    };
    const labels = sourceLabels(proposal.changes, this.origins, this.agentId);
    const panelBases = panelChangeBases(proposal.changes);
    const baseCounts = new Map<string, number>();
    for (const base of panelBases.values()) baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
    const duplicateBases = new Set([...baseCounts].filter(([, count]) => count > 1).map(([base]) => base));
    const items = this.items(snapshot);
    for (const [index, item] of items.entries()) {
      const previous = items[index - 1];
      if (item.hunkId && previous?.hunkId && previous.change === item.change) {
        const divider = columns === 1 ? "-" : "─".repeat(Math.min(32, Math.floor(columns / 2)));
        append(divider, "muted");
      }
      if (index === this.cursor) focusedLine = body.length;
      const selected = selection.find((value) => value.changeId === item.change.id);
      const checked = item.hunkId ? selected?.scope.kind === "whole" ||
        (selected?.scope.kind === "hunks" && selected.scope.hunkIds.includes(item.hunkId)) : selected?.scope.kind === "whole";
      const liveRow = this.live?.liveChangeIds.has(item.change.id);
      const mark = this.marks.get(item.change.id)?.get(item.hunkId);
      const checkbox = liveRow ? `[${mark === "accept" ? "K" : mark === "reject" ? "R" : " "}] ` :
        this.live ? "" : `[${checked ? "x" : selected && !item.hunkId ? "~" : " "}] `;
      const prefix = `${index === this.cursor ? ">" : " "} ${checkbox}`;
      const heading = (text: string): void => { body.push(...wrap(prefix + text, columns)); };

      const hunk = item.change.hunks.find((value) => value.id === item.hunkId);
      if (!hunk) {
        heading(panelChangeLine(item.change, panelBases.get(item.change.id) ?? "(unknown path)", this.origins, labels, duplicateBases));

        const warnings = materialMetadata(item.change);
        if (warnings.length) body.push(...wrap(`  ! ${warnings.join("; ")}`, columns));
        const { headers } = presentDiff(item.change);
        for (const line of headers) {
          if (line.startsWith("diff --git ") || line.startsWith("--- ") || line.startsWith("+++ ") ||
            /^(?:new|deleted) file mode 100644$/.test(line)) continue;
          append(line, "muted");
        }
      } else {
        // Broker hunk lengths exclude display context. Wrap before inserting terminal escapes.
        const added = `+${hunk.newLines}`, removed = `-${hunk.oldLines}`;
        const removedStart = prefix.length + added.length + 1;
        let offset = 0;
        for (const row of wrap(`${prefix}${added} ${removed}`, columns)) {
          const from = (position: number): number => Math.max(0, position - offset);
          const green = row.slice(from(prefix.length), from(removedStart - 1));
          const red = row.slice(from(removedStart));
          body.push(row.slice(0, from(prefix.length)) + (green ? `${liveGreen}${green}${resetColor}` : "") +
            row.slice(from(removedStart - 1), from(removedStart)) + (red ? `${liveRed}${red}${resetColor}` : ""));
          offset += row.length;
        }
        const display = presentHunk(item.change, hunk);
        let digits = 1;
        for (const { old, new: next } of display.numbers) {
          digits = Math.max(digits, String(old ?? "").length, String(next ?? "").length);
        }
        const number = (value: number | undefined): string => String(value ?? "").padStart(digits);
        const segments = liveRow ? wordSegmentsForHunk(display.lines) : undefined;
        for (const [lineIndex, line] of display.lines.entries()) {
          const { old, new: next } = display.numbers[lineIndex]!;
          const gutter = columns >= digits * 2 + 9 ? `${number(old)} ${number(next)} | ` : "";
          append(line, line.startsWith("+") ? "toolDiffAdded" : line.startsWith("-") ? "toolDiffRemoved" : "toolDiffContext",
            segments?.[lineIndex], gutter);
        }
      }
    }
    if (!body.length) body.push(...wrap("No staged changes.", columns));
    const available = Math.max(1, rows - header.length - 1);
    if (this.followCursor) {
      if (focusedLine < this.offset) this.offset = focusedLine;
      if (focusedLine >= this.offset + available) this.offset = focusedLine - available + 1;
    }
    this.offset = Math.min(this.offset, Math.max(0, body.length - available));
    const rendered = [...header, ...body.slice(this.offset, this.offset + available),
      ...wrap(this.error || `Lines ${this.offset + 1}-${Math.min(body.length, this.offset + available)}/${body.length}`, columns).slice(0, 1)]
      .slice(0, rows);
    while (rendered.length < rows) rendered.push("");
    return rendered;
  }
}

export function showPanel(ctx: ExtensionContext, controller: PanelController, agentId: string, signal?: AbortSignal, origins?: Readonly<Record<string, string>>, openDiff?: (tui: ExternalDiffHost, text: string, signal?: AbortSignal, onRestored?: () => void) => Promise<boolean>, live?: LivePanelBridge, initialFocusIndex = 0): Promise<PanelAction> {
  if (ctx.mode !== "tui") throw new Error("The hunk review panel requires Pi TUI mode; use /review status or /review recovery in RPC mode.");
  if (signal?.aborted) return Promise.resolve("close");
  return ctx.ui.custom<PanelAction>((tui, theme, keybindings, done) => {
    if (signal?.aborted) {
      queueMicrotask(() => { done("close"); });
      return { render: () => [], invalidate() {} };
    }
    let finished = false;
    const finish = (action: PanelAction): void => {
      if (finished) return;
      finished = true;
      signal?.removeEventListener("abort", onAbort);
      done(action);
    };
    const onAbort = (): void => { finish("close"); };
    const panel = new ReviewPanel({
      controller, agentId, theme, ...(origins ? { origins } : {}), ...(live ? { live: { liveChangeIds: live.liveChangeIds,
        ...(live.canRecoverHunk ? { canRecoverHunk: live.canRecoverHunk } : {}),
        editHunk: (changeId, hunkId) => live.editHunk(tui, changeId, hunkId) } } : {}), initialFocusIndex, done: finish, redraw: () => tui.requestRender(), height: () => tui.terminal.rows,
      key: (data, action) => keybindings.matches(data, `tui.select.${action}`),
      openDiff: (onRestored) => {
        if (!openDiff) return Promise.resolve(false);
        const { proposal } = controller.snapshot(agentId);
        return openDiff(tui, unifiedDiff(proposal.changes), signal, onRestored);
      },
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) queueMicrotask(onAbort);
    return {
      render: (width) => signal?.aborted ? [] : panel.render(width),
      handleInput: (data) => { if (!signal?.aborted) panel.handleInput(data); },
      invalidate: () => panel.invalidate(),
      dispose: () => { signal?.removeEventListener("abort", onAbort); panel.dispose(); },
    };
  }, { overlay: true, overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%" } });
}

export function recoveryMessage(state: RecoveryState): string {
  if (!state.transactions.length && !state.uncertainty) return "No incomplete edit publications.";
  return [
    "EDIT RECOVERY REQUIRED - publication and skip mode are blocked. Writes are not repeated automatically.",
    ...state.transactions.flatMap(transaction => {
      const progress = transaction.recoveryMetadataOnly ? "checked paths (metadata only; no exchange planned)" : "verified paths";
      const paths = transaction.appliedPaths.map(file => `${file.rootId}:${file.path}`).join(", ") || "none recorded";
      return [`${transaction.id}: ${transaction.status} (${transaction.plan.kind}); ${progress}: ${paths}`,
        ...(transaction.recoveryReason ? [`Reason: ${transaction.recoveryReason}`] : [])];
    }),
    ...(state.uncertainty && !state.transactions.some(entry => entry.recoveryReason === state.uncertainty) ? [`Last uncertain operation: ${state.uncertainty}`] : []),
    "Recovery can complete a verified transaction or roll back an untouched intent. It does not undo previous file edits.",
    "If evidence is missing or conflicting, do not retry or delete the journal. Manual reconciliation requires preserving the journal and retained versions, then comparing the recorded before/after images with the checkout and private mirror. /review recheck only reports status.",
  ].map(safeText).join("\n");
}
