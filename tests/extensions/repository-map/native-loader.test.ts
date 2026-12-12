import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createNativeTreeSitterLoader, NATIVE_TREE_SITTER_PACKAGES, NativeTreeSitterUnavailable } from "../../../extensions/repository-map/native-loader.ts";
import type { NativeModuleLoader, NativeModuleSpecifier } from "../../../extensions/repository-map/native-loader.ts";
import { SYMBOL_QUERIES, TreeSitterSymbolIndexer } from "../../../extensions/repository-map/tree-sitter.ts";
import type { MapLanguage } from "../../../extensions/repository-map/tree-sitter.ts";
import { RepositoryMapService } from "../../../extensions/repository-map/map.ts";
import { chars, fixture, identity, key } from "./fixtures.ts";

// Normal module-export mocks only. There is deliberately no syntax tree, query
// extraction, regex parser or successful symbol result manufactured by these tests.
function modulesFixture() {
  const calls: NativeModuleSpecifier[] = [];
  const parsed: { grammar: unknown; source: string }[] = [];
  const queries: { grammar: unknown; source: string }[] = [];
  class QueryModuleMock {
    constructor(grammar: unknown, source: string) { queries.push({ grammar, source }); }
    matches(): never { throw new Error("Module-export mock is not a syntax engine"); }
  }
  class ParserModuleMock {
    static Query = QueryModuleMock;
    #grammar: unknown;
    setLanguage(grammar: unknown) { this.#grammar = grammar; }
    parse(source: string): null { parsed.push({ grammar: this.#grammar, source }); return null; }
  }
  const javascript = { name: "javascript", language: {} };
  const typescript = { name: "typescript", language: {} };
  const tsx = { name: "tsx", language: {} };
  const python = { name: "python", language: {} };
  const modules = new Map<NativeModuleSpecifier, unknown>([
    ["tree-sitter", ParserModuleMock], ["tree-sitter-javascript", javascript],
    ["tree-sitter-typescript", { typescript, tsx }], ["tree-sitter-python", python],
  ]);
  for (const name of Object.keys(NATIVE_TREE_SITTER_PACKAGES) as (keyof typeof NATIVE_TREE_SITTER_PACKAGES)[]) modules.set(`${name}/package.json`, { version: NATIVE_TREE_SITTER_PACKAGES[name] });
  const broken = new Map<NativeModuleSpecifier, Error>();
  const load: NativeModuleLoader = (name) => {
    calls.push(name);
    if (broken.has(name)) throw broken.get(name);
    if (!modules.has(name)) throw Object.assign(new Error("Optional package not installed"), { code: "MODULE_NOT_FOUND" });
    return modules.get(name);
  };
  return { calls, parsed, queries, modules, broken, load, javascript, typescript, tsx, python };
}

test("exact native baseline is declared as optional peers without requiring installation", async () => {
  const pkg = JSON.parse(await readFile(new URL("../../../package.json", import.meta.url), "utf8")) as {
    peerDependencies: Record<string, string>; peerDependenciesMeta: Record<string, { optional: boolean }>;
  };
  for (const [name, version] of Object.entries(NATIVE_TREE_SITTER_PACKAGES)) {
    assert.equal(pkg.peerDependencies[name], version);
    assert.equal(pkg.peerDependenciesMeta[name]?.optional, true);
  }
});

test("default omitted-bindings path lazily loads available pinned modules and invokes the native parser export", async () => {
  const m = modulesFixture();
  const errors: unknown[] = [];
  const indexer = new TreeSitterSymbolIndexer(undefined, (_language, error) => errors.push(error), m.load);
  assert.deepEqual(m.calls, [], "construction/import must not require optional packages");
  assert.deepEqual(await indexer.index({ path: "unsupported.rs", language: "rust", source: "not parsed", fingerprint: "one" }), { supported: false, symbols: [] });
  assert.deepEqual(m.calls, []);
  const source = "export function available() {}";
  const result = await indexer.index({ path: "available.js", language: "javascript", source, fingerprint: "two" });
  assert.deepEqual(m.calls, ["tree-sitter/package.json", "tree-sitter", "tree-sitter-javascript/package.json", "tree-sitter-javascript"]);
  assert.deepEqual(m.parsed, [{ grammar: m.javascript, source }]);
  assert.deepEqual(result, { supported: false, symbols: [] }, "mock deliberately returns no tree, never fakes extraction");
  assert.equal(errors.length, 1, "null parse is handled by the real adapter's failure path");
});

test("native bindings select each normal grammar export and wire its genuine query constructor", async () => {
  const m = modulesFixture();
  const resolve = createNativeTreeSitterLoader(m.load);
  assert.throws(() => resolve("untrusted/grammar-path" as MapLanguage), /Unsupported Tree-sitter language/u);
  assert.deepEqual(m.calls, [], "even an invalid runtime argument cannot select an arbitrary package/path");
  for (const [language, grammar] of [["javascript", m.javascript], ["typescript", m.typescript], ["tsx", m.tsx], ["python", m.python]] as const) {
    const binding = resolve(language);
    assert.equal(binding.language, grammar);
    await binding.createQuery(SYMBOL_QUERIES[language]);
    assert.deepEqual(m.queries.at(-1), { grammar, source: SYMBOL_QUERIES[language] });
    assert.equal(resolve(language), binding);
  }
  assert.equal(m.calls.filter((name) => name === "tree-sitter").length, 1);
  assert.equal(m.calls.filter((name) => name === "tree-sitter-typescript").length, 1, "TS and TSX share the package, not grammar identity");
});

test("missing optional parser is safe, diagnosed without source/path leakage and not reloaded for every file", async () => {
  const m = modulesFixture(); m.modules.delete("tree-sitter/package.json");
  const errors: unknown[] = [];
  const indexer = new TreeSitterSymbolIndexer(undefined, (_language, error) => errors.push(error), m.load);
  for (const language of ["javascript", "python", "javascript"]) {
    assert.deepEqual(await indexer.index({ path: "private/path", language, source: "SECRET_SOURCE", fingerprint: "same" }), { supported: false, symbols: [] });
  }
  assert.deepEqual(m.calls, ["tree-sitter/package.json"]);
  assert(errors.every((error) => error instanceof NativeTreeSitterUnavailable && error.reason === "missing"));
  assert(errors.every((error) => error instanceof Error && !error.message.includes("SECRET_SOURCE") && !error.message.includes("private/path") && error.message.includes("paths only")));
});

test("a missing/broken grammar is isolated from other languages, including TS versus TSX exports", () => {
  const m = modulesFixture();
  m.modules.delete("tree-sitter-javascript/package.json");
  m.modules.set("tree-sitter-typescript", { typescript: m.typescript });
  m.broken.set("tree-sitter-python", new Error("Sensitive host path /private/SECRET_SOURCE"));
  const resolve = createNativeTreeSitterLoader(m.load);
  assert.throws(() => resolve("javascript"), (error) => error instanceof NativeTreeSitterUnavailable && error.reason === "missing");
  assert.equal(resolve("typescript").language, m.typescript);
  assert.throws(() => resolve("tsx"), (error) => error instanceof NativeTreeSitterUnavailable && error.packageName === "tree-sitter-typescript" && error.reason === "broken");
  assert.throws(() => resolve("python"), (error) => error instanceof NativeTreeSitterUnavailable && error.reason === "broken" && !error.message.includes("SECRET_SOURCE"));
  assert.equal(resolve("typescript").language, m.typescript);
});

test("wrong versions or invalid native exports fail closed instead of running an unpinned module", () => {
  const wrong = modulesFixture();
  wrong.modules.set("tree-sitter-javascript/package.json", { version: "0.0.0" });
  const resolve = createNativeTreeSitterLoader(wrong.load);
  assert.throws(() => resolve("javascript"), (error) => error instanceof NativeTreeSitterUnavailable && error.reason === "version");
  assert(!wrong.calls.includes("tree-sitter-javascript"));
  assert.equal(resolve("python").language, wrong.python);
  const invalid = modulesFixture(); invalid.modules.set("tree-sitter", {});
  assert.throws(() => createNativeTreeSitterLoader(invalid.load)("python"), (error) => error instanceof NativeTreeSitterUnavailable && error.packageName === "tree-sitter");
  const grammar = modulesFixture(); grammar.modules.set("tree-sitter-python", null);
  assert.throws(() => createNativeTreeSitterLoader(grammar.load)("python"), (error) => error instanceof NativeTreeSitterUnavailable && error.packageName === "tree-sitter-python");
});

test("explicit custom bindings keep control: {} disables native package loading", async () => {
  const m = modulesFixture();
  const indexer = new TreeSitterSymbolIndexer({}, undefined, m.load);
  assert.deepEqual(await indexer.index({ path: "file.js", language: "javascript", source: "source", fingerprint: "one" }), { supported: false, symbols: [] });
  assert.deepEqual(m.calls, []);
});

test("default native dispatch never receives protected or unsupported source contents", async () => {
  const m = modulesFixture();
  const f = fixture();
  f.put("allowed.ts", "PERMITTED_SOURCE"); f.put("protected.js", "PROTECTED_SOURCE"); f.put("notes.unsupported", "UNSUPPORTED_SOURCE");
  f.denied.add(key(identity("protected.js")));
  const indexer = new TreeSitterSymbolIndexer(undefined, undefined, m.load);
  const map = await new RepositoryMapService({ ...f.runtime, indexer }).generate("root", 10_000, {}, chars);
  assert.deepEqual(m.parsed, [{ grammar: m.typescript, source: "PERMITTED_SOURCE" }]);
  assert.equal(f.reads.length, 1);
  assert(!m.calls.includes("tree-sitter-javascript"));
  assert(!m.calls.includes("tree-sitter-python"));
  assert(!map.text.includes("protected.js"));
  for (const source of ["PERMITTED_SOURCE", "PROTECTED_SOURCE", "UNSUPPORTED_SOURCE"]) assert(!map.text.includes(source));
  assert.match(map.text, /notes.unsupported.*path only/u);
});
