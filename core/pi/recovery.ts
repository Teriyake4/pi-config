import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type { AgentRecord } from "../sessions/index.ts";
import { initializeSessionMetadata } from "../sessions/supervisor.ts";
import { openMetadataStore } from "../sessions/metadata.ts";
import type { TransactionalStore } from "../store/index.ts";
import type { JsonObject } from "../types.ts";
import { ensurePrivateDirectory } from "../store/files.ts";
import { privateStoreDirectory } from "../runtime/scopes.ts";
import { acquireManagedOwnerLock } from "./private.ts";

export async function readManagedAgents(store: TransactionalStore<JsonObject>): Promise<AgentRecord[]> {
  const document = (await store.read()).value;
  initializeSessionMetadata(document);
  return structuredClone((document.sessions as unknown as { agents: AgentRecord[] }).agents);
}
export function selectManagedRoot(agents: readonly AgentRecord[], selector: string): AgentRecord {
  const roots = agents.filter((agent) => !agent.parentId && agent.level === 1).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  const root = selector === "latest" ? roots[0] : roots.find((agent) => agent.id === selector);
  if (!root) throw new Error("Managed resume selector does not identify a saved root. Use --list-sessions.");
  return root;
}
export async function listManagedSessions(projectDirectory: string) {
  const project = await realpath(resolve(projectDirectory)); const directory = privateStoreDirectory(project);
  await ensurePrivateDirectory(project, directory);
  const release = await acquireManagedOwnerLock(directory);
  try {
    const store = await openMetadataStore({ projectDirectory: project, privateStoreDirectory: directory });
    try {
      const agents = await readManagedAgents(store);
      return agents.filter((agent) => !agent.parentId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)).map((root) => {
        const tree = new Set([root.id]);
        for (const agent of [...agents].sort((a, b) => a.level - b.level)) if (agent.parentId && tree.has(agent.parentId)) tree.add(agent.id);
        return { id: root.id, status: root.status, updatedAt: root.updatedAt, model: root.model, profileId: root.profileId, agents: tree.size };
      });
    } finally { await store.close(); }
  } finally { await release(); }
}
