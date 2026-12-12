import type { SymbolIndexer, TokenCounter } from "../../core/attachments/index.ts";
import { createKeyedLock } from "../../core/locks.ts";
import type { PolicyService } from "../../core/policy/index.ts";
import type { AgentId, FileIdentity, WorkingCopyId } from "../../core/types.ts";
import type { ReadableFile, WorkingCopy, WorkspaceService } from "../../core/workspace/index.ts";
import { compare, languageFor } from "./tree-sitter.ts";

type Symbol = Awaited<ReturnType<SymbolIndexer["index"]>>["symbols"][number];
export interface MapEntry extends ReadableFile {
  readonly symbols: readonly Symbol[];
  readonly supported: boolean;
}
export interface MapHints {
  readonly attachedFiles?: readonly FileIdentity[];
  /** Most recent first, when the caller has chronological information. */
  readonly recentEdits?: readonly FileIdentity[];
  readonly nearbyFiles?: readonly FileIdentity[];
  readonly nearbySymbols?: readonly string[];
  /** Direct relationships resolved by a trusted caller, not a dependency graph. */
  readonly importedFiles?: readonly FileIdentity[];
}
export interface MapSourceFile {
  readonly file: FileIdentity;
  readonly copyId: WorkingCopyId;
  readonly fingerprint: string;
}
export interface MapProvenance {
  readonly agentId: AgentId;
  readonly copyId: WorkingCopyId;
  readonly revision: string;
  readonly entries: readonly MapSourceFile[];
}
export interface RepositoryMap extends MapProvenance {
  readonly policyRevision: string;
  readonly text: string;
  readonly tokenCount: number;
  readonly tokenBudget: number;
  readonly estimated: boolean;
  readonly entries: readonly MapEntry[];
  readonly omitted: number;
}

export const conservativeCounter: TokenCounter = Object.freeze({
  estimated: true,
  count: (text: string) => Buffer.byteLength(text, "utf8"),
});

export function fileKey(file: FileIdentity): string {
  return JSON.stringify([file.workspaceId, file.rootId, file.path]);
}

function proximity(file: FileIdentity, anchors: readonly FileIdentity[]): number {
  let best = 0;
  for (const anchor of anchors) {
    if (file.workspaceId !== anchor.workspaceId || file.rootId !== anchor.rootId) continue;
    const a = file.path.split("/").slice(0, -1);
    const b = anchor.path.split("/").slice(0, -1);
    let common = 0;
    while (common < a.length && common < b.length && a[common] === b[common]) common++;
    best = Math.max(best, 1 / (1 + a.length + b.length - 2 * common));
  }
  return best;
}

export function rankEntries(entries: readonly MapEntry[], hints: MapHints = {}): MapEntry[] {
  const attached = new Set(hints.attachedFiles?.map(fileKey));
  const recent = new Map<string, number>();
  (hints.recentEdits ?? []).forEach((file, index, files) => {
    const key = fileKey(file);
    if (!recent.has(key)) recent.set(key, files.length - index);
  });
  const imported = new Set(hints.importedFiles?.map(fileKey));
  const symbols = new Set(hints.nearbySymbols);
  const scores = new Map(entries.map((entry) => [entry, [
    Number(attached.has(fileKey(entry.file))), recent.get(fileKey(entry.file)) ?? 0,
    Number(entry.symbols.some((symbol) => symbols.has(symbol.name))),
    proximity(entry.file, hints.nearbyFiles ?? []), Number(imported.has(fileKey(entry.file))),
  ]]));
  return [...entries].sort((a, b) => {
    const left = scores.get(a)!;
    const right = scores.get(b)!;
    for (let i = 0; i < left.length; i++) {
      const difference = right[i]! - left[i]!;
      if (difference !== 0) return difference;
    }
    return compare(fileKey(a.file), fileKey(b.file));
  });
}

function safeLine(text: string): string { return text.replace(/[\u0000-\u0020\u007f-\u009f]+/gu, " ").trim(); }
export function renderEntry(entry: MapEntry): string {
  const label = `File: ${fileKey(entry.file)}${entry.supported ? "" : " (path only)"}`;
  return `${label}\n${entry.symbols.map((symbol) => `  L${symbol.startLine}-${symbol.endLine} ${safeLine(symbol.name)}: ${safeLine(symbol.signature)}\n`).join("")}`;
}

function count(counter: TokenCounter, text: string): number {
  const result = counter.count(text);
  if (!Number.isSafeInteger(result) || result < 0) throw new Error("Invalid token counter result");
  return result;
}

export function packEntries(copy: WorkingCopy, entries: readonly MapEntry[], tokenBudget: number, counter: TokenCounter): Pick<RepositoryMap, "text" | "tokenCount" | "entries" | "omitted" | "estimated"> {
  if (!Number.isSafeInteger(tokenBudget) || tokenBudget < 0) throw new Error("Token budget must be a nonnegative safe integer");
  const header = `Repository map\nCopy: ${JSON.stringify(copy.id)}; revision: ${JSON.stringify(copy.revision)}\nToken count: ${counter.estimated ? "conservative estimate (no selected-model tokenizer)" : "selected-model tokenizer"}\nPaths: [workspace, root, relative path]\n\n`;
  let text = "";
  const included: MapEntry[] = [];
  if (count(counter, header) <= tokenBudget) {
    text = header;
    for (const entry of entries) {
      const candidate = `${text}${renderEntry(entry)}\n`;
      if (count(counter, candidate) <= tokenBudget) {
        text = candidate;
        included.push(entry);
      }
    }
  }
  return { text, tokenCount: text === "" ? 0 : count(counter, text), entries: included, omitted: entries.length - included.length, estimated: counter.estimated };
}

/** One current fingerprint per file, separated by copy and full broker identity. */
export class RepositoryIndexCache {
  readonly #copies = new Map<WorkingCopyId, Map<string, MapEntry>>();
  get(file: ReadableFile): MapEntry | undefined {
    const entry = this.#copies.get(file.copyId)?.get(fileKey(file.file));
    return entry?.fingerprint === file.fingerprint ? entry : undefined;
  }
  put(entry: MapEntry): void {
    let files = this.#copies.get(entry.copyId);
    if (!files) this.#copies.set(entry.copyId, files = new Map());
    files.set(fileKey(entry.file), entry);
  }
  prune(copyId: WorkingCopyId, readable: readonly ReadableFile[]): void {
    const files = this.#copies.get(copyId);
    if (!files) return;
    const present = new Map(readable.map((file) => [fileKey(file.file), file.fingerprint]));
    for (const [key, entry] of files) if (present.get(key) !== entry.fingerprint) files.delete(key);
    if (files.size === 0) this.#copies.delete(copyId);
  }
  clear(): void { this.#copies.clear(); }
  get size(): number { return [...this.#copies.values()].reduce((sum, files) => sum + files.size, 0); }
}

export interface RepositoryMapServices {
  readonly workspace: WorkspaceService;
  readonly policy: PolicyService;
  readonly indexer: SymbolIndexer;
  readonly cache?: RepositoryIndexCache;
  readonly maxSourceBytes?: number;
}

export class RepositoryMapService {
  readonly #services: RepositoryMapServices;
  readonly #lock = createKeyedLock();
  readonly cache: RepositoryIndexCache;
  constructor(services: RepositoryMapServices) {
    this.#services = services;
    this.cache = services.cache ?? new RepositoryIndexCache();
    if (!Number.isSafeInteger(services.maxSourceBytes ?? 1_048_576) || (services.maxSourceBytes ?? 1_048_576) < 1) throw new Error("Invalid source byte limit");
  }

  async generate(agentId: AgentId, tokenBudget: number, hints: MapHints = {}, counter: TokenCounter = conservativeCounter): Promise<RepositoryMap> {
    if (!Number.isSafeInteger(tokenBudget) || tokenBudget < 0) throw new Error("Token budget must be a nonnegative safe integer");
    return this.#lock.withLock(agentId, async () => {
      const { workspace, policy, indexer } = this.#services;
      const copy = await workspace.currentWorkingCopy(agentId);
      const snapshot = await policy.effective(agentId);
      const readable = await workspace.listReadableFiles(agentId, copy.id);
      assertFiles(copy, readable);
      this.cache.prune(copy.id, readable);
      const entries: MapEntry[] = [];
      const maxBytes = this.#services.maxSourceBytes ?? 1_048_576;
      for (const file of readable) {
        let entry = this.cache.get(file);
        if (!entry) {
          const language = languageFor(file.file.path);
          let result: Awaited<ReturnType<SymbolIndexer["index"]>> = { supported: false, symbols: [] };
          if (language && file.sizeBytes <= maxBytes) {
            const source = await workspace.readAllowedFile(agentId, file.file, { copyId: copy.id, maxBytes });
            if (source.copyId !== copy.id || fileKey(source.file) !== fileKey(file.file) || source.fingerprint !== file.fingerprint) throw new Error("Working copy changed while indexing; regenerate the map");
            if (!source.truncated) result = await indexer.index({ path: file.file.path, language, source: source.text, fingerprint: source.fingerprint });
          }
          entry = Object.freeze({ ...file, file: Object.freeze({ ...file.file }), supported: result.supported,
            symbols: Object.freeze(result.supported ? result.symbols.map((symbol) => Object.freeze({ ...symbol })) : []),
          });
          this.cache.put(entry);
        }
        entries.push(entry);
      }
      const packed = packEntries(copy, rankEntries(entries, hints), tokenBudget, counter);
      const map: RepositoryMap = Object.freeze({ agentId, copyId: copy.id, revision: copy.revision,
        policyRevision: snapshot.revision, tokenBudget, ...packed, entries: Object.freeze(packed.entries),
      });
      await this.reauthorize(map);
      return map;
    });
  }

  /** Must run after preview AND immediately before the composer prepares/sends context. */
  async reauthorize(map: RepositoryMap): Promise<void> {
    await reauthorizeMapSources(this.#services, map, (copyId, files) => this.cache.prune(copyId, files));
  }
}

function assertFiles(copy: WorkingCopy, files: readonly ReadableFile[]): void {
  const seen = new Set<string>();
  for (const file of files) {
    const key = fileKey(file.file);
    if (file.copyId !== copy.id || file.file.workspaceId !== copy.workspaceId || !copy.roots.some((root) => root.id === file.file.rootId) || seen.has(key)) throw new Error("Invalid broker file listing");
    seen.add(key);
  }
}

/** Also used by the attachment service's durable generated-source authorizer. */
export async function reauthorizeMapSources(
  { workspace, policy }: Pick<RepositoryMapServices, "workspace" | "policy">,
  map: MapProvenance,
  onListing?: (copyId: WorkingCopyId, files: readonly ReadableFile[]) => void,
): Promise<void> {
  const before = await policy.effective(map.agentId);
  const copy = await workspace.currentWorkingCopy(map.agentId);
  if (copy.id !== map.copyId || copy.revision !== map.revision) throw new Error("Selected working copy changed; regenerate the map");
  const readable = await workspace.listReadableFiles(map.agentId, map.copyId);
  assertFiles(copy, readable);
  onListing?.(copy.id, readable);
  const current = new Map(readable.map((file) => [fileKey(file.file), file.fingerprint]));
  if (map.entries.some((entry) => entry.copyId !== copy.id || current.get(fileKey(entry.file)) !== entry.fingerprint)) throw new Error("Repository map source changed or read access was revoked; regenerate the map");
  const after = await policy.effective(map.agentId);
  const latestCopy = await workspace.currentWorkingCopy(map.agentId);
  if (before.revision !== after.revision || latestCopy.id !== copy.id || latestCopy.revision !== copy.revision) throw new Error("Authorization or working copy changed during validation; regenerate the map");
}
