import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { languageFor, SYMBOL_QUERIES, TreeSitterSymbolIndexer } from "../../../extensions/repository-map/tree-sitter.ts";
import type { MapLanguage, SyntaxNode, TreeSitterBinding } from "../../../extensions/repository-map/tree-sitter.ts";
import { sourceFixtures } from "./fixtures.ts";

function node(text: string, startIndex = 0, body?: SyntaxNode): SyntaxNode {
  return { type: "injected", text, startIndex, endIndex: startIndex + text.length,
    startPosition: { row: 0 }, endPosition: { row: 1, column: 1 }, childForFieldName: (field) => field === "body" ? body ?? null : null };
}

test("language dispatch covers TS/TSX/JS/Python and does not pretend unsupported paths are parsed", async () => {
  for (const [path, expected] of [["a.ts", "typescript"], ["a.d.ts", "typescript"], ["a.mts", "typescript"], ["a.cts", "typescript"], ["a.tsx", "tsx"], ["a.jsx", "javascript"], ["a.mjs", "javascript"], ["a.cjs", "javascript"], ["a.pyi", "python"], ["a.py", "python"]]) assert.equal(languageFor(path!), expected);
  assert.equal(languageFor("a.rs"), undefined);
  assert.deepEqual(await new TreeSitterSymbolIndexer({}).index({ path: "a.ts", language: "typescript", source: sourceFixtures.typescript, fingerprint: "one" }), { supported: false, symbols: [] });
});

test("injected adapter maps actual query captures to body-free signatures and releases resources (not a parser integration test)", async () => {
  const events: string[] = [];
  const source = "function pick<T>(value: T): T { return value; }";
  const body = node("{ return value; }", source.indexOf("{"));
  const definition = node(source, 0, body);
  const name = node("pick", source.indexOf("pick"));
  const grammar = {};
  const binding: TreeSitterBinding = {
    language: grammar,
    createParser: () => ({
      setLanguage(language) { assert.equal(language, grammar); events.push("language"); },
      parse(text) { assert.equal(text, source); events.push("parse"); return { rootNode: definition, delete() { events.push("tree.delete"); } }; },
      delete() { events.push("parser.delete"); },
    }),
    createQuery(query) {
      assert.equal(query, SYMBOL_QUERIES.typescript); events.push("query");
      return { matches(root) { assert.equal(root, definition); return [1, 2].map(() => ({ captures: [{ name: "definition", node: definition }, { name: "name", node: name }] })); }, delete() { events.push("query.delete"); } };
    },
  };
  const result = await new TreeSitterSymbolIndexer({ typescript: binding }).index({ path: "a.ts", language: "typescript", source, fingerprint: "one" });
  assert.deepEqual(result, { supported: true, symbols: [{ name: "pick", signature: "function pick<T>(value: T): T", startLine: 1, endLine: 2 }] });
  assert.deepEqual(events, ["language", "parse", "query", "query.delete", "tree.delete", "parser.delete"]);
});

test("injected callable captures cut arrow bodies; parser/query errors fail to path-only with cleanup", async () => {
  const source = "pick = (value) => value.name";
  const definition = node(source);
  const callable = node("(value) => value.name", 7, node("value.name", 18));
  let deleted = 0;
  const binding: TreeSitterBinding = {
    language: {}, createParser: () => ({ setLanguage() {}, parse: () => ({ rootNode: definition, delete() { deleted++; } }), delete() { deleted++; } }),
    createQuery: () => ({ matches: () => [{ captures: [{ name: "definition", node: definition }, { name: "callable", node: callable }, { name: "name", node: node("pick") }] }] }),
  };
  const result = await new TreeSitterSymbolIndexer({ javascript: binding }).index({ path: "a.js", language: "javascript", source, fingerprint: "one" });
  assert.equal(result.symbols[0]?.signature, "pick = (value) =>");
  assert.equal(deleted, 2);
  const errors: unknown[] = [];
  const broken = new TreeSitterSymbolIndexer({ javascript: { ...binding, createQuery() { throw new Error("incompatible grammar"); } } }, (_language, error) => errors.push(error));
  assert.deepEqual(await broken.index({ path: "a.js", language: "javascript", source, fingerprint: "one" }), { supported: false, symbols: [] });
  assert.equal(errors.length, 1); assert.equal(deleted, 4);
});

// Optional real native-parser tests: no mock extraction and no installation/download.
const require = createRequire(import.meta.url);
function nativeAvailable(language: MapLanguage): boolean {
  const packageName = language === "typescript" || language === "tsx" ? "tree-sitter-typescript" : `tree-sitter-${language}`;
  for (const name of ["tree-sitter", packageName]) {
    try { require.resolve(name); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "MODULE_NOT_FOUND") return false;
      throw error;
    }
  }
  return true;
}

const expectations: Record<MapLanguage, readonly string[]> = {
  typescript: ["User", "greet", "Id", "Mode", "Store", "get", "lookup", "format"],
  tsx: ["Card"], javascript: ["Store", "get", "lookup", "format", "transform"], python: ["Store", "get", "lookup"],
};
for (const language of ["typescript", "tsx", "javascript", "python"] as const) {
  const available = nativeAvailable(language);
  test(`REAL Tree-sitter ${language} query/source fixture`, { skip: available ? false : "Local native parser/grammar not installed; injected tests are not parser integration" }, async () => {
    const errors: unknown[] = [];
    const indexer = new TreeSitterSymbolIndexer(undefined, (_language, error) => errors.push(error));
    const result = await indexer.index({ path: `fixture.${language}`, language, source: sourceFixtures[language], fingerprint: "fixture" });
    assert.deepEqual(errors, [], "query must compile and execute against the real grammar");
    assert.equal(result.supported, true);
    assert.deepEqual(result.symbols.map((symbol) => symbol.name), expectations[language]);
    assert(result.symbols.every((symbol) => !symbol.signature.includes("body must not appear")));
    assert(!result.symbols.some((symbol) => symbol.name === "imaginary"));
    if (language === "typescript") {
      assert.equal(result.symbols.find((symbol) => symbol.name === "lookup")?.signature, "function lookup<T>(id: Id, fallback: T): User | T");
      assert.equal(result.symbols.find((symbol) => symbol.name === "lookup")?.startLine, 8);
    }
    if (language === "python") assert.equal(result.symbols.find((symbol) => symbol.name === "lookup")?.signature, 'async def lookup(key: str, default: str = "none") -> str:');
  });
}
