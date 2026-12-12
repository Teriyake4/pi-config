import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import type { PolicySnapshot, OperationRequest } from "../../core/policy/index.ts";
import type { FileIdentity } from "../../core/types.ts";
import type { FileImage, Proposal, PublishPlan, WorkingCopy } from "../../core/workspace/index.ts";
import { createWorkspaceServices } from "../../core/workspace/service.ts";
import type { WorkspaceServices, WorkspaceServicesOptions } from "../../core/workspace/service.ts";

export function policy(agentId = "root"): PolicySnapshot {
  return { schemaVersion: 1, agentId, revision: `${agentId}-policy-1`, profileId: "write", toolIds: ["read", "write", "bash"],
    read: ["main", "extra"].map((rootId) => ({ rootId, relativePrefix: "", effect: "allow" as const })),
    write: ["main", "extra"].map((rootId) => ({ rootId, relativePrefix: "", effect: "allow" as const })), command: "allow", commandNetwork: "off" };
}

export async function workspaceFixture(t: TestContext, files: Record<string, string | Uint8Array>, overrides: Partial<WorkspaceServicesOptions> = {}, fixture: { readonly rootDirectory?: string } = {}) {
  const parent = fileURLToPath(new URL("../../.test-tmp/", import.meta.url));
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const project = await mkdtemp(join(parent, "workspace-"));
  const source = join(project, fixture.rootDirectory ?? "source");
  await mkdir(source, { recursive: true });
  for (const [path, content] of Object.entries(files)) { await mkdir(dirname(join(source, path)), { recursive: true }); await writeFile(join(source, path), content); }
  const policies = new Map<string, PolicySnapshot>();
  const resolvePolicy = async (id: string): Promise<PolicySnapshot> => policies.get(id) ?? policy(id);
  const options: WorkspaceServicesOptions = { projectDirectory: project, privateDirectory: join(project, ".private"), policyResolver: resolvePolicy,
      // These isolated publisher tests use synthetic proofs; integration tests use the real policy issuer.
      revalidateAuthorization: async () => {}, ...overrides };
  const instances: WorkspaceServices[] = [];
  const open = async (): Promise<WorkspaceServices> => { const backend = await createWorkspaceServices(options); instances.push(backend); return backend; };
  t.after(async () => { for (const instance of instances) await instance.close(); await rm(project, { recursive: true, force: true }); });
  const backend = await open();
  const create = async (id = "root"): Promise<WorkingCopy> => backend.workspace.createRootCopy(id, [{ id: "main", workspaceId: "workspace", publishDirectory: source, publishTargetId: "user-files" }], await resolvePolicy(id));
  return { project, source, backend, options, policies, open, create };
}

export function file(path: string, rootId = "main"): FileIdentity { return { workspaceId: "workspace", rootId, path }; }

export async function staged(backend: WorkspaceServices, path: string, body: string | Uint8Array | null, agentId = "root", mode = 0o644, rootId = "main"): Promise<FileImage> {
  const identity = file(path, rootId);
  const copy = await backend.workspace.currentWorkingCopy(agentId);
  const content = body === null ? null : await backend.blobs.put(body);
  const image: FileImage = content === null ? { file: identity, version: { kind: "absent" }, content: null } : {
    file: identity, version: { kind: "file", mode, sha256: content.sha256, sizeBytes: content.sizeBytes }, content,
  };
  const request: OperationRequest = { id: randomUUID(), agentId, operation: "write", toolId: "write", target: { kind: "file", file: identity, copyId: copy.id, area: "staged" }, parameters: { sha256: content?.sha256 ?? null, mode } };
  const snapshot = await backend.workspace.policyFor(agentId);
  const target = await backend.workspace.resolveTarget(request, snapshot);
  await backend.workspace.writeStaged({ request, target, policyRevision: snapshot.revision }, image);
  return image;
}

export async function wholePlan(backend: WorkspaceServices, agentId = "root", kind: PublishPlan["kind"] = "accept"): Promise<PublishPlan> {
  const proposal = await backend.workspace.proposal(agentId);
  return backend.workspace.preparePublish(agentId, proposal.revision, whole(proposal), kind);
}

export function whole(proposal: Proposal) {
  return proposal.changes.map((change) => ({ changeId: change.id, scope: { kind: "whole" as const } }));
}
