import type { ExtensionAPI, ExtensionContext } from "../../../core/pi/index.ts";
import { card, RESULT_MESSAGE_TYPE, type ResultCard } from "../delivery.ts";
import { native, oneLine, safeText } from "./chat-native.ts";

export const COMPLETION_CARD_TYPE = "subagents.completion.v1";
export interface CompletionCard {
  version: 1; childId: string; runId: string; status: "completed" | "interrupted" | "failed"; label?: string;
  /** Display-only run details; never delivered to the model. */
  toolUses?: number; elapsedMs?: number; summary?: string;
}
export interface CompletionDetails { toolUses?: number; elapsedMs?: number; summary?: string }
const SUMMARY_LIMIT = 160;
const DETAILS_TIMEOUT_MS = 2_000;

export function completionData(value: unknown): CompletionCard | undefined {
  if (!value || typeof value !== "object") return undefined;
  const data = value as Partial<CompletionCard>;
  if (data.version !== 1 || typeof data.childId !== "string" || typeof data.runId !== "string") return undefined;
  if (data.status !== "completed" && data.status !== "interrupted" && data.status !== "failed") return undefined;
  const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const toolUses = count(data.toolUses), elapsedMs = count(data.elapsedMs);
  return { version: 1, childId: data.childId, runId: data.runId, status: data.status, ...(typeof data.label === "string" ? { label: data.label } : {}),
    ...(toolUses === undefined ? {} : { toolUses }), ...(elapsedMs === undefined ? {} : { elapsedMs }),
    ...(typeof data.summary === "string" && data.summary.trim() ? { summary: data.summary } : {}) };
}

function duration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}
function tokenText(n: number): string { return n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k tokens` : `${n} tokens`; }

type Paint = (role: "success" | "error" | "dim" | "muted" | "bold", text: string) => string;
const plain: Paint = (_role, text) => text;
const STATUS_TEXT = { completed: "completed", failed: "failed", stopped: "stopped", "budget-limited": "budget limit" } as const;

/** Lines of one agent's notification (see README: completion notifications). */
export function notificationLines(item: ResultCard, expanded: boolean, paint: Paint = plain): string[] {
  const name = oneLine(item.name) || "subagent";
  const ok = item.status === "completed";
  const lines = [`${paint(ok ? "success" : "error", ok ? "✓" : "✗")} ${paint("bold", name)} ${paint("dim", STATUS_TEXT[item.status])}`];
  const stats = [item.toolUses ? `${item.toolUses} ${item.toolUses === 1 ? "tool use" : "tool uses"}` : "",
    item.tokens ? tokenText(item.tokens) : "", item.durationMs ? duration(item.durationMs) : ""].filter(Boolean);
  if (stats.length) lines.push(paint("dim", `  ${stats.join(" · ")}`));
  const text = safeText(item.resultPreview).trim();
  if (text) {
    if (expanded) for (const line of text.split("\n").slice(0, 30)) lines.push(paint("dim", `    ${line}`));
    else {
      const first = text.split("\n")[0]!.trim();
      lines.push(paint("dim", `  ⎿  ${first.length > 80 ? `${first.slice(0, 79)}…` : first}`));
    }
  }
  lines.push(paint("muted", `  /agents open ${name}`));
  return lines;
}

/** All lines of a (possibly batched) result message: each agent stacked, optional group header. */
export function resultNotificationLines(details: unknown, expanded: boolean, paint: Paint = plain): string[] | undefined {
  const first = card(details);
  if (!first) return undefined;
  const others = typeof details === "object" && details !== null && "others" in details && Array.isArray(details.others)
    ? details.others.flatMap((item: unknown) => card(item) ?? []) : [];
  const all = [first, ...others];
  const lines: string[] = [];
  if (all.length > 1) {
    const tokens = all.reduce((sum, item) => sum + (item.tokens ?? 0), 0);
    lines.push(paint("dim", `${all.length} agents${tokens ? ` · ${tokenText(tokens)}` : ""}`));
  }
  for (const item of all) lines.push(...notificationLines(item, expanded, paint));
  return lines;
}

export function registerResultRenderer(pi: ExtensionAPI): void {
  if (typeof pi.registerMessageRenderer !== "function") return;
  pi.registerMessageRenderer(RESULT_MESSAGE_TYPE, (message, { expanded }, theme) => {
    const paint: Paint = (role, text) => role === "bold" ? theme.bold(text) : theme.fg(role, text);
    const lines = resultNotificationLines(message.details, expanded, paint);
    if (!lines) return undefined;
    return { invalidate() {}, render(width: number) { return lines.map((line) => native.truncateToWidth(line, Math.max(1, width))); } };
  });
}

/** `◆ name finished (background) · N tools · 2m 11s`, then a summary snippet and the open command. */
export function completionLines(card: CompletionCard): string[] {
  const name = card.label ? oneLine(card.label) : "subagent";
  const verb = card.status === "completed" ? "finished" : card.status === "failed" ? "failed" : "stopped";
  const stats = [card.toolUses === undefined ? "" : `${card.toolUses} ${card.toolUses === 1 ? "tool" : "tools"}`,
    card.elapsedMs === undefined ? "" : duration(card.elapsedMs)].filter(Boolean);
  const lines = [`◆ ${name} ${verb} (background)${stats.length ? ` · ${stats.join(" · ")}` : ""}`];
  if (card.summary) {
    const text = oneLine(card.summary).replace(/\s+/g, " ").trim();
    lines.push(`  ${text.length > SUMMARY_LIMIT ? `${text.slice(0, SUMMARY_LIMIT).trimEnd()} …` : text}`);
  }
  lines.push(`  /agents${card.label ? ` open ${name}` : ""}`);
  return lines;
}

export function completionLine(card: CompletionCard): string { return completionLines(card).join("\n"); }

export function registerCompletionRenderer(pi: ExtensionAPI): void {
  if (typeof pi.registerEntryRenderer !== "function") return;
  pi.registerEntryRenderer<CompletionCard>(COMPLETION_CARD_TYPE, (entry, _options, theme) => {
    const card = completionData(entry.data);
    if (!card) return undefined;
    const color = card.status === "completed" ? "success" : card.status === "failed" ? "error" : "warning";
    return { invalidate() {}, render(width: number) {
      return completionLines(card).map((line, index) => {
        const text = native.truncateToWidth(line, Math.max(1, width));
        return index === 0 ? theme.fg(color, text) : theme.fg(index === 1 && card.summary ? "muted" : "dim", text);
      });
    } };
  });
}

/**
 * Persists one status-only card per child run (not delivered to the model). Duplicates are
 * suppressed using the session's existing entries, so resume and replayed events stay idempotent.
 */
export function completionNotifier(pi: ExtensionAPI, ctx: ExtensionContext, signal: AbortSignal, label: (childId: string) => string | undefined,
  details?: (childId: string, runId: string) => Promise<CompletionDetails>,
  qualify?: (childId: string, runId: string) => Promise<boolean>) {
  const key = (childId: string, runId: string) => `${childId}\u0000${runId}`;
  const seen = new Set<string>();
  let queue: Promise<void> = Promise.resolve();
  try {
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type !== "custom" || entry.customType !== COMPLETION_CARD_TYPE) continue;
      const card = completionData(entry.data);
      if (card) seen.add(key(card.childId, card.runId));
    }
  } catch { /* An unreadable baseline only risks a missed card, never a write elsewhere. */ }
  return (event: { childId: string; runId: string; status: CompletionCard["status"] }) => {
    if (signal.aborted) return;
    const id = key(event.childId, event.runId);
    if (seen.has(id)) return;
    seen.add(id);
    const name = label(event.childId);
    const base: CompletionCard = { version: 1, childId: event.childId, runId: event.runId, status: event.status, ...(name ? { label: name } : {}) };
    const append = (card: CompletionCard) => {
      if (signal.aborted) return;
      try { pi.appendEntry(COMPLETION_CARD_TYPE, card); }
      catch { if (ctx.hasUI && typeof ctx.ui.notify === "function") ctx.ui.notify(completionLine(card), event.status === "completed" ? "info" : "warning"); }
    };
    // Verification starts now but is awaited in the queue, preserving settlement order. It is
    // bounded so a never-settling check cannot block later cards; an unverified run gets no card.
    const qualified = qualify ? bounded(qualify(event.childId, event.runId).then(ok => ok === true, () => false), false) : Promise.resolve(true);
    if (!details && !qualify) { append(base); return; }
    // The authorized summary lookup runs only once this card reaches the head of the queue and
    // is verified, so access revoked while waiting is honored. A slow lookup falls back to the
    // summary-free base card instead of holding later cards forever.
    const enrich = (): Promise<CompletionCard> => {
      if (!details || signal.aborted) return Promise.resolve(base);
      let lookup: Promise<CompletionDetails>;
      try { lookup = details(event.childId, event.runId); } catch { return Promise.resolve(base); }
      return bounded(lookup.then(extra => {
        const summary = typeof extra.summary === "string" ? oneLine(extra.summary).slice(0, SUMMARY_LIMIT * 2) : undefined;
        return completionData({ ...base, ...extra, ...(summary ? { summary } : {}) }) ?? base;
      }, () => base), base);
    };
    queue = queue.then(() => qualified).then(async ok => { if (ok) append(await enrich()); }).catch(() => {});
  };
}

function bounded<T>(promise: Promise<T>, fallback: T): Promise<T> {
  return new Promise<T>(resolve => {
    const timer = setTimeout(() => resolve(fallback), DETAILS_TIMEOUT_MS);
    (timer as { unref?(): void }).unref?.();
    promise.then(resolve, () => resolve(fallback)).finally(() => clearTimeout(timer));
  });
}
