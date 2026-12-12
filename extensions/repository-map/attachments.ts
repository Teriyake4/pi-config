import type { GeneratedAttachment } from "../../core/attachments/index.ts";
import type { AgentId } from "../../core/types.ts";
import { fileKey, reauthorizeMapSources } from "./map.ts";
import type { MapSourceFile, RepositoryMap, RepositoryMapServices } from "./map.ts";

/** Producer-specific metadata persisted with the shared GeneratedAttachment. */
export interface RepositoryMapGeneratedSource {
  readonly producer: "repository-map";
  readonly copyId: string;
  readonly revision: string;
  readonly manifestVersion: 1;
  readonly files: readonly MapSourceFile[];
}
export type RepositoryMapAttachmentInput = Omit<GeneratedAttachment, "id" | "source"> & { readonly source: RepositoryMapGeneratedSource };

export function repositoryMapAttachment(map: RepositoryMap): RepositoryMapAttachmentInput {
  const files = Object.freeze(map.entries.map((entry) => Object.freeze({
    file: Object.freeze({ ...entry.file }), copyId: entry.copyId, fingerprint: entry.fingerprint,
  })));
  return Object.freeze({
    ownerId: map.agentId, title: "Repository map", text: map.text,
    source: Object.freeze({ producer: "repository-map", copyId: map.copyId, revision: map.revision, manifestVersion: 1, files }),
    tokenCount: map.tokenCount, estimated: map.estimated,
  });
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function sourceFile(value: unknown): value is MapSourceFile {
  return record(value) && typeof value.copyId === "string" && value.copyId.length > 0 &&
    typeof value.fingerprint === "string" && value.fingerprint.length > 0 && record(value.file) &&
    typeof value.file.workspaceId === "string" && value.file.workspaceId.length > 0 &&
    typeof value.file.rootId === "string" && value.file.rootId.length > 0 &&
    typeof value.file.path === "string" && value.file.path.length > 0;
}

/**
 * Wire into the context service's required requireGeneratedReadable hook.
 * It reads persisted provenance, not a producer cache or in-memory send callback,
 * so authorization still works after restart. Unknown/legacy manifests fail closed.
 */
export async function authorizeRepositoryMapAttachment(
  services: Pick<RepositoryMapServices, "workspace" | "policy">,
  receivingId: AgentId,
  attachment: GeneratedAttachment,
): Promise<void> {
  const source: unknown = attachment.source;
  if (attachment.ownerId !== receivingId || !record(source) || source.producer !== "repository-map" ||
    source.manifestVersion !== 1 || typeof source.copyId !== "string" || !source.copyId ||
    typeof source.revision !== "string" || !source.revision || !Array.isArray(source.files) || source.files.length === 0 ||
    !source.files.every(sourceFile)) throw new Error("Repository map has missing or invalid source provenance; regenerate it");
  const entries = source.files;
  if (new Set(entries.map((entry) => fileKey(entry.file))).size !== entries.length) throw new Error("Repository map has duplicate source identities; regenerate it");
  await reauthorizeMapSources(services, { agentId: receivingId, copyId: source.copyId, revision: source.revision, entries });
}
