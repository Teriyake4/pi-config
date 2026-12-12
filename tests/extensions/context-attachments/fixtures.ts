import { createHash } from "node:crypto";
import type { AttachmentServiceOptions, ContextAttachmentService } from "../../../extensions/context-attachments/service.ts";
import { createAttachmentService } from "../../../extensions/context-attachments/service.ts";
import { blobReference } from "../../../extensions/context-attachments/storage.ts";
import type { AttachmentBlobs, AttachmentPersistence } from "../../../extensions/context-attachments/storage.ts";
import type { DraftReference } from "../../../core/attachments/index.ts";
import type { TranscriptEntry } from "../../../core/sessions/transcripts.ts";
import { createTranscriptIndex } from "../../../core/sessions/transcripts.ts";
import type { PathCompletion, WorkspaceService, WorkingCopy } from "../../../core/workspace/index.ts";
import { testPolicy, testScope } from "../../helpers/runtime.ts";

export const budget = { maxBytes: 12000, maxTokens: 12000 };
export const file = { workspaceId: "workspace", rootId: "root", path: "src/file with spaces.ts" };
export const fileRef: Extract<DraftReference, { kind: "file" }> = { kind: "file", file, copyId: "root-copy" };
export function memoryStorage() {
  let metadata: unknown;
  const contents = new Map<string, string>();
  let failSave = false;
  let saves = 0;
  const persistence: AttachmentPersistence = {
    async load() { return structuredClone(metadata); },
    async save(value) {
      if (failSave) throw new Error("Injected persistence failure");
      metadata = structuredClone(value); saves++;
    },
  };
  const blobs: AttachmentBlobs = {
    async put(text) { const ref = blobReference(text); contents.set(ref.id, text); return ref; },
    async get(ref) { const text = contents.get(ref.id); if (text === undefined) throw new Error("Missing blob"); return text; },
  };
  return {
    persistence, blobs, contents,
    metadata: () => structuredClone(metadata),
    replaceMetadata: (value: unknown) => { metadata = structuredClone(value); },
    failSave: (value: boolean) => { failSave = value; },
    saves: () => saves,
  };
}
export async function fixture(overrides: Partial<AttachmentServiceOptions> = {}) {
  const storage = memoryStorage();
  const flags = { fileAllowed: true, sourceAllowed: true, destinationAllowed: true, generatedAllowed: true, revision: "copy-1", copyId: "root-copy", policy: "policy-1", text: "first\nsecond\nthird\nfourth\n" };
  const calls = { reads: 0, listings: [] as string[], previews: [] as string[][], sourceReads: 0, generatedChecks: 0, copyIds: 0 };
  const entries: TranscriptEntry[] = [
    { entryId: "u1", role: "user", completed: true, visible: true, blocks: [{ kind: "text", text: "visible question" }, { kind: "attachment" }] },
    { entryId: "a1", role: "assistant", completed: true, visible: true, blocks: [{ kind: "text", text: "visible answer" }, { kind: "tool-call" }] },
    { entryId: "tool1", role: "tool", completed: true, visible: true, blocks: [{ kind: "text", text: "SECRET TOOL RESULT" }] },
    { entryId: "partial", role: "assistant", completed: false, visible: true, blocks: [{ kind: "text", text: "unfinished secret" }] },
    { entryId: "hidden", role: "assistant", completed: true, visible: false, blocks: [{ kind: "text", text: "hidden secret" }] },
  ];
  const transcripts = createTranscriptIndex({
    async canRead(receiver, source) { return flags.destinationAllowed && flags.sourceAllowed && receiver === "root" && source === "source"; },
    source: {
      async listThreads() { return [{ agentId: "source", title: "Live thread", workspaceId: "workspace", status: "running" }, { agentId: "private", title: "Hidden", workspaceId: "secret", status: "idle" }]; },
      async readEntries() { calls.sourceReads++; return structuredClone(entries); },
    },
  });
  const workspace: Pick<WorkspaceService, "currentWorkingCopy" | "currentWorkingCopyId" | "readAllowedFile" | "completeReadablePaths" | "previewReadableFiles"> = {
    async currentWorkingCopyId() { calls.copyIds++; return flags.copyId; },
    async currentWorkingCopy(agentId): Promise<WorkingCopy> {
      return { id: flags.copyId, agentId, workspaceId: "workspace", kind: "directory", roots: [], revision: flags.revision, baselineRevision: "baseline" };
    },
    async readAllowedFile(_agent, identity, options) {
      calls.reads++;
      if (!flags.fileAllowed) throw new Error("File access revoked");
      const lines = flags.text.split("\n");
      const selected = options.range ? lines.slice(options.range.startLine - 1, options.range.endLine).join("\n") : flags.text;
      let text = "";
      for (const character of selected) {
        if (Buffer.byteLength(text + character) > options.maxBytes) break;
        text += character;
      }
      return { file: identity, copyId: flags.copyId, fingerprint: createHash("sha256").update(flags.text).digest("hex"), sizeBytes: Buffer.byteLength(flags.text), text, truncated: text !== selected, ...(options.range ? { range: options.range } : {}) };
    },
    async completeReadablePaths(_agent, query): Promise<readonly PathCompletion[]> {
      calls.listings.push(query);
      return flags.fileAllowed && file.path.includes(query) ? [{ file, display: file.path, directory: false }] : [];
    },
    // Fixture cwd root has no shallow files; only an exact preferred known file is returned.
    async previewReadableFiles(_agent, options): Promise<readonly PathCompletion[]> {
      calls.previews.push(options.preferred.map((item) => item.path));
      return flags.fileAllowed && options.preferred.some((item) => item.path === file.path && (!item.rootId || item.rootId === file.rootId)) ? [{ file, display: file.path, directory: false }] : [];
    },
  };
  let nextId = 0;
  const options: AttachmentServiceOptions = {
    scope: testScope(), workspace, transcripts, policy: { async effective() { return { ...testPolicy(), revision: flags.policy }; } },
    async requireDestination(receivingId) { if (!flags.destinationAllowed || receivingId !== "root") throw new Error("Destination access revoked"); },
    async requireGeneratedReadable() { calls.generatedChecks++; if (!flags.generatedAllowed) throw new Error("Generated source access revoked"); },
    ...storage,
    id: () => `id-${++nextId}`, now: () => "2026-11-15T00:00:00Z",
    ...overrides,
  };
  const service: ContextAttachmentService = await createAttachmentService(options);
  const generated = () => service.storeGenerated({ ownerId: "root", title: "Repository map", text: "src/readable.ts: function safe()", source: { producer: "repository-map", copyId: flags.copyId, revision: flags.revision } });
  return { service, options, workspace, transcripts, storage, flags, calls, entries, generated };
}
