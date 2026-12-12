import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

type CustomFactory = Parameters<ExtensionContext["ui"]["custom"]>[0];
type Tui = Parameters<CustomFactory>[0];
type Theme = Parameters<CustomFactory>[1];
type Keybindings = Parameters<CustomFactory>[2];
type DialogOptions = Parameters<ExtensionContext["ui"]["select"]>[2];

const MAX_VISIBLE_OPTIONS = 10;
const NATIVE_FALLBACK = Symbol("native-menu-fallback");
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const wideCharacters = /[\u1100-\u115f\u2329\u232a\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1faff}]/u;

/** Select a single exact option value, using Pi's native dialog outside the TUI. */
export async function selectMenu(
  ctx: ExtensionContext,
  title: string,
  options: string[],
  opts?: Parameters<ExtensionContext["ui"]["select"]>[2],
): Promise<string | undefined> {
  if (options.length === 0) return undefined;

  const dialogOpts = withContextSignal(ctx, opts);
  if (dialogOpts?.signal?.aborted) return undefined;
  if (ctx.mode !== "tui" || opts?.timeout !== undefined) {
    return ctx.ui.select(title, options, dialogOpts);
  }

  const result = await ctx.ui.custom<string | typeof NATIVE_FALLBACK | undefined>((tui, theme, keybindings, done) =>
    new SingleSelectMenu(tui, theme, keybindings, title, options, dialogOpts?.signal, done));
  return result === NATIVE_FALLBACK ? ctx.ui.select(title, options, dialogOpts) : result;
}

/** Confirm with explicit Yes/No choices, returning false for cancellation. */
export async function confirmMenu(
  ctx: ExtensionContext,
  title: string,
  message: string,
  opts?: Parameters<ExtensionContext["ui"]["confirm"]>[2],
): Promise<boolean> {
  const dialogOpts = withContextSignal(ctx, opts);
  if (dialogOpts?.signal?.aborted) return false;
  if (ctx.mode !== "tui" || opts?.timeout !== undefined) {
    return ctx.ui.confirm(title, message, dialogOpts);
  }

  const result = await ctx.ui.custom<string | typeof NATIVE_FALLBACK | undefined>((tui, theme, keybindings, done) =>
    new SingleSelectMenu(tui, theme, keybindings, `${title}\n${message}`, ["Yes", "No"], dialogOpts?.signal, done));
  if (result === NATIVE_FALLBACK) return ctx.ui.confirm(title, message, dialogOpts);
  return result === "Yes";
}

function withContextSignal(ctx: ExtensionContext, opts: DialogOptions): DialogOptions {
  const signal = ctx.signal && opts?.signal
    ? AbortSignal.any([ctx.signal, opts.signal])
    : ctx.signal ?? opts?.signal;
  return signal ? { ...opts, signal } : opts;
}

function sanitizeLiteral(value: string): string {
  return value
    .replace(/\r\n?/gu, "\n")
    .replace(/\x1b/gu, "␛")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u2069\ufeff]/gu, "�");
}

function cellWidth(grapheme: string): number {
  return wideCharacters.test(grapheme) || /\p{Extended_Pictographic}/u.test(grapheme) ? 2 : 1;
}

function wrapLiteral(value: string, width: number): string[] {
  const lines: string[] = [];
  for (const hardLine of sanitizeLiteral(value).split("\n")) {
    if (hardLine.length === 0) {
      lines.push("");
      continue;
    }
    let line = "";
    let used = 0;
    for (const { segment } of graphemes.segment(hardLine)) {
      const size = cellWidth(segment);
      const visible = size > width ? "�" : segment;
      const visibleSize = size > width ? 1 : size;
      if (used + visibleSize > width && line.length > 0) {
        lines.push(line);
        line = "";
        used = 0;
      }
      line += visible;
      used += visibleSize;
    }
    lines.push(line);
  }
  return lines;
}

function isEnter(data: string): boolean {
  return data === "\r" || data === "\n" || data === "\x1bOM" || /^\x1b\[(?:13|57414)(?:;1)?u$/u.test(data);
}

function isEscape(data: string): boolean {
  return data === "\x1b" || /^\x1b\[27(?:;1)?u$/u.test(data);
}

function isArrow(data: string, direction: "up" | "down"): boolean {
  return direction === "up"
    ? data === "\x1b[A" || data === "\x1bOA"
    : data === "\x1b[B" || data === "\x1bOB";
}

function formatKey(key: string): string {
  const normalized = key.toLowerCase();
  if (normalized === "enter" || normalized === "return") return "Enter";
  if (normalized === "escape" || normalized === "esc") return "Esc";
  return normalized;
}

function legend(keybindings: Keybindings, width: number, position?: string): string {
  const confirm = [...new Set(["Enter", ...keybindings.getKeys("tui.select.confirm").map(formatKey)])];
  const cancel = [...new Set(["Esc", ...keybindings.getKeys("tui.select.cancel").map(formatKey)])];
  const actions = `${confirm.join("/")} select · ${cancel.join("/")} cancel`;
  const navigable = `${actions} · ↑↓ navigate`;
  const withPosition = position ? `${navigable} · ${position}` : navigable;
  if (cellWidth(withPosition) <= width) return withPosition;
  const actionsWithPosition = position ? `${actions} · ${position}` : actions;
  return cellWidth(actionsWithPosition) <= width ? actionsWithPosition : actions;
}

class SingleSelectMenu {
  private selectedIndex = 0;
  private finished = false;
  private fallbackQueued = false;
  private disposed = false;
  private readonly abort = () => this.finish(undefined);
  private readonly tui: Tui;
  private readonly theme: Theme;
  private readonly keybindings: Keybindings;
  private readonly title: string;
  private readonly options: string[];
  private readonly signal: AbortSignal | undefined;
  private readonly done: (result: string | typeof NATIVE_FALLBACK | undefined) => void;

  constructor(
    tui: Tui,
    theme: Theme,
    keybindings: Keybindings,
    title: string,
    options: string[],
    signal: AbortSignal | undefined,
    done: (result: string | typeof NATIVE_FALLBACK | undefined) => void,
  ) {
    this.tui = tui;
    this.theme = theme;
    this.keybindings = keybindings;
    this.title = title;
    this.options = options;
    this.signal = signal;
    this.done = done;
    if (signal?.aborted) queueMicrotask(this.abort);
    else signal?.addEventListener("abort", this.abort, { once: true });
  }

  invalidate(): void {}

  handleInput(data: string): void {
    if (this.disposed || this.finished) return;
    if (this.keybindings.matches(data, "tui.select.up") || isArrow(data, "up") || data === "k") {
      this.selectedIndex = Math.max(0, this.selectedIndex - 1);
    } else if (this.keybindings.matches(data, "tui.select.down") || isArrow(data, "down") || data === "j") {
      this.selectedIndex = Math.min(this.options.length - 1, this.selectedIndex + 1);
    } else if (this.keybindings.matches(data, "tui.select.confirm") || isEnter(data)) {
      this.finish(this.options[this.selectedIndex]);
    } else if (this.keybindings.matches(data, "tui.select.cancel") || isEscape(data)) {
      this.finish(undefined);
    }
  }

  render(width: number): string[] {
    if (this.disposed || this.finished) return [];
    const columns = Math.max(1, Math.floor(width));
    const rows = Math.max(1, Math.floor(this.tui.terminal.rows));
    if (columns < 3 || rows < 4) return this.requestNativeFallback();

    const titleLines = this.title ? wrapLiteral(this.title, columns) : [];
    const optionLines = this.options.map((option) => wrapLiteral(option, Math.max(1, columns - 2)));
    const listBudget = rows - titleLines.length - 4;
    if (listBudget < 1 || optionLines[this.selectedIndex]!.length > listBudget) return this.requestNativeFallback();

    let start = Math.max(0, Math.min(this.selectedIndex - Math.floor(MAX_VISIBLE_OPTIONS / 2), this.options.length - MAX_VISIBLE_OPTIONS));
    let end = Math.min(start + MAX_VISIBLE_OPTIONS, this.options.length);
    const windowHeight = () => optionLines.slice(start, end).reduce((total, lines) => total + lines.length, Math.max(0, end - start - 1));
    while (windowHeight() > listBudget && end - start > 1) {
      const before = this.selectedIndex - start;
      const after = end - 1 - this.selectedIndex;
      if (before >= after && start < this.selectedIndex) start++;
      else if (end - 1 > this.selectedIndex) end--;
      else start++;
    }
    if (windowHeight() > listBudget) return this.requestNativeFallback();

    const output = [this.theme.fg("border", "─".repeat(columns))];
    for (const line of titleLines) output.push(this.theme.fg("accent", line));
    for (let index = start; index < end; index++) {
      if (index > start) output.push("");
      const selected = index === this.selectedIndex;
      for (const [lineIndex, line] of optionLines[index]!.entries()) {
        const prefix = lineIndex === 0 ? (selected ? "→ " : "  ") : "  ";
        output.push(this.theme.fg(selected ? "accent" : "text", `${prefix}${line}`));
      }
    }
    const position = start > 0 || end < this.options.length ? `${this.selectedIndex + 1}/${this.options.length}` : undefined;
    output.push("");
    output.push(this.theme.fg("muted", legend(this.keybindings, columns, position)));
    output.push(this.theme.fg("border", "─".repeat(columns)));
    return output;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.signal?.removeEventListener("abort", this.abort);
    if (!this.finished) this.finish(undefined);
  }

  private requestNativeFallback(): string[] {
    if (!this.fallbackQueued) {
      this.fallbackQueued = true;
      queueMicrotask(() => this.finish(NATIVE_FALLBACK));
    }
    return [];
  }

  private finish(result: string | typeof NATIVE_FALLBACK | undefined): void {
    if (this.finished) return;
    this.finished = true;
    this.signal?.removeEventListener("abort", this.abort);
    this.done(result);
  }
}
