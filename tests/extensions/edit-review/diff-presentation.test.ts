import assert from "node:assert/strict";
import test from "node:test";
import { wordSegments, wordSegmentsForHunk } from "../../../extensions/edit-review/diff-presentation.ts";
import type { WordSegment } from "../../../extensions/edit-review/diff-presentation.ts";

/** Verbatim copy of the previous per-line (quadratic) implementation, used as the reference oracle. */
function legacyWordSegments(lines: readonly string[], index: number): readonly WordSegment[] {
  const reasonablePair = (old: string, next: string): boolean => {
    const tokens = (line: string): string[] => line.match(/[\p{L}\p{N}_$]+|[^\s]/gu) ?? [];
    const before = tokens(old), after = tokens(next);
    if (!before.length || !after.length) return false;
    const common = new Set(before.filter((token) => after.includes(token))).size;
    return common / Math.max(before.length, after.length) >= 0.3;
  };
  const replacementRun = (idx: number): { old: string[]; next: string[]; pair: number } | undefined => {
    let start = idx, end = idx + 1;
    while (start > 0 && /^[+-]/.test(lines[start - 1]!)) start--;
    while (end < lines.length && /^[+-]/.test(lines[end]!)) end++;
    const run = lines.slice(start, end);
    const old = run.filter((line) => line.startsWith("-")).map((line) => line.slice(1));
    const next = run.filter((line) => line.startsWith("+")).map((line) => line.slice(1));
    if (!old.length || old.length !== next.length) return undefined;
    const sign = lines[idx]![0];
    const pair = run.slice(0, idx - start).filter((line) => line[0] === sign).length;
    if (old.length > 1 && old.some((line, i) => !reasonablePair(line, next[i]!))) return undefined;
    return { old, next, pair };
  };
  const line = lines[index] ?? "";
  if (!line.startsWith("+") && !line.startsWith("-")) return [{ text: line, changed: false }];
  const run = replacementRun(index);
  if (!run) return [{ text: line, changed: false }];
  const other = line[0] === "-" ? run.next[run.pair]! : run.old[run.pair]!;
  const words = (text: string) => text.match(/\s+|[^\s]+/g) ?? [];
  const a = words(line.slice(1)), b = words(other);
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  const segments: WordSegment[] = [{ text: line[0]!, changed: false }];
  for (let i = 0; i < a.length; i++) segments.push({ text: a[i]!, changed: i >= prefix && i < a.length - suffix && !/\s+$/.test(a[i]!) });
  return segments;
}

const hunks: readonly (readonly string[])[] = [
  [" ctx", "-const a = 1;", "+const a = 2;", " tail"],
  ["-foo bar", "-baz qux", "+foo BAR", "+baz QUX", " ctx", "-x", "+y"],
  ["-alpha beta", "-gamma", "+totally unrelated", "+gamma"], // unreasonable pair => unmarked
  ["-one", "-two", "+one"], // unequal counts
  ["+only added", "+lines"],
  ["-only removed"],
  ["-a  b\t c", "+a  B\t c", "\\ No newline at end of file", "-", "+"],
  ["+x = 1", "-x = 2"], // + before -
  ["-a", "+b", "-c", "+d"], // interleaved run
  [],
  [" ", ""],
];

test("wordSegmentsForHunk matches the legacy per-line implementation", () => {
  for (const lines of hunks) {
    const all = wordSegmentsForHunk(lines);
    assert.equal(all.length, lines.length);
    for (let i = 0; i < lines.length; i++) {
      const expected = legacyWordSegments(lines, i);
      assert.deepEqual(all[i], expected, `hunk ${JSON.stringify(lines)} line ${i}`);
      assert.deepEqual(wordSegments(lines, i), expected);
    }
  }
});

test("wordSegmentsForHunk handles a 1000->1000 replacement block in bounded time", () => {
  const n = 1000;
  const old = Array.from({ length: n }, (_, i) => `-  const value${i} = compute(${i}, alpha, beta);`);
  const next = Array.from({ length: n }, (_, i) => `+  const value${i} = compute(${i + 1}, alpha, gamma);`);
  const lines = [" ctx", ...old, ...next, " ctx"];
  // Output equality on a sample of lines (the legacy oracle is quadratic, so only spot-check).
  const all = wordSegmentsForHunk(lines);
  for (const i of [0, 1, 500, n, n + 1, 2 * n, 2 * n + 1]) assert.deepEqual(all[i], legacyWordSegments(lines, i));
  const started = performance.now();
  for (let render = 0; render < 5; render++) wordSegmentsForHunk(lines);
  // Legacy took ~2s for one render; linear version is milliseconds. Generous bound to avoid CI flakiness.
  assert.ok(performance.now() - started < 1500, "five full-hunk segmentations must not be quadratic");
});
