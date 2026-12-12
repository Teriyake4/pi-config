import type { SymbolIndexer } from "../../../core/attachments/index.ts";
import type { FileIdentity } from "../../../core/types.ts";
import type { FileRead, ReadableFile, WorkingCopy, WorkspaceService } from "../../../core/workspace/index.ts";
import { testPolicy, testRuntime, unavailableService } from "../../helpers/runtime.ts";

export const identity = (path: string, rootId = "root"): FileIdentity => ({ workspaceId: "workspace", rootId, path });
export const key = (file: FileIdentity): string => JSON.stringify(file);
export const chars = { estimated: false, count: (text: string) => text.length };
export const sourceFixtures = {
  typescript: `// function imaginary() {}\nexport interface User { name: string; greet(message: string): string; }\nexport type Id = string | number;\nexport enum Mode { Read, Write }\nexport class Store {\n  get(id: Id): User { throw new Error("body must not appear"); }\n}\nexport function lookup<T>(id: Id, fallback: T): User | T {\n  return fallback;\n}\nexport const format = (user: User): string => user.name;\n`,
  tsx: `export function Card(props: { title: string }) { return <h1>{props.title}</h1>; }\n`,
  javascript: `// class Imaginary {}\nexport class Store {\n  get(id) { return "body must not appear"; }\n}\nexport async function lookup(id) { return id; }\nexport const format = (user) => user.name;\nexport const transform = function (value) { return value; };\n`,
  python: `# def imaginary(): pass\nclass Store:\n    def get(self, key: str) -> str:\n        return "body must not appear"\n\nasync def lookup(key: str, default: str = "none") -> str:\n    return default\n`,
};

export function fixture() {
  let activeCopy = "copy-a";
  let revision = "revision-1";
  let policyRevision = "policy-1";
  const files = new Map<string, Map<string, { file: FileIdentity; text: string; fingerprint: string }>>();
  const denied = new Set<string>();
  const reads: string[] = [];
  const indexed: Parameters<SymbolIndexer["index"]>[0][] = [];
  let listings = 0;
  const copy = (): WorkingCopy => ({
    id: activeCopy, agentId: "root", workspaceId: "workspace", kind: "git", revision, baselineRevision: "baseline-1",
    roots: ["root", "other"].map((id) => ({ id, workspaceId: "workspace", publishDirectory: "unused", publishTargetId: "unused", stagedDirectory: "unused", writable: true })),
  });
  const listing = (copyId: string): ReadableFile[] => [...(files.get(copyId)?.values() ?? [])]
    .filter((file) => !denied.has(key(file.file)))
    .map((file) => ({ file: file.file, copyId, fingerprint: file.fingerprint, sizeBytes: Buffer.byteLength(file.text) }));
  const workspace: WorkspaceService = {
    ...unavailableService<WorkspaceService>("workspace"),
    currentWorkingCopy: async () => copy(),
    listReadableFiles: async (_agentId, copyId) => { listings++; return listing(copyId); },
    readAllowedFile: async (_agentId, file, options): Promise<FileRead> => {
      reads.push(`${options.copyId}:${key(file)}`);
      if (denied.has(key(file))) throw new Error("Denied host path must not leak");
      const record = files.get(options.copyId ?? activeCopy)?.get(key(file));
      if (!record) throw new Error("Missing file");
      return { file, copyId: options.copyId ?? activeCopy, fingerprint: record.fingerprint, sizeBytes: Buffer.byteLength(record.text), text: record.text, truncated: false };
    },
    proposal: async () => ({ agentId: "root", copyId: activeCopy, revision, baselineRevision: "baseline-1", changes: [] }),
  };
  const { runtime: base, channel } = testRuntime();
  const runtime = { ...base, workspace, policy: {
    ...unavailableService<typeof base.policy>("policy"),
    effective: async () => ({ ...testPolicy(), revision: policyRevision }),
  } };
  const indexer: SymbolIndexer = { index: async (input) => {
    indexed.push(input);
    return { supported: true, symbols: [{ name: input.source, signature: `function ${input.source}()`, startLine: 1, endLine: 1 }] };
  } };
  return {
    runtime, channel, workspace, indexer, indexed, reads, denied,
    get listings() { return listings; },
    put(path: string, text: string, fingerprint = text, copyId = activeCopy, rootId = "root") {
      let records = files.get(copyId);
      if (!records) files.set(copyId, records = new Map());
      const file = identity(path, rootId);
      records.set(key(file), { file, text, fingerprint });
    },
    remove(path: string, copyId = activeCopy) { files.get(copyId)?.delete(key(identity(path))); },
    select(copyId: string) { activeCopy = copyId; },
    revise(value: string) { revision = value; },
    policy(value: string) { policyRevision = value; },
    copy,
  };
}
