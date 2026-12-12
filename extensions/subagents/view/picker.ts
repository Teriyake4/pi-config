import { createRequire } from "node:module";
import type { AgentRecord } from "../../../core/sessions/index.ts";
import { clickOn, native as terminal, stillDisplayed, type Keys, type Theme, type Tui } from "./chat-native.ts";

const requirePi = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
const { Input } = requirePi("@earendil-works/pi-tui") as {
  Input: new () => {
    focused: boolean;
    getValue(): string;
    handleInput(data: string): void;
    invalidate(): void;
    render(width: number): string[];
  };
};

const MAX_VISIBLE = 10;
export type OwnedRow = { agent: AgentRecord; depth: number };
/** Enter, Tab or a fullscreen click opens the agent viewer directly. */
export type Picked = { id: string; chat: boolean };
type Shown = OwnedRow & { context: boolean };

/** Core may attach an optional human handle; use it only when it is a non-empty string. */
export function handleOf(agent: AgentRecord): string | undefined {
  const name = (agent as AgentRecord & { name?: unknown }).name;
  return typeof name === "string" && name.trim() ? name.trim() : undefined;
}

/** True connectors for the shown subset, which is always closed under ancestors (DFS order). */
function connector(rows: readonly Shown[], index: number): string {
  const depth = rows[index]!.depth;
  const continues = (level: number) => {
    for (let j = index + 1; j < rows.length; j++) {
      if (rows[j]!.depth < level) return false;
      if (rows[j]!.depth === level) return true;
    }
    return false;
  };
  let prefix = "";
  for (let level = 1; level < depth; level++) prefix += continues(level) ? "│  " : "   ";
  return depth ? `${prefix}${continues(depth) ? "├─ " : "└─ "}` : "";
}

export function newPickerState() {
  return { search: new Input(), index: 0, id: undefined as string | undefined };
}

function layout(height: number) {
  const frame = height >= 4;
  const searchGap = height >= 5;
  const footer = height >= 6;
  const footerGap = height >= 7;
  const capacity = Math.min(MAX_VISIBLE, Math.max(0, height - 1 - 2 * Number(frame) - Number(searchGap) - Number(footer) - Number(footerGap)));
  return { frame, searchGap, footer, footerGap, capacity };
}

function keyLabel(keys: Keys, binding: "tui.select.confirm" | "tui.select.cancel") {
  return keys.getKeys(binding).map(key => key === "escape" ? "Esc" : key.split("+").map(part => part.charAt(0).toUpperCase() + part.slice(1)).join("+")).join("/");
}

export class AgentPicker {
  readonly capturesViewportInput = true;
  private rows: readonly OwnedRow[] = [];
  private visible: readonly Shown[] = [];
  private hits: (Picked & { text: string })[] = [];
  private pending = new Set<string>();
  private loading = true;
  /** Identity of the focused row in the last painted frame; Enter only opens what was seen. */
  private paintedId: string | undefined;
  private readonly tui: Tui;
  private readonly theme: Theme;
  private readonly keys: Keys;
  private readonly state: ReturnType<typeof newPickerState>;
  private readonly label: (task: string) => string;
  private readonly finish: (pick?: Picked) => void;
  private readonly availableRows: () => number;

  constructor(tui: Tui, theme: Theme, keys: Keys, state: ReturnType<typeof newPickerState>, label: (task: string) => string, finish: (pick?: Picked) => void, availableRows: () => number) {
    this.tui = tui;
    this.theme = theme;
    this.keys = keys;
    this.state = state;
    this.label = label;
    this.finish = finish;
    this.availableRows = availableRows;
  }

  get focused() { return this.state.search.focused; }
  set focused(value: boolean) { this.state.search.focused = value; }

  update(rows: readonly OwnedRow[], pending: Set<string>) {
    this.rows = rows;
    this.pending = pending;
    this.loading = false;
    this.filter(this.state.id);
    this.tui.requestRender();
  }

  private filter(preferred?: string) {
    const query = this.state.search.getValue().trim().toLowerCase();
    if (!query) this.visible = this.rows.map(row => ({ ...row, context: false }));
    else {
      // Keep tree order and add unmatched ancestors as muted context so ownership stays readable.
      const byId = new Map(this.rows.map(row => [row.agent.id, row.agent]));
      const matched = new Set<string>();
      const shown = new Set<string>();
      for (const { agent } of this.rows) {
        const handle = handleOf(agent);
        const pending = this.pending.has(agent.id) ? " approval pending" : "";
        if (!`${handle ? `@${this.label(handle)} ` : ""}${this.label(agent.task)} ${agent.status}${pending}`.toLowerCase().includes(query)) continue;
        matched.add(agent.id);
        for (let id: string | undefined = agent.id; id && byId.has(id) && !shown.has(id); id = byId.get(id)!.parentId) shown.add(id);
      }
      this.visible = this.rows.filter(row => shown.has(row.agent.id)).map(row => ({ ...row, context: !matched.has(row.agent.id) }));
    }
    const same = this.visible.findIndex(({ agent }) => agent.id === preferred);
    const firstMatch = this.visible.findIndex(row => !row.context);
    this.setFocus(same >= 0 ? same : query && this.state.index === 0 ? Math.max(0, firstMatch) : this.state.index);
  }

  private setFocus(index: number) {
    this.state.index = Math.max(0, Math.min(index, this.visible.length - 1));
    this.state.id = this.visible[this.state.index]?.agent.id;
  }

  handleInput(data: string) {
    const { keys, state } = this;
    const { capacity } = layout(this.availableRows());
    const count = this.visible.length;
    if (keys.matches(data, "tui.select.cancel")) { this.finish(); return; }
    if (keys.matches(data, "tui.select.confirm")) {
      if (count && capacity && state.id && state.id === this.paintedId) this.finish({ id: state.id, chat: true });
      else this.tui.requestRender();
      return;
    }
    if (terminal.matchesKey(data, "tab")) {
      if (count && capacity && state.id && state.id === this.paintedId) this.finish({ id: state.id, chat: true });
      else this.tui.requestRender();
      return;
    }
    if (keys.matches(data, "tui.select.up")) {
      if (count) this.setFocus((state.index + count - 1) % count);
    } else if (keys.matches(data, "tui.select.down")) {
      if (count) this.setFocus((state.index + 1) % count);
    } else if (keys.matches(data, "tui.select.pageUp")) {
      if (count) this.setFocus(state.index - capacity);
    } else if (keys.matches(data, "tui.select.pageDown")) {
      if (count) this.setFocus(state.index + capacity);
    } else {
      const previous = state.search.getValue();
      state.search.handleInput(data);
      const query = state.search.getValue();
      if (query !== previous) {
        if (query) state.index = 0;
        if (!this.loading) this.filter();
        else state.id = undefined;
      }
    }
    this.tui.requestRender();
  }

  render(width: number) {
    const columns = Math.max(1, width);
    const { frame, searchGap, footer, footerGap, capacity } = layout(this.availableRows());
    const { theme, state } = this;
    const border = () => theme.fg("border", "─".repeat(columns));
    const clip = (text: string) => terminal.truncateToWidth(text, columns);
    const lines: string[] = [];
    if (frame) lines.push(border());
    lines.push(...state.search.render(columns));
    if (searchGap) lines.push("");
    if (capacity && !this.visible.length) {
      const message = this.loading ? "Loading children…" : this.rows.length ? "No matching children" : "No child agents";
      lines.push(theme.fg("muted", clip(`  ${message}`)));
    }
    const start = Math.max(0, Math.min(state.index - Math.floor(capacity / 2), this.visible.length - capacity));
    this.hits = [];
    this.paintedId = undefined;
    for (let i = start; i < Math.min(start + capacity, this.visible.length); i++) {
      const { agent, context } = this.visible[i]!;
      const focused = agent.id === state.id;
      if (focused) this.paintedId = agent.id;
      const handle = handleOf(agent);
      const prefix = `${focused ? "→ " : "  "}${connector(this.visible, i)}`;
      const suffix = `  ${agent.status}${this.pending.has(agent.id) ? "  ! approval pending" : ""}`;
      const budget = Math.max(1, columns - terminal.visibleWidth(prefix + suffix));
      const title = `${handle ? `@${this.label(handle)} ` : ""}${this.label(agent.task)}`;
      const task = prefix + terminal.truncateToWidth(title, budget);
      const text = clip(task + suffix);
      this.hits[lines.length] = { id: agent.id, chat: true, text };
      const body = focused ? theme.fg("accent", task) : context ? theme.fg("muted", task) : task;
      lines.push(clip(`${body}${theme.fg("muted", suffix)}`));
    }
    if (footer) {
      const confirm = keyLabel(this.keys, "tui.select.confirm");
      const cancel = keyLabel(this.keys, "tui.select.cancel");
      if (footerGap) lines.push("");
      lines.push(theme.fg("muted", clip(["↑↓ navigate", confirm && `${confirm} open`, cancel && `${cancel} back`].filter(Boolean).join(" · "))));
    }
    if (frame) lines.push(border());
    return lines;
  }

  invalidate() { this.state.search.invalidate(); }

  handleMouse = clickOn(
    event => {
      const hit = this.hits[event.y];
      return hit && event.x >= 0 && event.x < terminal.visibleWidth(hit.text) && stillDisplayed(this.tui, event, hit.text) ? hit : undefined;
    },
    (a, b) => a.id === b.id && a.text === b.text,
    hit => {
      if (!this.visible.some(row => row.agent.id === hit.id)) return;
      this.setFocus(this.visible.findIndex(row => row.agent.id === hit.id));
      this.finish({ id: hit.id, chat: true });
    },
  );
}
