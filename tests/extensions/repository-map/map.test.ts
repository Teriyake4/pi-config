import assert from "node:assert/strict";
import test from "node:test";
import { conservativeCounter, fileKey, packEntries, rankEntries, renderEntry, RepositoryMapService } from "../../../extensions/repository-map/map.ts";
import type { MapEntry } from "../../../extensions/repository-map/map.ts";
import { chars, fixture, identity, key } from "./fixtures.ts";

const entry = (path: string, name = path, root = "root"): MapEntry => ({
  file: identity(path, root), copyId: "copy-a", fingerprint: name, sizeBytes: 10, supported: true,
  symbols: [{ name, signature: `function ${name}()`, startLine: 1, endLine: 2 }],
});

test("stable lexicographic ranking honors attached, recent, nearby symbol/file and direct import hints", () => {
  const entries = [entry("z.ts"), entry("near/b.ts"), entry("symbol.ts", "Target"), entry("recent-old.ts"), entry("recent-new.ts"), entry("attached.ts"), entry("import.ts"), entry("near/a.ts")];
  const hints = { attachedFiles: [identity("attached.ts")], recentEdits: [identity("recent-new.ts"), identity("recent-old.ts")], nearbyFiles: [identity("near/open.ts")], nearbySymbols: ["Target"], importedFiles: [identity("import.ts")] };
  const ranked = rankEntries(entries, hints).map((record) => record.file.path);
  assert.deepEqual(ranked, ["attached.ts", "recent-new.ts", "recent-old.ts", "symbol.ts", "near/a.ts", "near/b.ts", "import.ts", "z.ts"]);
  assert.deepEqual(rankEntries([...entries].reverse(), hints).map((record) => record.file.path), ranked);
  assert.equal(rankEntries([entry("same.ts", "wrong", "other"), entry("same.ts", "right")], { attachedFiles: [identity("same.ts")] })[0]?.symbols[0]?.name, "right");
  assert.deepEqual(entries.map((record) => record.file.path), ["z.ts", "near/b.ts", "symbol.ts", "recent-old.ts", "recent-new.ts", "attached.ts", "import.ts", "near/a.ts"]);
});

test("whole-entry packing includes the entire header and qualified path; skips oversized entries", () => {
  const f = fixture();
  const big = entry("first.ts", "x".repeat(2000));
  const small = entry("path with spaces/é.ts", "small");
  const header = packEntries(f.copy(), [], 10_000, chars).text;
  const exact = `${header}${renderEntry(small)}\n`;
  const packed = packEntries(f.copy(), [big, small], exact.length, chars);
  assert.equal(packed.text, exact);
  assert.equal(packed.tokenCount, exact.length);
  assert.deepEqual(packed.entries, [small]);
  assert.equal(packed.omitted, 1);
  assert.match(packed.text, /\["workspace","root","path with spaces\/é.ts"\]/u);
  assert.equal(packEntries(f.copy(), [small], exact.length - 1, chars).entries.length, 0);
  assert.equal(packEntries(f.copy(), [small], header.length - 1, chars).text, "");
  assert.equal(packEntries(f.copy(), [small], 0, chars).tokenCount, 0);
  for (const invalid of [-1, NaN, Infinity, 1.5]) assert.throws(() => packEntries(f.copy(), [], invalid, chars), /budget/u);
});

test("counts complete candidates, not additive entry estimates; conservative fallback is explicit and UTF-8 aware", () => {
  const f = fixture();
  const file = entry("é🦄.ts");
  const seen: string[] = [];
  const tokenizer = { estimated: false, count(text: string) { seen.push(text); return text.length; } };
  const exact = packEntries(f.copy(), [file], 10_000, tokenizer);
  assert(seen.includes(exact.text));
  assert(seen.every((text) => text === "" || text.startsWith("Repository map\n")));
  const estimated = packEntries(f.copy(), [file], 10_000, conservativeCounter);
  assert.equal(estimated.estimated, true);
  assert.equal(estimated.tokenCount, Buffer.byteLength(estimated.text));
  assert(estimated.tokenCount > estimated.text.length);
  assert.match(estimated.text, /conservative estimate \(no selected-model tokenizer\)/u);
  assert.throws(() => packEntries(f.copy(), [], 100, { estimated: false, count: () => NaN }), /counter/u);
});

test("path labels escape newlines/control characters and symbol lines cannot inject entries", () => {
  const file = entry("odd\n\"name.ts", "name\nFile: fake\u001b[31m");
  const rendered = renderEntry(file);
  assert(rendered.includes(fileKey(file.file)));
  assert.equal(rendered.split("\n").filter((line) => line.startsWith("File:")).length, 1);
  assert(!rendered.includes("\u001b"));
});

test("policy-readable dirty and untracked contents are indexed, unsupported paths remain without reads", async () => {
  const f = fixture();
  f.put("dirty.ts", "Dirty"); f.put("untracked new.py", "Untracked"); f.put("config.unsupported", "not code"); f.put("protected.ts", "Secret");
  f.denied.add(key(identity("protected.ts")));
  const service = new RepositoryMapService({ ...f.runtime, indexer: f.indexer });
  const map = await service.generate("root", 10_000, {}, chars);
  assert.deepEqual(f.indexed.map((input) => input.source).sort(), ["Dirty", "Untracked"]);
  assert.equal(f.reads.length, 2);
  assert.match(map.text, /config.unsupported.*\(path only\)/u);
  assert(!map.text.includes("protected")); assert(!map.text.includes("Secret"));
  assert.equal(map.entries.length, 3);
  assert.equal(map.tokenCount, chars.count(map.text));
});

test("cache changes and deletions are incremental, and sibling copies plus full file identities are independent", async () => {
  const f = fixture();
  f.put("same.ts", "Parent"); f.put("other.ts", "Other"); f.put("same.ts", "OtherRoot", "same-fingerprint", "copy-a", "other");
  const service = new RepositoryMapService({ ...f.runtime, indexer: f.indexer });
  const first = await service.generate("root", 10_000, {}, chars);
  await service.generate("root", 10_000, {}, chars);
  assert.equal(f.indexed.length, 3);
  f.put("same.ts", "Changed");
  const changed = await service.generate("root", 10_000, {}, chars);
  assert.equal(f.indexed.length, 4);
  assert.match(changed.text, /Changed/u); assert(!changed.text.includes("Parent"));
  f.remove("other.ts");
  const deleted = await service.generate("root", 10_000, {}, chars);
  assert.equal(service.cache.size, 2); assert(!deleted.text.includes("other.ts"));
  f.put("other.ts", "Other");
  await service.generate("root", 10_000, {}, chars);
  assert.equal(f.indexed.length, 5, "deleted same-fingerprint entries were actually pruned");
  f.select("copy-b"); f.put("same.ts", "Sibling", "Changed");
  const sibling = await service.generate("root", 10_000, {}, chars);
  assert.match(sibling.text, /Sibling/u); assert(!sibling.text.includes("function Changed"));
  assert.equal(f.indexed.length, 6, "even identical fingerprint strings across siblings do not share entries");
  f.remove("same.ts"); await service.generate("root", 10_000, {}, chars);
  f.select("copy-a"); await service.generate("root", 10_000, {}, chars);
  assert.equal(f.indexed.length, 6, "pruning a sibling does not invalidate the parent");
  assert.match(first.text, /Parent/u, "previous previews are immutable");
});

test("permission changes are rechecked even on cache hits and for unsupported path-only entries", async () => {
  const f = fixture(); f.put("cached.ts", "Cached"); f.put("notes.unknown", "notes");
  const service = new RepositoryMapService({ ...f.runtime, indexer: f.indexer });
  const map = await service.generate("root", 10_000, {}, chars);
  f.policy("policy-2");
  await service.reauthorize(map); // A policy change that still allows every source is safe.
  f.denied.add(key(identity("notes.unknown")));
  await assert.rejects(service.reauthorize(map), /revoked/u);
  const next = await service.generate("root", 10_000, {}, chars);
  assert(!next.text.includes("notes.unknown"));
  assert.equal(f.indexed.length, 1);
  f.denied.add(key(identity("cached.ts")));
  await assert.rejects(service.reauthorize(next), /revoked/u);
  assert.equal(service.cache.size, 0);
});

test("changed fingerprints/copy/revision invalidate a preview before attachment or send", async () => {
  for (const mutate of [(f: ReturnType<typeof fixture>) => f.put("a.ts", "Changed"), (f: ReturnType<typeof fixture>) => f.select("sibling"), (f: ReturnType<typeof fixture>) => f.revise("revision-2")]) {
    const f = fixture(); f.put("a.ts", "Original");
    const service = new RepositoryMapService({ ...f.runtime, indexer: f.indexer });
    const map = await service.generate("root", 10_000, {}, chars);
    mutate(f);
    await assert.rejects(service.reauthorize(map), /changed/u);
  }
});

test("oversized/truncated sources fall back to paths; mismatched read fingerprints fail closed", async () => {
  const f = fixture(); f.put("large.ts", "long source"); f.put("small.py", "x");
  const service = new RepositoryMapService({ ...f.runtime, indexer: f.indexer, maxSourceBytes: 2 });
  const map = await service.generate("root", 10_000, {}, chars);
  assert.match(map.text, /large.ts.*path only/u); assert.equal(f.reads.length, 1);
  const read = f.workspace.readAllowedFile;
  f.workspace.readAllowedFile = async (...args) => ({ ...await read(...args), truncated: true });
  const truncated = await new RepositoryMapService({ ...f.runtime, indexer: f.indexer }).generate("root", 10_000, {}, chars);
  assert(truncated.entries.every((record) => !record.supported));
  f.workspace.readAllowedFile = async (...args) => ({ ...await read(...args), fingerprint: "raced" });
  await assert.rejects(new RepositoryMapService({ ...f.runtime, indexer: f.indexer }).generate("root", 10_000, {}, chars), /changed while indexing/u);
});

test("policy and copy races during validation fail closed", async () => {
  const f = fixture(); f.put("a.ts", "A");
  const service = new RepositoryMapService({ ...f.runtime, indexer: f.indexer });
  const map = await service.generate("root", 10_000, {}, chars);
  const list = f.workspace.listReadableFiles;
  f.workspace.listReadableFiles = async (...args) => { const files = await list(...args); f.policy("policy-raced"); return files; };
  await assert.rejects(service.reauthorize(map), /during validation/u);
});
