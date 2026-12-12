import { createRequire } from "node:module";
import type { ExtensionContext } from "../../core/pi/index.ts";
import { confirmMenu, selectMenu } from "../../core/pi/menu.ts";
import type { RootRule, ToolProfile } from "../../core/policy/index.ts";
import type { RootId, ProfileId } from "../../core/types.ts";
import type { ToolCapability } from "../../core/tools/index.ts";

import type { ProfileDraft } from "../../core/profiles/schema.ts";
import { externalToolName, isPiManagedToolName } from "../../core/profiles/schema.ts";

type CustomFactory = Parameters<ExtensionContext["ui"]["custom"]>[0];
type TUI = Parameters<CustomFactory>[0];
type Theme = Parameters<CustomFactory>[1];
type Keys = Parameters<CustomFactory>[2];

type Component = Awaited<ReturnType<CustomFactory>>;

const { Input, matchesKey } = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"))("@earendil-works/pi-tui") as {
  Input: new () => { focused: boolean; getValue(): string; handleInput(data: string): void; render(width: number): string[] };
  matchesKey(data: string, key: "up" | "down" | "enter" | "escape" | "ctrl+s"): boolean;
};

export interface ProfilePickerSnapshot {
  readonly profiles: readonly ToolProfile[];
  readonly activeId: ProfileId;
  readonly queuedId?: ProfileId | undefined;
  readonly rememberedId?: ProfileId | undefined;
  readonly tools: readonly ToolCapability[];
  readonly externalToolIds?: readonly string[];
  readonly ineligibleToolIds?: readonly string[];
  readonly ineligibleToolNames?: readonly string[];
  readonly hiddenToolIds?: readonly string[];
  readonly toolGroups?: Readonly<Record<string, string>>;
  readonly toolNames?: Readonly<Record<string, string>>;
  readonly toolSources?: Readonly<Record<string, string>>;
  readonly toolDescriptions?: Readonly<Record<string, string>>;
  readonly toolUnavailableReasons?: Readonly<Record<string, string>>;
  readonly builtInToolIds?: readonly string[];
  readonly rootIds: readonly RootId[];
}

/** Selection is supplied by the run-boundary owner; CRUD never activates. */
export interface ProfilePickerPort {
  snapshot(): Promise<ProfilePickerSnapshot>;
  select(profileId: ProfileId): Promise<void>;
  create(draft: ProfileDraft): Promise<ToolProfile>;
  duplicate(source: ToolProfile, name: string): Promise<ToolProfile>;
  edit(expected: ToolProfile, draft: ProfileDraft): Promise<ToolProfile>;
  delete(expected: ToolProfile): Promise<ToolProfile>;
}

interface SelectionOnlyPicker extends Pick<ProfilePickerPort, "snapshot" | "select"> {
  readonly notice: string;
  describe(profile: ToolProfile, snapshot: ProfilePickerSnapshot): string;
}

type PickerPort = ProfilePickerPort | SelectionOnlyPicker;
export type ProfilePickerResult = "leave" | "continue";

type Row =
  | { readonly kind: "profile"; readonly key: string; readonly profile: ToolProfile }
  | { readonly kind: "action"; readonly key: string; readonly action: "create" | "duplicate" | "edit" | "delete"; readonly label: string; readonly enabled: boolean };

const ACTIONS = ["create", "duplicate", "edit", "delete"] as const;
const EFFECTS = ["allow", "prompt", "deny"] as const;

function safeText(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) => `\\u{${character.codePointAt(0)!.toString(16)}}`);
}

function cellWidth(character: string): number {
  return /^[\u0000-\u00ff→✓]$/u.test(character) ? 1 : 2;
}

function clip(value: string, width: number): string {
  if (width <= 0) return "";
  let output = "";
  let used = 0;
  for (const character of safeText(value)) {
    const cells = cellWidth(character);
    if (used + cells > width) return output;
    output += character;
    used += cells;
  }
  return output;
}

function descriptionExcerpt(value: string | undefined): string {
  const oneLine = value?.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/gu, " ").trim();
  if (!oneLine) return "";
  const characters = [...oneLine];
  return characters.length > 72 ? `${characters.slice(0, 71).join("")}…` : oneLine;
}

function renderChoice(theme: Theme, width: number, focused: boolean, checked: boolean, label: string, detail = ""): string {
  let remaining = width;
  const part = (text: string, color?: "accent" | "muted"): string => {
    const visible = clip(text, remaining);
    for (const character of visible) remaining -= cellWidth(character);
    return visible && color ? theme.fg(color, visible) : visible;
  };
  const focusColor = focused ? "accent" : undefined;
  return part(focused ? "→ " : "  ", focusColor) + part(checked ? "✓ " : "  ", checked ? "accent" : undefined) +
    part(label, focusColor) + part(detail, "muted");
}

function profileDescription(profile: ToolProfile, callableTools: ReadonlySet<string>, tools: readonly ToolCapability[], hiddenToolIds: readonly string[] = [], externalToolIds: readonly string[] = []): string {
  const count = profile.tools.filter((id) => callableTools.has(id) || externalToolIds.includes(id)).length;
  if (profile.id === "ask") {
    const readIds = new Set(["read", "list", "search", "grep", "find", "ls"]);
    const readOperations = new Set(["read", "list", "search"]);
    const defaultTools = [...new Set([
      ...tools.filter((tool) => readIds.has(tool.id) && readOperations.has(tool.kind) &&
        tool.operations.every(operation => readOperations.has(operation))).map(tool => tool.id),
      ...hiddenToolIds.filter(id => readIds.has(id)),
    ])].sort();
    const selected = [...profile.tools].sort();
    if (defaultTools.length > 0 && profile.command === "deny" && profile.commandNetwork === "off" && profile.write.length === 0 &&
        selected.length === defaultTools.length && selected.every((id, index) => id === defaultTools[index])) return "Read and search; no writes or commands";
    return `${count} callable tool${count === 1 ? "" : "s"}; commands ${profile.command}${profile.command !== "deny" ? `; network ${profile.commandNetwork}` : ""}${profile.write.length ? "; workspace write rules" : ""}`;
  }
  if (profile.id === "write") {
    const defaultTools = [...new Set([...callableTools, ...hiddenToolIds])]
      .filter((id) => !isPiManagedToolName(id)).sort();
    const selectedTools = [...profile.tools].sort();
    if (selectedTools.length === defaultTools.length && selectedTools.every((id, index) => id === defaultTools[index])) {
          return externalToolIds.length ? "Workspace tools; extension tools off" : "All callable tools";
        }
    return count ? "Workspace permissions and callable tools" : "0 tools; workspace permissions";
  }
  if (profile.id === "minimal") return profile.tools.length === 0 ? "No callable tools" : `${count} callable tool${count === 1 ? "" : "s"}`;
  return `${count} tools · commands ${profile.command} · network ${profile.commandNetwork}`;
}

function profileLabels(profiles: readonly ToolProfile[]): Map<string, string> {
  const counts = new Map<string, number>();
  for (const profile of profiles) {
    const name = safeText(profile.name).toLowerCase();
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return new Map(profiles.map((profile) => {
    const name = safeText(profile.name);
    return [profile.id, `${name}${(counts.get(name.toLowerCase()) ?? 0) > 1 ? ` [${profile.id}]` : ""}`];
  }));
}

function orderProfiles(profiles: readonly ToolProfile[]): ToolProfile[] {
  const rank = new Map([["write", 0], ["ask", 1], ["minimal", 2]]);
  return [...profiles].sort((left, right) => {
    const leftRank = rank.get(left.id);
    const rightRank = rank.get(right.id);
    if (leftRank !== undefined || rightRank !== undefined) return (leftRank ?? 3) - (rightRank ?? 3);
    return left.id.localeCompare(right.id);
  });
}

class ProfileChoiceScreen {
  readonly title: string;
  readonly options: readonly string[];
  private readonly profiles: readonly ToolProfile[];
  private readonly labels: ReadonlyMap<string, string>;
  private readonly search = new Input();
  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly keys: Keys;
  private readonly finish: (value: string | undefined) => void;
  private cursor = 0;
  private finished = false;

  constructor(options: { title: string; profiles: readonly ToolProfile[]; tui: TUI; theme: Theme; keys: Keys; finish: (value: string | undefined) => void }) {
    this.title = options.title;
    this.profiles = orderProfiles(options.profiles);
    this.labels = profileLabels(this.profiles);
    this.options = this.profiles.map((profile) => this.labels.get(profile.id)!);
    this.tui = options.tui;
    this.theme = options.theme;
    this.keys = options.keys;
    this.finish = options.finish;
  }

  private filtered(): readonly ToolProfile[] {
    const query = this.search.getValue().trim().toLowerCase();
    return this.profiles.filter((profile) => !query || profile.name.toLowerCase().includes(query) || profile.id.toLowerCase().includes(query));
  }

  handleInput(data: string): void {
    if (this.finished) return;
    if (this.keys.matches(data, "tui.select.cancel") || matchesKey(data, "escape")) {
      this.finished = true;
      this.finish(undefined);
      return;
    }
    const filtered = this.filtered();
    if (matchesKey(data, "up") || matchesKey(data, "down")) {
      if (filtered.length) this.cursor = (this.cursor + (matchesKey(data, "up") ? -1 : 1) + filtered.length) % filtered.length;
    } else if (matchesKey(data, "enter")) {
      this.finished = true;
      this.finish(filtered[this.cursor]?.id);
      return;
    } else {
      const before = this.search.getValue();
      this.search.handleInput(data);
      if (this.search.getValue() !== before) this.cursor = 0;
    }
    this.tui.requestRender();
  }

  render(width: number): string[] {
    const columns = Math.max(1, Math.min(width, this.tui.terminal.columns));
    const rows = Math.max(1, this.tui.terminal.rows);
    const border = this.theme.fg("border", "─".repeat(columns));
    const footer = this.theme.fg("dim", clip("Enter to select · Esc to cancel · ↑↓ navigate", columns));
    const output = [border, clip(this.title, columns), ...this.search.render(columns), ""];
    const filtered = this.filtered();
    const capacity = Math.max(1, rows - output.length - 3);
    let visible = Math.min(10, filtered.length, capacity);
    if (filtered.length > visible && capacity > 1) visible = Math.max(1, visible - 1);
    const offset = Math.max(0, Math.min(this.cursor - Math.floor(visible / 2), filtered.length - visible));
    if (!filtered.length) output.push(this.theme.fg("muted", clip("No matching profiles", columns)));
    else for (let index = offset; index < offset + visible; index++) {
      const profile = filtered[index]!;
      output.push(renderChoice(this.theme, columns, index === this.cursor, false, this.labels.get(profile.id)!));
    }
    if (filtered.length > visible && output.length + 3 <= rows) output.push(this.theme.fg("muted", `(${this.cursor + 1}/${filtered.length})`));
    output.push("", footer, border);
    return output.slice(0, rows);
  }

  invalidate(): void { this.tui.requestRender(); }
  dispose(): void {}
}

async function chooseProfile(ctx: ExtensionContext, title: string, profiles: readonly ToolProfile[], signal: AbortSignal): Promise<ToolProfile | undefined> {
  if (!profiles.length || signal.aborted) return undefined;
  const id = await ctx.ui.custom<string | undefined>((tui, theme, keys, done) => {
    const typedDone = (value: string | undefined): void => done(value);
    return componentWithAbort<string>(signal, typedDone,
      (finish) => new ProfileChoiceScreen({ title, profiles, tui, theme, keys, finish }));
  }, { blocked: { kind: "question", message: title } });
  return profiles.find((profile) => profile.id === id);
}

function componentWithAbort<T>(signal: AbortSignal, done: (value: T | undefined) => void, create: (finish: (value: T | undefined) => void) => Component): Component {
  let finished = false;
  const finish = (value: T | undefined): void => {
    if (finished) return;
    finished = true;
    signal.removeEventListener("abort", onAbort);
    done(value);
  };
  const onAbort = (): void => finish(undefined);
  const component = create(finish);
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) queueMicrotask(onAbort);
  return component;
}

class ToolToggleScreen {
  private cursor = 0;
  private offset = 0;
  private finished = false;
  private readonly search = new Input();
  private readonly selected: Set<string>;
  private readonly options: readonly { readonly id: string; readonly name: string; readonly source: string; readonly detail: string; readonly description?: string | undefined; readonly disabled: boolean; readonly group?: string | undefined; readonly qualifier?: string | undefined; readonly displayOnly?: boolean; readonly builtIn?: boolean }[];
  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly keys: Keys;
  private readonly finish: (value: readonly string[] | undefined) => void;

  constructor(options: {
    tui: TUI; theme: Theme; keys: Keys; tools: readonly ToolCapability[]; selected: readonly string[];
    ineligibleToolIds?: readonly string[] | undefined;
    ineligibleToolNames?: readonly string[] | undefined;
    hiddenToolIds?: readonly string[] | undefined;
    externalToolIds?: readonly string[] | undefined;
    builtInToolIds?: readonly string[] | undefined;
    toolGroups?: Readonly<Record<string, string>>;
    toolNames?: Readonly<Record<string, string>>;
    toolSources?: Readonly<Record<string, string>>;
    toolDescriptions?: Readonly<Record<string, string>>;
    toolUnavailableReasons?: Readonly<Record<string, string>>;
    finish: (value: readonly string[] | undefined) => void;
  }) {
    this.tui = options.tui;
    this.theme = options.theme;
    this.keys = options.keys;
    this.finish = options.finish;
    this.selected = new Set(options.selected);
    const external = new Set(options.externalToolIds);
    const registered = [...options.tools.filter(tool => tool.exposure !== "indirect").map(tool => tool.id), ...external];
    const known = new Set(registered);
    const ineligible = new Set(options.ineligibleToolIds ?? []);
    const hidden = new Set(options.hiddenToolIds ?? []);
    const builtIn = new Set(options.builtInToolIds ?? []);
    const names = new Map(registered.map(id => [id, options.toolNames?.[id] ?? id]));
    const nameSourceCounts = new Map<string, number>();
    const nameGroupCounts = new Map<string, number>();
    for (const id of registered) {
      const name = names.get(id)!.toLowerCase();
      const source = builtIn.has(id) ? "built-in" : options.toolSources?.[id] ?? "extension";
      const group = options.toolGroups?.[id] ?? "";
      const sourceKey = `${name}\u0000${source.toLowerCase()}`;
      nameSourceCounts.set(sourceKey, (nameSourceCounts.get(sourceKey) ?? 0) + 1);
      const key = `${sourceKey}\u0000${group.toLowerCase()}`;
      nameGroupCounts.set(key, (nameGroupCounts.get(key) ?? 0) + 1);
    }
    const sourceFor = (id: string, fallback = "unavailable") => builtIn.has(id) ? "built-in" : options.toolSources?.[id] ?? fallback;
    const descriptionFor = (id: string, name = id) => {
      const description = options.toolDescriptions?.[id] ?? options.toolDescriptions?.[name];
      return description && description !== name ? description : undefined;
    };
    const compareSource = (left: string, right: string) => Number(right === "built-in") - Number(left === "built-in") || left.localeCompare(right);
    const managed = registered.map((id) => {
      const name = names.get(id)!;
      const group = options.toolGroups?.[id];
      const source = sourceFor(id, "extension");
      const nameKey = name.toLowerCase();
      const sourceKey = `${nameKey}\u0000${source.toLowerCase()}`;
      const groupKey = `${sourceKey}\u0000${(group ?? "").toLowerCase()}`;
      const qualifier = (nameSourceCounts.get(sourceKey) ?? 0) > 1
        ? (external.has(id) ? name : `${group ?? id}${(nameGroupCounts.get(groupKey) ?? 0) > 1 ? ` · ${id}` : ""}`) : undefined;
      const description = descriptionFor(id, name);
      return { id, name, source, ...(qualifier ? { qualifier } : {}), detail: external.has(id) ? "not sandboxed" : options.toolUnavailableReasons?.[id] ?? "",
        ...(description ? { description } : {}),
        disabled: false, ...(group ? { group } : {}), builtIn: builtIn.has(id) };
    }).sort((left, right) => compareSource(left.source, right.source) || left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
    this.options = [
      ...managed,
      ...[...ineligible].filter((id) => !known.has(id)).sort().map((id) => {
        const name = options.toolNames?.[id] ?? id;
        const description = descriptionFor(id, name);
        return { id, name, source: sourceFor(id), ...(options.toolGroups?.[id] ? { group: options.toolGroups[id] } : {}),
          ...(description ? { description } : {}),
          detail: this.selected.has(id) ? "unavailable; saved policy ID preserved" : "not policy-backed", disabled: true, builtIn: builtIn.has(id) };
      }),
      ...[...this.selected].filter((id) => !known.has(id) && !ineligible.has(id) && !hidden.has(id)).sort().map((id) => {
        const externalName = externalToolName(id);
        const name = options.toolNames?.[id] ?? externalName ?? id;
        const description = externalName ? undefined : descriptionFor(id, name);
        return { id, name, source: sourceFor(id), ...(options.toolGroups?.[id] ? { group: options.toolGroups[id] } : {}),
          ...(description ? { description } : {}),
          detail: options.toolUnavailableReasons?.[id] ?? (externalName ? "saved selection; not loaded" : "unavailable; saved policy ID preserved"),
          disabled: false, builtIn: builtIn.has(id) };
      }),
      ...[...new Set(options.ineligibleToolNames ?? [])].sort().map((name) => ({
        id: `host-only:${name}`, name, source: sourceFor(name, "host"), detail: options.toolUnavailableReasons?.[name] ?? "not managed by profiles",
        disabled: true, displayOnly: true,
        ...(descriptionFor(name) ? { description: descriptionFor(name) } : {}),
        builtIn: builtIn.has(name), group: undefined,
      })),
    ].sort((left, right) => compareSource(left.source, right.source) || left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
  }

  private close(value: readonly string[] | undefined): void {
    if (this.finished) return;
    this.finished = true;
    this.finish(value);
  }

  invalidate(): void { this.tui.requestRender(); }
  dispose(): void {}

  handleInput(data: string): void {
    if (this.finished) return;
    if (this.keys.matches(data, "tui.select.cancel")) { this.close(undefined); return; }
    if (matchesKey(data, "ctrl+s")) { this.close([...this.selected].sort()); return; }
    const filtered = this.filtered();
    if (matchesKey(data, "up")) {
      if (filtered.length) this.cursor = (this.cursor - 1 + filtered.length) % filtered.length;
    } else if (matchesKey(data, "down")) {
      if (filtered.length) this.cursor = (this.cursor + 1) % filtered.length;
    } else if (matchesKey(data, "enter")) {
      const option = filtered[this.cursor];
      if (option && !option.disabled) this.selected.has(option.id) ? this.selected.delete(option.id) : this.selected.add(option.id);
    } else {
      const before = this.search.getValue();
      this.search.handleInput(data);
      if (this.search.getValue() !== before) this.cursor = 0;
    }
    this.tui.requestRender();
  }

  private filtered() {
    const query = this.search.getValue().trim().toLowerCase();
    return this.options.filter((option) => !query || option.id.toLowerCase().includes(query) || option.name.toLowerCase().includes(query) ||
      option.detail.toLowerCase().includes(query) || option.source.toLowerCase().includes(query) || (option.qualifier ?? "").toLowerCase().includes(query) || (option.group ?? "").toLowerCase().includes(query));
  }

  render(width: number): string[] {
    const columns = Math.max(1, Math.min(width, this.tui.terminal.columns));
    const rows = Math.max(1, this.tui.terminal.rows);
    const border = this.theme.fg("border", "─".repeat(columns));
    const footerText = this.theme.fg("dim", clip("Enter toggle · Ctrl+S save · Esc discard · ↑↓ navigate", columns));
    let framed = rows >= 8;
    let heading = rows >= 7;
    let search = rows >= 2;
    let searchGap = rows >= 3;
    let footer = framed ? ["", footerText, border] : rows >= 6 ? [footerText] : [];
    const chromeRows = (): number => (framed ? 1 : 0) + (heading ? 1 : 0) + (search ? 1 : 0) + (searchGap ? 1 : 0) + footer.length;
    while (chromeRows() >= rows) {
      if (framed) { framed = false; footer = rows >= 6 ? [footerText] : []; }
      else if (heading) heading = false;
      else if (searchGap) searchGap = false;
      else if (search) search = false;
      else break;
    }
    const output: string[] = [];
    if (framed) output.push(border);
    if (heading) output.push("Enabled tools");
    if (search) output.push(...this.search.render(columns));
    if (searchGap) output.push("");

    const filtered = this.filtered();
    const capacity = Math.max(1, rows - output.length - footer.length);
    const noMatches = filtered.length === 0;
    if (noMatches && capacity > 0) output.push(this.theme.fg("muted", clip("No matching tools", columns)));
    const available = Math.max(0, capacity - (noMatches ? 1 : 0));
    if (noMatches) return [...output, ...footer].slice(0, rows);

    const reserveCounter = filtered.length > 0 && available >= 2;
    const visualBudget = Math.min(10, Math.max(1, available - Number(reserveCounter)));
    const showGroupHeadings = visualBudget > 1;
    let start = Math.max(0, Math.min(this.cursor - Math.floor(visualBudget / 2), filtered.length - 1));
    let end = start + 1;
    if (showGroupHeadings) {
      let bestCount = 0;
      let bestBalance = Number.POSITIVE_INFINITY;
      for (let candidateStart = Math.max(0, this.cursor - visualBudget + 1); candidateStart <= this.cursor; candidateStart++) {
        let groupRows = 1;
        for (let index = candidateStart + 1; index <= this.cursor; index++) {
          if (filtered[index - 1]?.source !== filtered[index]?.source) groupRows++;
        }
        for (let candidateEnd = this.cursor + 1; candidateEnd <= filtered.length; candidateEnd++) {
          if (candidateEnd > this.cursor + 1 && filtered[candidateEnd - 2]?.source !== filtered[candidateEnd - 1]?.source) groupRows++;
          const count = candidateEnd - candidateStart;
          const rowsUsed = count + groupRows;
          if (rowsUsed > visualBudget) break;
          const balance = Math.abs((candidateStart + candidateEnd - 1) / 2 - this.cursor);
          if (count > bestCount || (count === bestCount && balance < bestBalance)) {
            start = candidateStart;
            end = candidateEnd;
            bestCount = count;
            bestBalance = balance;
          }
        }
      }
    }
    this.offset = start;
    const listRows: string[] = [];
    for (let index = start; index < end; index++) {
      const option = filtered[index];
      if (!option) continue;
      const startsGroup = index === start || filtered[index - 1]?.source !== option.source;
      if (showGroupHeadings && startsGroup) listRows.push(this.theme.fg("muted", clip(option.source, columns)));
      const description = descriptionExcerpt(option.description);
      const distinctDescription = !option.builtIn && option.id.startsWith("mcp__") && description === option.name ? "" : description;
      const extras = [
        option.qualifier ? `[${option.qualifier}]` : "",
        option.builtIn ? (option.detail ? `[${option.detail}]` : "") : `[${option.source}]`,
        option.builtIn ? description : option.detail ? `[${option.detail}]` : "",
        option.builtIn ? "" : distinctDescription,
      ].filter(Boolean).join(" ");
      listRows.push(renderChoice(this.theme, columns, index === this.cursor, !option.displayOnly && this.selected.has(option.id), option.name, extras ? ` ${extras}` : ""));
    }
    output.push(...listRows);
    output.push(...Array.from({ length: Math.max(0, visualBudget - listRows.length) }, () => ""));
    if (reserveCounter) {
      const visibleTools = end - start;
      output.push(filtered.length > visibleTools
        ? this.theme.fg("muted", `(${this.cursor + 1}/${filtered.length})`) : "");
    }
    return [...output, ...footer].slice(0, rows);
  }
}

async function chooseTools(ctx: ExtensionContext, snapshot: ProfilePickerSnapshot, selected: readonly string[], signal: AbortSignal,
  tools: readonly ToolCapability[] = snapshot.tools): Promise<readonly string[] | undefined> {
  if (signal.aborted) return undefined;
  return ctx.ui.custom<readonly string[] | undefined>((tui, theme, keys, done) => {
    const typedDone = (value: readonly string[] | undefined): void => done(value);
    return componentWithAbort<readonly string[]>(signal, typedDone,
      (finish) => new ToolToggleScreen({ tui, theme, keys, tools, selected,
        ineligibleToolIds: snapshot.ineligibleToolIds, ineligibleToolNames: snapshot.ineligibleToolNames,
        hiddenToolIds: snapshot.hiddenToolIds, externalToolIds: snapshot.externalToolIds, builtInToolIds: snapshot.builtInToolIds,
        ...(snapshot.toolGroups ? { toolGroups: snapshot.toolGroups } : {}),
        ...(snapshot.toolNames ? { toolNames: snapshot.toolNames } : {}),
        ...(snapshot.toolSources ? { toolSources: snapshot.toolSources } : {}),
        ...(snapshot.toolDescriptions ? { toolDescriptions: snapshot.toolDescriptions } : {}),
        ...(snapshot.toolUnavailableReasons ? { toolUnavailableReasons: snapshot.toolUnavailableReasons } : {}), finish }));
  }, {
    blocked: { kind: "question", message: "Choose enabled tools" },
  });
}

async function chooseEffect(ctx: ExtensionContext, title: string, current: string, signal: AbortSignal): Promise<"allow" | "prompt" | "deny" | undefined> {
  const result = await selectMenu(ctx, title, EFFECTS.map((value) => value === current ? `${value} (current)` : value), { signal });
  if (result === undefined) return undefined;
  return EFFECTS.find((value) => result === value || result === `${value} (current)`);
}

async function editRules(ctx: ExtensionContext, title: string, initial: readonly RootRule[], rootIds: readonly RootId[], signal: AbortSignal): Promise<readonly RootRule[] | undefined> {
  const rules = [...initial];
  const roots = [...new Set(rootIds)].sort();
  while (!signal.aborted) {
    const entries = rules.map((rule, index) => `${index + 1}. ${safeText(rule.rootId)}:${rule.relativePrefix ? safeText(rule.relativePrefix) : "(root)"} — ${rule.effect}`);
    const choices = [...entries, "Add rule", "Done"];
    const selected = await selectMenu(ctx, `${title}\n${entries.length ? entries.join("\n") : "No rules"}`, choices, { signal });
    if (selected === undefined) return undefined;
    if (selected === "Done") return rules;
    if (selected === "Add rule") {
      if (!roots.length) continue;
      const root = await selectMenu(ctx, "Workspace root", roots.map(safeText), { signal });
      if (root === undefined) return undefined;
      const rootId = roots.find((candidate) => safeText(candidate) === root);
      if (!rootId) continue;
      const prefix = await ctx.ui.input("Relative prefix (blank means root)", "", { signal });
      if (prefix === undefined) return undefined;
      const effect = await chooseEffect(ctx, "Rule effect", "allow", signal);
      if (effect === undefined) return undefined;
      rules.push({ rootId, relativePrefix: prefix, effect });
      continue;
    }
    const index = entries.indexOf(selected);
    if (index < 0 || !rules[index]) continue;
    const rule = rules[index]!;
    const action = await selectMenu(ctx, `Rule ${index + 1}`, ["Edit", "Remove", "Back"], { signal });
    if (action === undefined) return undefined;
    if (action === "Back") continue;
    if (action === "Remove") { rules.splice(index, 1); continue; }
    const root = await selectMenu(ctx, "Workspace root", roots.map(safeText), { signal });
    if (root === undefined) return undefined;
    const rootId = roots.find((candidate) => safeText(candidate) === root);
    if (!rootId) continue;
    const prefix = await ctx.ui.input("Relative prefix (blank means root)", rule.relativePrefix, { signal });
    if (prefix === undefined) return undefined;
    const effect = await chooseEffect(ctx, "Rule effect", rule.effect, signal);
    if (effect === undefined) return undefined;
    rules[index] = { rootId, relativePrefix: prefix, effect };
  }
  return undefined;
}

async function editDraft(ctx: ExtensionContext, snapshot: ProfilePickerSnapshot, source: ToolProfile | undefined, signal: AbortSignal): Promise<ProfileDraft | undefined> {
  const name = await ctx.ui.input("Profile name", source ? safeText(source.name) : "New profile", { signal });
  if (name === undefined) return undefined;
  const tools = await chooseTools(ctx, snapshot, source?.tools ?? [], signal);
  if (tools === undefined) return undefined;
  let read = [...(source?.read ?? snapshot.profiles.find((profile) => profile.id === "minimal")?.read ?? [])];
  let write = [...(source?.write ?? [])];
  let command: "allow" | "prompt" | "deny" = source?.command ?? "deny";
  let commandNetwork: "off" | "approved" = source?.commandNetwork ?? "off";

  while (!signal.aborted) {
    const choices = [
      "Edit read rules", "Edit write rules", `Commands: ${command}`,
      ...(command === "deny" ? [] : [`Command network: ${commandNetwork}`]), "Save", "Cancel",
    ];
    const action = await selectMenu(ctx, "Profile permissions", choices, { signal });
    if (action === undefined || action === "Cancel") return undefined;
    if (action === "Edit read rules") {
      const next = await editRules(ctx, "Read rules", read, snapshot.rootIds, signal);
      if (next === undefined) return undefined;
      read = [...next];
    } else if (action === "Edit write rules") {
      const next = await editRules(ctx, "Write rules", write, snapshot.rootIds, signal);
      if (next === undefined) return undefined;
      write = [...next];
    } else if (action.startsWith("Commands:")) {
      const next = await chooseEffect(ctx, "Command permission", command, signal);
      if (next === undefined) return undefined;
      command = next;
      if (command === "deny") commandNetwork = "off";
    } else if (action.startsWith("Command network:")) {
      const next = await selectMenu(ctx, "Command network", ["off", "approved"], { signal });
      if (next === undefined) return undefined;
      if (next === "off" || next === "approved") commandNetwork = next;
    } else if (action === "Save") {
      return { name, tools, read, write, command, commandNetwork };
    }
  }
  return undefined;
}

class ProfilePickerScreen {
  readonly capturesViewportInput = true;
  private readonly search = new Input();
  private snapshot: ProfilePickerSnapshot;
  private focusKey: string | undefined;
  private busy = false;
  private closed = false;
  private message: string | undefined;
  private readonly ctx: ExtensionContext;
  private readonly port: PickerPort;
  private readonly signal: AbortSignal;
  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly finish: (value: ProfilePickerResult | undefined) => void;
  private readonly onAbort: () => void;

  constructor(options: {
    ctx: ExtensionContext; port: PickerPort; snapshot: ProfilePickerSnapshot;
    signal: AbortSignal; tui: TUI; theme: Theme; finish: (value: ProfilePickerResult | undefined) => void;
  }) {
    this.ctx = options.ctx;
    this.port = options.port;
    this.snapshot = options.snapshot;
    this.signal = options.signal;
    this.tui = options.tui;
    this.theme = options.theme;
    this.finish = options.finish;
    this.onAbort = () => this.close("leave");
    this.signal.addEventListener("abort", this.onAbort, { once: true });
    if (this.signal.aborted) queueMicrotask(this.onAbort);
    this.ensureFocus();
  }

  private close(result: ProfilePickerResult): void {
    if (this.closed) return;
    this.closed = true;
    this.signal.removeEventListener("abort", this.onAbort);
    this.finish(result);
  }

  get focused(): boolean { return this.search.focused; }
  set focused(value: boolean) { this.search.focused = value; }

  private rows(): Row[] {
    const query = this.search.getValue().trim().toLowerCase();
    const profiles = orderProfiles(this.snapshot.profiles);
    const matching = query ? profiles.filter((profile) =>
      profile.name.toLowerCase().includes(query) || profile.id.toLowerCase().includes(query)) : profiles;
    const rows: Row[] = matching.map((profile) => ({ kind: "profile", key: `profile:${profile.id}`, profile }));
    if (query || "notice" in this.port) return rows;
    const hasCustom = profiles.some((profile) => !["write", "ask", "minimal"].includes(profile.id));
    for (const action of ACTIONS) {
      const enabled = action === "edit" ? profiles.length > 0 : action !== "delete" || hasCustom;
      const suffix = !enabled ? " (no custom profiles)" : "";
      rows.push({ kind: "action", key: `action:${action}`, action, label: `${action[0]!.toUpperCase()}${action.slice(1)}${suffix}`, enabled });
    }
    return rows;
  }

  private ensureFocus(): void {
    const rows = this.rows();
    if (!rows.some((row) => row.key === this.focusKey)) {
      this.focusKey = (rows.find((row) => row.key === `profile:${this.snapshot.queuedId}`)
        ?? rows.find((row) => row.key === `profile:${this.snapshot.activeId}`)
        ?? rows[0])?.key;
    }
  }

  private async refresh(): Promise<void> {
    const snapshot = await this.port.snapshot();
    this.snapshot = snapshot;
    this.ensureFocus();
  }

  private async run(row: Row): Promise<void> {
    if (this.busy || this.closed || this.signal.aborted) return;
    this.busy = true;
    this.message = undefined;
    this.tui.requestRender();
    try {
      if (row.kind === "profile") {
        await this.port.select(row.profile.id);
        this.close("continue");
        return;
      }
      if ("notice" in this.port) return;
      if (!row.enabled) {
        this.message = "Built-in profiles cannot be deleted.";
        return;
      }
      if (row.action === "create") {
        const draft = await editDraft(this.ctx, this.snapshot, undefined, this.signal);
        if (draft) {
          const created = await this.port.create(draft);
          this.message = `Created ${safeText(created.name)}. It was not selected.`;
          await this.refresh();
        }
      } else if (row.action === "duplicate") {
        const source = await chooseProfile(this.ctx, "Duplicate which profile?", this.snapshot.profiles, this.signal);
        if (source) {
          const name = await this.ctx.ui.input("Duplicate profile name", `${safeText(source.name)} copy`, { signal: this.signal });
          if (name !== undefined) {
            const copy = await this.port.duplicate(source, name);
            this.message = `Created ${safeText(copy.name)}. It was not selected.`;
            await this.refresh();
          }
        }
      } else if (row.action === "edit") {
        const target = await chooseProfile(this.ctx, "Edit which profile?", this.snapshot.profiles, this.signal);
        if (target) {
          let draft: ProfileDraft | undefined;
          if (["write", "ask", "minimal"].includes(target.id)) {
            const tools = await chooseTools(this.ctx, this.snapshot, target.tools, this.signal);
            if (tools !== undefined) {
              draft = { name: target.name, tools, read: target.read, write: target.write,
                command: target.command, commandNetwork: target.commandNetwork };
            }
          } else draft = await editDraft(this.ctx, this.snapshot, target, this.signal);
          if (draft) {
            const edited = await this.port.edit(target, draft);
            await this.refresh();
            if (this.snapshot.queuedId === edited.id) {
              this.message = `Updated ${safeText(edited.name)}. The queued choice will use the updated definition on the next run.`;
            } else if (this.snapshot.activeId === edited.id && this.snapshot.queuedId) {
              const queued = this.snapshot.profiles.find((profile) => profile.id === this.snapshot.queuedId);
              const queuedName = queued
                ? profileLabels(this.snapshot.profiles).get(queued.id) ?? safeText(queued.name)
                : `unavailable [${safeText(this.snapshot.queuedId)}]`;
              this.message = `Saved ${safeText(edited.name)}. ${queuedName} is still queued for the next run.`;
            } else if (this.snapshot.activeId === edited.id) {
              this.message = `Saved ${safeText(edited.name)}.`;
            } else this.message = `Saved ${safeText(edited.name)}. It was not selected.`;
          }
        }
      } else if (row.action === "delete") {
        const customs = this.snapshot.profiles.filter((profile) => !["write", "ask", "minimal"].includes(profile.id));
        const selected = await chooseProfile(this.ctx, "Delete which custom profile?", customs, this.signal);
        if (selected) {
          await this.refresh();
          const target = this.snapshot.profiles.find((profile) => profile.id === selected.id);
          if (!target) throw new Error("That profile was removed before confirmation; reload the catalog.");
          const displayName = profileLabels(this.snapshot.profiles).get(target.id) ?? safeText(target.name);
          const effects: string[] = [];
          if (this.snapshot.activeId === target.id) effects.push("It is active in this chat. The running response keeps its current policy; a replacement is required before the next run.");
          if (this.snapshot.queuedId === target.id) effects.push("It is queued for this chat; a replacement is required before the next run.");
          if (this.snapshot.rememberedId === target.id) effects.push("It is the project default; new chats will use Ask with a notice while that choice is missing.");
          if (!effects.length) effects.push("No active, queued, or remembered reference is known.");
          effects.push("Other chats are not switched and no replacement is activated.");
          const confirmed = await confirmMenu(this.ctx, `Delete ${displayName}?`, effects.join("\n"), { signal: this.signal });
          if (confirmed) {
            const deleted = await this.port.delete(target);
            this.message = `Deleted ${displayName}. No replacement was selected.`;
            await this.refresh();
          }
        }
      }
    } catch (error) {
      this.message = safeText(error instanceof Error ? error.message : String(error));
      try { await this.refresh(); } catch { /* Keep the last valid picker snapshot visible. */ }
    } finally {
      this.busy = false;
      this.tui.requestRender();
    }
  }

  invalidate(): void { this.tui.requestRender(); }
  dispose(): void { this.signal.removeEventListener("abort", this.onAbort); }

  handleInput(data: string): void {
    if (this.closed || this.busy) return;
    if (matchesKey(data, "escape")) { this.close("leave"); return; }
    const up = matchesKey(data, "up");
    const down = matchesKey(data, "down");
    // Use physical keys here so printable select bindings do not consume search text.
    const enter = data !== "\n" && matchesKey(data, "enter");
    if (up || down || enter) {
      const rows = this.rows();
      const index = rows.findIndex((row) => row.key === this.focusKey);
      if (enter) {
        const row = rows[index];
        if (row) void this.run(row);
        return;
      }
      if (rows.length) this.focusKey = rows[(index + (up ? -1 : 1) + rows.length) % rows.length]?.key;
      this.message = undefined;
    } else {
      const before = this.search.getValue();
      // Pi delivers bracketed paste as one event; keep pasted controls out of the rendered field.
      if (data.startsWith("\x1b[200~")) {
        if (!data.endsWith("\x1b[201~")) return;
        const text = data.slice(6, -6).replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, (char) => /\s/u.test(char) ? " " : "");
        data = `\x1b[200~${text}\x1b[201~`;
      }
      this.search.handleInput(data);
      if (this.search.getValue() !== before) {
        this.ensureFocus();
        this.message = undefined;
      }
    }
    this.tui.requestRender();
  }

  render(width: number): string[] {
    const columns = Math.max(1, Math.min(width, this.tui.terminal.columns));
    const rowsCount = Math.max(1, this.tui.terminal.rows);
    const { profiles, activeId, queuedId } = this.snapshot;
    const labels = profileLabels(profiles);
    const callableTools = new Set(this.snapshot.tools.filter((tool) => tool.exposure !== "indirect").map((tool) => tool.id));
    const status = this.busy ? "Working…" : this.message;
    const framed = rowsCount >= (status ? 7 : 6);
    const border = framed ? this.theme.fg("border", "─".repeat(columns)) : undefined;
    const output: string[] = border ? [border] : [];
    if (rowsCount >= (status ? 8 : 7)) output.push(clip("Tool profiles", columns));
    if (rowsCount >= 2) output.push(...this.search.render(columns), "");

    const footer = border ? ["", this.theme.fg("dim", clip("Enter to select · Esc to cancel · ↑↓ navigate", columns)), border] : [];
    let capacity = rowsCount - output.length - footer.length;
    if (status && capacity > 1) {
      footer.unshift(clip(status, columns));
      capacity--;
    }
    const unavailable: string[] = [];
    if (!labels.has(activeId)) unavailable.push(`Active profile unavailable [${safeText(activeId)}]`);
    if (queuedId && !labels.has(queuedId)) unavailable.push(`Queued profile unavailable [${safeText(queuedId)}]`);
    if ("notice" in this.port && capacity > 2) {
      footer.unshift(this.theme.fg("muted", clip(this.port.notice, columns)));
      capacity--;
    }
    if (unavailable.length && capacity > 1) {
      output.push(clip(unavailable.join(" · "), columns));
      capacity--;
    }

    const rows = this.rows();
    const cursor = rows.findIndex((row) => row.key === this.focusKey);
    let visible = Math.max(1, Math.min(10, capacity));
    visible = Math.min(rows.length, visible);
    if (rows.length > visible && capacity > 1) visible = Math.max(1, visible - 1);
    const offset = Math.max(0, Math.min(cursor - Math.floor(visible / 2), rows.length - visible));
    if (!rows.length) output.push(this.theme.fg("muted", clip("No matching profiles", columns)));
    for (const [index, row] of rows.slice(offset, offset + visible).entries()) {
      const focused = offset + index === cursor;
      if (row.kind === "profile") {
        const queued = row.profile.id === queuedId ? " [queued]" : "";
        const description = "notice" in this.port ? this.port.describe(row.profile, this.snapshot)
          : profileDescription(row.profile, callableTools, this.snapshot.tools, this.snapshot.hiddenToolIds, this.snapshot.externalToolIds);
        output.push(renderChoice(this.theme, columns, focused, row.profile.id === activeId,
          labels.get(row.profile.id)!, `${queued} — ${description}`));
      } else output.push(renderChoice(this.theme, columns, focused, false, `${row.enabled ? "" : "(disabled) "}${row.label}`));
    }
    if (rows.length > visible && output.length + footer.length < rowsCount) output.push(this.theme.fg("muted", `(${cursor + 1}/${rows.length})`));
    return output.concat(footer).slice(0, rowsCount);
  }
}

/** Open the terminal profile picker. CRUD stays in the catalog; selection belongs to the supplied boundary port. */
export async function showProfilePicker(ctx: ExtensionContext, port: PickerPort, signal: AbortSignal): Promise<ProfilePickerResult> {
  if (!ctx.hasUI || ctx.mode !== "tui" || signal.aborted) return "leave";
  const snapshot = await port.snapshot();
  if (signal.aborted) return "leave";
  const result = await ctx.ui.custom<ProfilePickerResult | undefined>((tui, theme, _keys, done) => {
    const typedDone = (value: ProfilePickerResult | undefined): void => done(value);
    return componentWithAbort<ProfilePickerResult>(signal, typedDone,
      (finish) => new ProfilePickerScreen({ ctx, port, snapshot, signal, tui, theme, finish }));
  }, {
    blocked: { kind: "question", message: "Tool profiles" },
  });
  return result ?? "leave";
}
