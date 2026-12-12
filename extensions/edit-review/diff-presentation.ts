import type { FileVersion, ProposedChange, TextHunk } from "../../core/workspace/index.ts";

export interface DisplayHunk {
  readonly ids: readonly string[];
  readonly header: string;
  readonly lines: readonly string[];
}

export interface WordSegment { readonly text: string; readonly changed: boolean }

const isChange = (line: string | undefined): boolean => line !== undefined && (line.startsWith("+") || line.startsWith("-"));

function reasonablePair(old: string, next: string): boolean {
  const tokens = (line: string): string[] => line.match(/[\p{L}\p{N}_$]+|[^\s]/gu) ?? [];
  const before = tokens(old), after = tokens(next);
  if (!before.length || !after.length) return false;
  const afterSet = new Set(after);
  const common = new Set(before.filter((token) => afterSet.has(token))).size;
  return common / Math.max(before.length, after.length) >= 0.3;
}

/**
 * Pair straightforward replacement runs and mark changed word spans without altering source whitespace.
 * Computes every line of a hunk in one pass: each +/- run is analysed once (linear in run size).
 */
export function wordSegmentsForHunk(lines: readonly string[]): readonly (readonly WordSegment[])[] {
  const result: (readonly WordSegment[])[] = lines.map((line) => [{ text: line, changed: false }]);
  let start = 0;
  while (start < lines.length) {
    if (!isChange(lines[start])) { start++; continue; }
    let end = start + 1;
    while (end < lines.length && isChange(lines[end])) end++;
    const oldIdx: number[] = [], nextIdx: number[] = [];
    for (let i = start; i < end; i++) (lines[i]![0] === "-" ? oldIdx : nextIdx).push(i);
    const old = oldIdx.map((i) => lines[i]!.slice(1)), next = nextIdx.map((i) => lines[i]!.slice(1));
    const paired = old.length > 0 && old.length === next.length &&
      (old.length === 1 || old.every((line, i) => reasonablePair(line, next[i]!)));
    if (paired) {
      for (let p = 0; p < old.length; p++) {
        result[oldIdx[p]!] = segmentsFor(lines[oldIdx[p]!]!, next[p]!);
        result[nextIdx[p]!] = segmentsFor(lines[nextIdx[p]!]!, old[p]!);
      }
    }
    start = end;
  }
  return result;
}

export function wordSegments(lines: readonly string[], index: number): readonly WordSegment[] {
  return wordSegmentsForHunk(lines)[index] ?? [{ text: "", changed: false }];
}

function segmentsFor(line: string, other: string): readonly WordSegment[] {
  const current = line.slice(1);
  const words = (text: string) => text.match(/\s+|[^\s]+/g) ?? [];
  const a = words(current), b = words(other);
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  const segments: WordSegment[] = [{ text: line[0]!, changed: false }];
  for (let i = 0; i < a.length; i++) segments.push({ text: a[i]!, changed: i >= prefix && i < a.length - suffix && !/\s+$/.test(a[i]!) });
  return segments;
}

// Git's C-quoted paths use octal escapes for non-ASCII UTF-8 bytes.
const escapes: Readonly<Record<number, string>> = { 7: "a", 8: "b", 9: "t", 10: "n", 11: "v", 12: "f", 13: "r", 34: '"', 92: "\\" };
function quotePath(path: string, force = false): string {
  if (!force && !/[^\x20-\x7e]|["\\]/u.test(path)) return path;
  return '"' + Array.from(Buffer.from(path), (byte) => escapes[byte] ? `\\${escapes[byte]}` :
    byte < 32 || byte >= 127 ? `\\${byte.toString(8).padStart(3, "0")}` : String.fromCharCode(byte)).join("") + '"';
}

function fileHeader(path: string): string {
  return path.includes(" ") && !path.startsWith('"') ? `${path}\t` : path;
}

const mode = (version: Exclude<FileVersion, { kind: "absent" }>): string =>
  (version.kind === "symlink" ? 0o120000 : 0o100000 | version.mode).toString(8).padStart(6, "0");
const range = (start: number, count: number): string => count === 1 ? `${start + 1}` : `${start + (count ? 1 : 0)},${count}`;
const header = (old: number, oldCount: number, next: number, newCount: number): string =>
  `@@ -${range(old, oldCount)} +${range(next, newCount)} @@`;

export function selectionHunkHeader(hunk: TextHunk): string {
  return header(hunk.oldStart - 1, hunk.oldLines, hunk.newStart - 1, hunk.newLines);
}

interface LineNumbers { readonly old?: number; readonly new?: number }

export function presentHunk(change: ProposedChange, hunk: TextHunk): DisplayHunk & { readonly numbers: readonly LineNumbers[] } {
  const context = change.displayContext?.find((entry) => entry.hunkId === hunk.id);
  const patch = hunk.patch.split("\n");
  if (patch[0]?.startsWith("@@ ")) patch.shift();
  if (patch.at(-1) === "") patch.pop();
  const leading = context?.leading ?? [];
  const lines = [...contextLines(leading), ...patch, ...contextLines(context?.trailing ?? [])];
  // Broker starts are one-based insertion positions even when that side has zero lines.
  let old = hunk.oldStart - leading.length;
  let next = hunk.newStart - leading.length;
  const numbers = lines.map((line): LineNumbers => {
    switch (line[0]) {
      case "-": return { old: old++ };
      case "+": return { new: next++ };
      case " ": return { old: old++, new: next++ };
      default: return {};
    }
  });
  return { ids: [hunk.id], header: selectionHunkHeader(hunk), lines, numbers };
}

function contextLines(source: readonly string[]): string[] {
  return source.flatMap((line) => line.endsWith("\n") ? [` ${line.slice(0, -1)}`] : [` ${line}`, "\\ No newline at end of file"]);
}

function displayHunks(change: ProposedChange): DisplayHunk[] {
  const context = new Map(change.displayContext?.map((entry) => [entry.hunkId, entry]));
  const result: DisplayHunk[] = [];
  let group: { ids: string[]; lines: string[]; old: number; next: number; oldEnd: number; newEnd: number; trailing: readonly string[] } | undefined;
  const flush = (): void => {
    if (!group) return;
    const { ids, lines, old, next, oldEnd, newEnd, trailing } = group;
    lines.push(...contextLines(trailing));
    result.push({ ids, header: header(old, oldEnd - old + trailing.length, next, newEnd - next + trailing.length), lines });
  };
  for (const hunk of change.hunks) {
    const { leading = [], trailing = [] } = context.get(hunk.id) ?? {};
    const old = hunk.oldStart - 1;
    const next = hunk.newStart - 1;
    const gap = group ? old - group.oldEnd : -1;
    if (group && gap >= 0 && next - group.newEnd === gap && gap <= group.trailing.length + leading.length) {
      group.lines.push(...contextLines([...group.trailing, ...leading.slice(group.trailing.length + leading.length - gap)]));
    } else {
      flush();
      group = { ids: [], lines: contextLines(leading), old: old - leading.length, next: next - leading.length, oldEnd: old, newEnd: next, trailing };
    }
    group.ids.push(hunk.id);
    const lines = hunk.patch.split("\n");
    if (lines[0]?.startsWith("@@ ")) lines.shift();
    if (lines.at(-1) === "") lines.pop();
    for (const line of lines) group.lines.push(line);
    group.oldEnd = old + hunk.oldLines;
    group.newEnd = next + hunk.newLines;
    group.trailing = trailing;
  }
  flush();
  return result;
}

export function presentDiff(change: ProposedChange): { headers: string[]; hunks: DisplayHunk[] } {
  const before = change.before.find(({ version }) => version.kind !== "absent");
  const after = change.after.find(({ version }) => version.kind !== "absent");
  const oldPath = (before ?? after)?.file.path;
  const newPath = (after ?? before)?.file.path;
  if (oldPath === undefined || newPath === undefined) return { headers: [], hunks: [] };
  const a = quotePath(`a/${oldPath}`);
  const b = quotePath(`b/${newPath}`);
  // Git leaves ordinary spaces bare here and uses a trailing tab in ---/+++.
  // Quote both names if a path contains a second apparent ` b/` separator.
  const ambiguous = oldPath.includes(" b/") || newPath.includes(" b/");
  const headers = [`diff --git ${ambiguous ? quotePath(`a/${oldPath}`, true) : a} ${ambiguous ? quotePath(`b/${newPath}`, true) : b}`];
  const oldVersion = before?.version;
  const newVersion = after?.version;
  const oldMode = oldVersion && oldVersion.kind !== "absent" ? mode(oldVersion) : undefined;
  const newMode = newVersion && newVersion.kind !== "absent" ? mode(newVersion) : undefined;
  if (!oldMode && newMode) headers.push(`new file mode ${newMode}`);
  else if (oldMode && !newMode) headers.push(`deleted file mode ${oldMode}`);
  else if (oldMode !== newMode) headers.push(`old mode ${oldMode}`, `new mode ${newMode}`);
  if (change.kind === "rename") {
    if (oldVersion && oldVersion.kind !== "absent" && newVersion && newVersion.kind !== "absent" && oldVersion.sha256 === newVersion.sha256) {
      headers.push("similarity index 100%");
    }
    headers.push(`rename from ${quotePath(oldPath)}`, `rename to ${quotePath(newPath)}`);
    return { headers, hunks: [] };
  }
  const from = before ? a : "/dev/null";
  const to = after ? b : "/dev/null";
  if (change.binary) {
    if (!oldVersion || !newVersion || oldVersion.kind === "absent" || newVersion.kind === "absent" || oldVersion.sha256 !== newVersion.sha256) {
      headers.push(`Binary files ${from} and ${to} differ`);
    }
    return { headers, hunks: [] };
  }
  const hunks = displayHunks(change);
  if (hunks.length) headers.push(`--- ${fileHeader(from)}`, `+++ ${fileHeader(to)}`);
  return { headers, hunks };
}

export function unifiedDiff(changes: readonly ProposedChange[]): string {
  return changes.map((change) => {
    const { headers, hunks } = presentDiff(change);
    return [...headers, ...hunks.flatMap(({ header, lines }) => [header, ...lines])].join("\n");
  }).filter(Boolean).map((section) => `${section}\n`).join("");
}
