import assert from "node:assert/strict";
import test from "node:test";
import { formatInlineReference, formatTypedReference, parseInlineReferences } from "../../../extensions/context-attachments/inline.ts";

test("typed namespaces parse as labels; file grammar keeps ranges/escapes; reserved prefixes in real paths are escaped", () => {
  const [fetch] = parseInlineReferences("see @[fetch:https://a.org/p?[redacted\\]] now");
  assert.equal(fetch!.namespace, "fetch");
  assert.equal(fetch!.path, "https://a.org/p?[redacted]");
  assert.equal(parseInlineReferences("@[thread:Fix it (2)]")[0]!.namespace, "thread");
  assert.equal(parseInlineReferences("@[skill:release-notes]")[0]!.namespace, "skill");
  const file = parseInlineReferences("@[file:src/a.ts:2-3]")[0]!;
  assert.equal(file.namespace, undefined);
  assert.deepEqual([file.path, file.range], ["src/a.ts", { startLine: 2, endLine: 3 }]);
  const real = formatInlineReference("thread:notes.md", false)!;
  assert.equal(real, "@[thread\\:notes.md]");
  const parsed = parseInlineReferences(real)[0]!;
  assert.equal(parsed.namespace, undefined);
  assert.equal(parsed.path, "thread:notes.md");
});

test("typed formatting is bounded, terminal-safe and bracket-escaped", () => {
  const token = formatTypedReference("thread", `evil]\u001b[31m\n${"x".repeat(400)}`);
  assert.doesNotMatch(token, /[\u0000-\u001f]/);
  assert.ok(token.length < 200);
  const parsed = parseInlineReferences(token);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0]!.token, token);
  assert.match(parsed[0]!.path, /^evil\]/);
});

test("ordinal suffix survives truncation: long duplicate labels yield distinct parseable tokens", () => {
  const long = `https://docs.publicsite.org/${"a".repeat(300)}?[redacted]`;
  const tokens = [1, 2, 3, 12].map((ordinal) => formatTypedReference("fetch", long, ordinal));
  assert.equal(new Set(tokens).size, 4);
  for (const token of tokens) assert.equal(parseInlineReferences(token)[0]!.token, token);
  assert.match(tokens[1]!, /… \(2\)\]$/);
});
