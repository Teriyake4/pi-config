import assert from "node:assert/strict";
import test from "node:test";
import { applyEdits, lineEdits, lines, mergeText, projectReviewEdit, textChanges } from "../../core/workspace/diff.ts";

test("workspace diff: CRLF, trailing newlines, additions and removals round-trip", () => {
  const samples = ["", "a", "a\n", "a\r\nb\r\n", "same\nlast", "one\nunchanged\nthree\n", "x\nx\ny\n"];
  for (const before of samples) for (const after of samples) {
    assert.equal(applyEdits(lines(before), lineEdits(lines(before), lines(after))), after);
  }
  assert.match(textChanges("old", "new")[0]!.hunk.patch, /No newline/);
});

test("workspace diff: snapshot context is bounded by adjacent edits and leaves hunks identical", () => {
  const before = "zero\none\ntwo\nthree\nold\ngap\nold again\nfinal";
  const after = before.replace("\nold\n", "\nNEW\n").replace("old again", "NEW AGAIN");
  const display = textChanges(before, after, true);
  assert.deepEqual(display.map(({ hunk, edits }) => ({ hunk, edits })), textChanges(before, after));
  assert.deepEqual(display.map(({ displayContext }) => displayContext), [
    { hunkId: display[0]!.hunk.id, leading: ["one\n", "two\n", "three\n"], trailing: ["gap\n"] },
    { hunkId: display[1]!.hunk.id, leading: ["gap\n"], trailing: ["final"] },
  ]);
});

test("workspace diff: disjoint line changes merge, overlapping or competing insertions conflict", () => {
  assert.equal(mergeText("a\nb\nc\n", "A\nb\nc\n", "a\nb\nC\n"), "A\nb\nC\n");
  assert.equal(mergeText("a\n", "A\n", "A\n"), "A\n");
  assert.throws(() => mergeText("a\n", "A\n", "editor\n"), /Overlapping/);
  assert.throws(() => mergeText("a\n", "ours\na\n", "theirs\na\n"), /Overlapping/);
});

test("workspace review: proven boundary anchors allow disjoint saves in a 1500-line file", () => {
  const original = Array.from({ length: 1500 }, (_, i) => `unique ${i}\n`);
  for (const [selected, saved] of [[0, 1499], [1499, 0]] as const) {
    const reviewEdit = { start: selected, end: selected + 1, lines: ["review\n"] };
    const saveEdit = { start: saved, end: saved + 1, lines: ["saved\n"] };
    assert.equal(projectReviewEdit(original.join(""), applyEdits(original, [reviewEdit]), applyEdits(original, [saveEdit]), [reviewEdit]),
      applyEdits(original, [reviewEdit, saveEdit]));
  }
});

test("workspace review: repeated boundary lines do not certify an ambiguous save", () => {
  const original = ["B\n", "A\n", "A\n", "B\n", "A\n", ...Array<string>(1500).fill("tail\n")];
  const selected = [{ start: 0, end: 1, lines: [] }, { start: 2, end: 3, lines: [] }];
  const current = applyEdits(original, [{ start: 2, end: 3, lines: ["U\n"] }]);
  assert.throws(() => projectReviewEdit(original.join(""), applyEdits(original, selected), current, selected), /overlaps|Cannot safely map/);
  const first = selected.slice(0, 1);
  assert.throws(() => projectReviewEdit(original.join(""), applyEdits(original, first), original.slice(0, -1).join(""), first), /Cannot safely map/);
});
