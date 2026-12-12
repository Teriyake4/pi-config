import { createHash } from "node:crypto";
import type { HunkDisplayContext, TextHunk } from "./index.ts";
import { WorkspaceConflictError } from "./paths.ts";

export interface LineEdit { readonly start: number; readonly end: number; readonly lines: readonly string[] }
export interface TextChange { readonly hunk: TextHunk; readonly edits: readonly LineEdit[]; readonly displayContext?: HunkDisplayContext }
export const hash = (value: unknown): string => createHash("sha256").update(JSON.stringify(value, (_key, item: unknown) =>
  item !== null && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
    : item,
)).digest("hex");
export const lines = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
export function text(bytes: Uint8Array): string | undefined {
  if (bytes.includes(0)) return undefined;
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); } catch { return undefined; }
}

export function applyExactReplacements(source: string, edits: readonly { oldText: string; newText: string }[]): string {
  const replacements = edits.map(edit => {
    const start = source.indexOf(edit.oldText);
    if (!edit.oldText || start < 0 || source.indexOf(edit.oldText, start + 1) >= 0) throw new WorkspaceConflictError("oldText must match exactly once.");
    return { ...edit, start, end: start + edit.oldText.length };
  }).sort((a, b) => a.start - b.start);
  for (let i = 1; i < replacements.length; i++) if (replacements[i]!.start < replacements[i - 1]!.end) throw new WorkspaceConflictError("Edits overlap.");
  for (const edit of replacements.reverse()) source = source.slice(0, edit.start) + edit.newText + source.slice(edit.end);
  return source;
}

/** Bounded LCS. Very large comparisons conservatively become one whole-file hunk. */
export function lineEdits(before: readonly string[], after: readonly string[]): LineEdit[] {
  if (before.join("") === after.join("")) return [];
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++;
  let endA = before.length;
  let endB = after.length;
  while (endA > prefix && endB > prefix && before[endA - 1] === after[endB - 1]) { endA--; endB--; }
  const n = endA - prefix;
  const m = endB - prefix;
  if ((n + 1) * (m + 1) > 2_000_000) return [{ start: prefix, end: endA, lines: after.slice(prefix, endB) }];
  const width = m + 1;
  const table = new Uint32Array((n + 1) * width);
  for (let a = n - 1; a >= 0; a--) {
    for (let b = m - 1; b >= 0; b--) {
      table[a * width + b] = before[prefix + a] === after[prefix + b]
        ? table[(a + 1) * width + b + 1]! + 1
        : Math.max(table[(a + 1) * width + b]!, table[a * width + b + 1]!);
    }
  }
  const edits: LineEdit[] = [];
  let a = 0;
  let b = 0;
  let pending: { start: number; end: number; lines: string[] } | undefined;
  const flush = (): void => { if (pending) { edits.push(pending); pending = undefined; } };
  while (a < n || b < m) {
    if (a < n && b < m && before[prefix + a] === after[prefix + b]) { flush(); a++; b++; continue; }
    pending ??= { start: prefix + a, end: prefix + a, lines: [] };
    if (b < m && (a === n || table[a * width + b + 1]! > table[(a + 1) * width + b]!)) {
      pending.lines.push(after[prefix + b]!); b++;
    } else { a++; pending.end = prefix + a; }
  }
  flush();
  return edits;
}

export function applyEdits(base: readonly string[], edits: readonly LineEdit[]): string {
  const result = [...base];
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) result.splice(edit.start, edit.end - edit.start, ...edit.lines);
  return result.join("");
}

export function textChanges(before: string, after: string, includeDisplayContext = false): TextChange[] {
  const old = lines(before);
  const edits = lineEdits(old, lines(after));
  // Each contiguous change is independently selectable; patch context remains display-only.
  let offset = 0;
  return edits.map((edit, index) => {
    const newStart = edit.start + offset;
    const patch = `@@ -${edit.start + 1},${edit.end - edit.start} +${newStart + 1},${edit.lines.length} @@\n` +
      old.slice(edit.start, edit.end).map((line) => `-${line}${line.endsWith("\n") ? "" : "\n\\ No newline at end of file\n"}`).join("") +
      edit.lines.map((line) => `+${line}${line.endsWith("\n") ? "" : "\n\\ No newline at end of file\n"}`).join("");
    offset += edit.lines.length - (edit.end - edit.start);
    const id = hash(edit);
    return { hunk: { id, oldStart: edit.start + 1, oldLines: edit.end - edit.start, newStart: newStart + 1, newLines: edit.lines.length, patch }, edits: [edit],
      ...(includeDisplayContext ? { displayContext: {
        hunkId: id,
        leading: old.slice(Math.max(edit.start - 3, edits[index - 1]?.end ?? 0), edit.start),
        trailing: old.slice(edit.end, Math.min(edit.end + 3, edits[index + 1]?.start ?? old.length)),
      } } : {}),
    };
  });
}

function overlaps(a: LineEdit, b: LineEdit): boolean {
  if (a.start === a.end && b.start === b.end) return a.start === b.start;
  if (a.start === a.end) return a.start >= b.start && a.start < b.end;
  if (b.start === b.end) return b.start >= a.start && b.start < a.end;
  return a.start < b.end && b.start < a.end;
}

/** Review deltas must not claim an identical overlapping save as their own. */
export function projectReviewEdit(base: string, desired: string, current: string, selected: readonly LineEdit[]): string {
  if (current === base) return desired;
  if (desired === base) return current;
  const original = lines(base);
  if (applyEdits(original, selected) !== desired) throw new WorkspaceConflictError("The review range no longer maps to the proposed text.");
  const next = lines(current);
  if (base === current) return desired;
  const later = lineEdits(original, next);
  if (selected.some(a => later.some(b => overlaps(a, b)))) throw new WorkspaceConflictError("A later edit overlaps the review change.");
  if (!uniqueLineAlignment(original, next)) throw new WorkspaceConflictError("Cannot safely map the review change across a later edit.");
  return applyEdits(original, [...selected, ...later]);
}

/** Every pair on an optimal alignment must be mandatory, not merely a tie-break choice. */
function uniqueLineAlignment(before: readonly string[], after: readonly string[]): boolean {
  if ((before.length + 1) * (after.length + 1) > 2_000_000) {
    const counts = (input: readonly string[]) => {
      const result = new Map<string, number>();
      for (const line of input) result.set(line, (result.get(line) ?? 0) + 1);
      return result;
    };
    const oldCounts = counts(before); const newCounts = counts(after);
    const unique = (line: string) => oldCounts.get(line) === 1 && newCounts.get(line) === 1;
    // An anchor unique in both files at the end of an identical prefix is mandatory:
    // an alignment skipping it can use at most the preceding prefix length in
    // matches touching that prefix, all on one side of the anchor if they cross it.
    // Matching the entire prefix through the anchor strictly improves that score.
    // The same argument applies in reverse to an identical suffix.
    let start = 0;
    for (let i = 0; i < Math.min(before.length, after.length) && before[i] === after[i]; i++) {
      if (unique(before[i]!)) start = i + 1;
    }
    let tail = 0;
    for (let i = 1; i <= Math.min(before.length, after.length) - start && before[before.length - i] === after[after.length - i]; i++) {
      if (unique(before[before.length - i]!)) tail = i;
    }
    before = before.slice(start, before.length - tail);
    after = after.slice(start, after.length - tail);
  }
  const width = after.length + 1;
  const cells = (before.length + 1) * width;
  if (cells > 2_000_000) return false;
  const suffix = new Uint32Array(cells);
  for (let i = before.length - 1; i >= 0; i--) for (let j = after.length - 1; j >= 0; j--) {
    const k = i * width + j;
    suffix[k] = before[i] === after[j] ? suffix[k + width + 1]! + 1 : Math.max(suffix[k + width]!, suffix[k + 1]!);
  }
  const best = suffix[0]!;
  let pairs = 0;
  let prefix = new Uint32Array(width);
  for (let i = 0; i < before.length; i++) {
    const next = new Uint32Array(width);
    for (let j = 0; j < after.length; j++) {
      if (before[i] === after[j]) {
        if (prefix[j]! + 1 + suffix[(i + 1) * width + j + 1]! === best && ++pairs > best) return false;
        next[j + 1] = prefix[j]! + 1;
      } else next[j + 1] = Math.max(prefix[j + 1]!, next[j]!);
    }
    prefix = next;
  }
  return true;
}

/** Three-way merge of line edits; overlapping nonidentical changes are never guessed. */
export function mergeText(base: string, desired: string, current: string): string {
  if (current === base || desired === current) return desired;
  if (desired === base) return current;
  const original = lines(base);
  const ours = lineEdits(original, lines(desired));
  const theirs = lineEdits(original, lines(current));
  const combined = [...theirs];
  for (const edit of ours) {
    let duplicate = false;
    for (const other of theirs) {
      if (!overlaps(edit, other)) continue;
      if (edit.start === other.start && edit.end === other.end && edit.lines.join("") === other.lines.join("")) duplicate = true;
      else throw new WorkspaceConflictError("Overlapping text edits require conflict resolution.");
    }
    if (!duplicate) combined.push(edit);
  }
  return applyEdits(original, combined);
}
