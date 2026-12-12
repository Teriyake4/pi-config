import type { SymbolIndexer } from "../../core/attachments/index.ts";
import { createNativeTreeSitterLoader } from "./native-loader.ts";
import type { NativeModuleLoader } from "./native-loader.ts";

export type MapLanguage = "typescript" | "tsx" | "javascript" | "python";

/** Structural ports shared by native tree-sitter and web-tree-sitter. */
export interface SyntaxNode {
  readonly type: string;
  readonly text: string;
  readonly startIndex: number;
  readonly endIndex: number;
  readonly startPosition: { readonly row: number };
  readonly endPosition: { readonly row: number; readonly column: number };
  childForFieldName(name: string): SyntaxNode | null;
}
export interface SyntaxTree { readonly rootNode: SyntaxNode; delete?(): void }
export interface SyntaxParser {
  setLanguage(language: never): unknown;
  parse(source: string): SyntaxTree | null;
  delete?(): void;
}
export interface SyntaxQuery {
  matches(node: never): readonly { readonly captures: readonly { readonly name: string; readonly node: SyntaxNode }[] }[];
  delete?(): void;
}
export interface TreeSitterBinding {
  /** Opaque grammar, passed only to its matching parser implementation. */
  readonly language: unknown;
  createParser(): SyntaxParser | Promise<SyntaxParser>;
  createQuery(source: string): SyntaxQuery | Promise<SyntaxQuery>;
}

const javascript = `
(function_declaration name: (_) @name) @definition
(generator_function_declaration name: (_) @name) @definition
(class_declaration name: (_) @name) @definition
(method_definition name: (_) @name) @definition
(variable_declarator
  name: (identifier) @name
  value: [(arrow_function) (function_expression)] @callable) @definition
`;
const typescript = `${javascript}
(interface_declaration name: (_) @name) @definition
(type_alias_declaration name: (_) @name) @definition
(enum_declaration name: (_) @name) @definition
(method_signature name: (_) @name) @definition
`;

/** Queries, not regular expressions, identify declarations and callable values. */
export const SYMBOL_QUERIES: Readonly<Record<MapLanguage, string>> = Object.freeze({
  javascript, typescript, tsx: typescript,
  python: `
(function_definition name: (identifier) @name) @definition
(class_definition name: (identifier) @name) @definition
`,
});

export function languageFor(path: string): MapLanguage | undefined {
  const extension = path.slice(path.lastIndexOf(".")).toLowerCase();
  switch (extension) {
    case ".ts": case ".mts": case ".cts": return "typescript";
    case ".tsx": return "tsx";
    case ".js": case ".jsx": case ".mjs": case ".cjs": return "javascript";
    case ".py": case ".pyi": return "python";
    default: return undefined;
  }
}

function oneLine(text: string): string { return text.replace(/\s+/gu, " ").trim(); }

/** Real parser/query adapter. Missing bindings or parser/query failures fail to path-only. */
export class TreeSitterSymbolIndexer implements SymbolIndexer {
  readonly #bindings: Readonly<Partial<Record<MapLanguage, TreeSitterBinding>>> | undefined;
  readonly #loadNative: ((language: MapLanguage) => TreeSitterBinding) | undefined;
  readonly #onUnavailable: ((language: string, error: unknown) => void) | undefined;

  /** Omitted bindings auto-load pinned native packages lazily; explicit {} disables auto-loading. */
  constructor(bindings?: Partial<Record<MapLanguage, TreeSitterBinding>>, onUnavailable?: (language: string, error: unknown) => void, loadModule?: NativeModuleLoader) {
    this.#bindings = bindings === undefined ? undefined : Object.freeze({ ...bindings });
    this.#loadNative = bindings === undefined ? createNativeTreeSitterLoader(loadModule) : undefined;
    this.#onUnavailable = onUnavailable;
  }

  async index(input: Parameters<SymbolIndexer["index"]>[0]): ReturnType<SymbolIndexer["index"]> {
    const language = input.language as MapLanguage;
    if (!Object.hasOwn(SYMBOL_QUERIES, language)) return { supported: false, symbols: [] };
    let parser: SyntaxParser | undefined;
    let tree: SyntaxTree | null | undefined;
    let query: SyntaxQuery | undefined;
    try {
      const binding = this.#bindings?.[language] ?? this.#loadNative?.(language);
      if (!binding) return { supported: false, symbols: [] };
      parser = await binding.createParser();
      parser.setLanguage(binding.language as never);
      tree = parser.parse(input.source);
      if (!tree) throw new Error("Tree-sitter returned no syntax tree");
      query = await binding.createQuery(SYMBOL_QUERIES[language]);
      const symbols: Awaited<ReturnType<SymbolIndexer["index"]>>["symbols"][number][] = [];
      const seen = new Set<string>();
      for (const match of query.matches(tree.rootNode as never)) {
        const definition = match.captures.find((capture) => capture.name === "definition")?.node;
        const name = match.captures.find((capture) => capture.name === "name")?.node;
        const callable = match.captures.find((capture) => capture.name === "callable")?.node;
        if (!definition || !name) continue;
        const body = (callable ?? definition).childForFieldName("body");
        const end = body ? body.startIndex - definition.startIndex : definition.text.length;
        const signature = oneLine(definition.text.slice(0, end));
        const key = `${definition.startIndex}:${definition.endIndex}:${name.text}`;
        if (!signature || seen.has(key)) continue;
        seen.add(key);
        symbols.push({
          name: oneLine(name.text), signature,
          startLine: definition.startPosition.row + 1,
          endLine: definition.endPosition.row + (definition.endPosition.column === 0 ? 0 : 1),
        });
      }
      symbols.sort((a, b) => a.startLine - b.startLine || compare(a.name, b.name) || compare(a.signature, b.signature));
      return { supported: true, symbols };
    } catch (error) {
      this.#onUnavailable?.(input.language, error);
      return { supported: false, symbols: [] };
    } finally {
      query?.delete?.();
      tree?.delete?.();
      parser?.delete?.();
    }
  }
}

export function compare(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }
