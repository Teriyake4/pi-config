import { createRequire } from "node:module";
import type { MapLanguage, SyntaxParser, SyntaxQuery, TreeSitterBinding } from "./tree-sitter.ts";

export const NATIVE_TREE_SITTER_PACKAGES = Object.freeze({
  "tree-sitter": "0.21.1",
  "tree-sitter-javascript": "0.21.4",
  "tree-sitter-typescript": "0.21.2",
  "tree-sitter-python": "0.21.0",
});
type PackageName = keyof typeof NATIVE_TREE_SITTER_PACKAGES;
export type NativeModuleSpecifier = PackageName | `${PackageName}/package.json`;
/** Trusted dependency-injection seam, never a user-supplied package/path option. */
export type NativeModuleLoader = (specifier: NativeModuleSpecifier) => unknown;

const require = createRequire(import.meta.url);
const grammarPackages: Readonly<Record<MapLanguage, PackageName>> = Object.freeze({
  javascript: "tree-sitter-javascript", typescript: "tree-sitter-typescript",
  tsx: "tree-sitter-typescript", python: "tree-sitter-python",
});

export class NativeTreeSitterUnavailable extends Error {
  readonly packageName: PackageName;
  readonly reason: "missing" | "version" | "broken";
  constructor(packageName: PackageName, reason: "missing" | "version" | "broken", cause?: unknown) {
    const explanation = reason === "missing" ? "is not installed" : reason === "version" ? "does not match the supported exact version" : "could not be loaded or has invalid exports";
    super(`Tree-sitter: optional package ${packageName}@${NATIVE_TREE_SITTER_PACKAGES[packageName]} ${explanation}; using paths only.`, { cause });
    this.name = "NativeTreeSitterUnavailable";
    this.packageName = packageName;
    this.reason = reason;
  }
}

interface NativeParserConstructor {
  new(): SyntaxParser;
  Query: new (language: unknown, source: string) => SyntaxQuery;
}
function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function parserConstructor(value: unknown): value is NativeParserConstructor {
  if (typeof value !== "function" || typeof Reflect.get(value, "Query") !== "function") return false;
  const prototype: unknown = Reflect.get(value, "prototype");
  return object(prototype) && typeof prototype.parse === "function" && typeof prototype.setLanguage === "function";
}

type LoadedModule = { readonly value: unknown } | { readonly error: NativeTreeSitterUnavailable };

/** Only pinned, normally resolved installed packages; no scanning, paths, downloads or source reads. */
export function createNativeTreeSitterLoader(loadModule: NativeModuleLoader = require): (language: MapLanguage) => TreeSitterBinding {
  const modules = new Map<PackageName, LoadedModule>();
  const bindings = new Map<MapLanguage, TreeSitterBinding>();
  function pinned(name: PackageName): unknown {
    const cached = modules.get(name);
    if (cached) {
      if ("error" in cached) throw cached.error;
      return cached.value;
    }
    try {
      let manifest: unknown;
      try { manifest = loadModule(`${name}/package.json`); } catch (cause) {
        throw new NativeTreeSitterUnavailable(name, object(cause) && cause.code === "MODULE_NOT_FOUND" ? "missing" : "broken", cause);
      }
      if (!object(manifest) || manifest.version !== NATIVE_TREE_SITTER_PACKAGES[name]) throw new NativeTreeSitterUnavailable(name, "version");
      let value: unknown;
      try { value = loadModule(name); } catch (cause) { throw new NativeTreeSitterUnavailable(name, "broken", cause); }
      modules.set(name, { value });
      return value;
    } catch (error) {
      const unavailable = error instanceof NativeTreeSitterUnavailable ? error : new NativeTreeSitterUnavailable(name, "broken", error);
      modules.set(name, { error: unavailable });
      throw unavailable;
    }
  }
  return (language) => {
    if (!Object.hasOwn(grammarPackages, language)) throw new Error("Unsupported Tree-sitter language; using paths only.");
    const cached = bindings.get(language);
    if (cached) return cached;
    const Parser = pinned("tree-sitter");
    if (!parserConstructor(Parser)) throw new NativeTreeSitterUnavailable("tree-sitter", "broken");
    const packageName = grammarPackages[language];
    const exports = pinned(packageName);
    let grammar: unknown;
    try { grammar = language === "typescript" || language === "tsx" ? object(exports) ? exports[language] : undefined : exports; }
    catch (cause) { throw new NativeTreeSitterUnavailable(packageName, "broken", cause); }
    if (!object(grammar)) throw new NativeTreeSitterUnavailable(packageName, "broken");
    const binding: TreeSitterBinding = Object.freeze({
      language: grammar,
      createParser: () => new Parser(),
      createQuery: (source: string) => new Parser.Query(grammar, source),
    });
    bindings.set(language, binding);
    return binding;
  };
}
