import { isAbsolute, relative, resolve, sep } from "node:path";
import { ContractError } from "../errors.ts";
import type { AgentRecord, ChildLaunch, ManagedScope } from "../sessions/index.ts";

/** Lexical configuration validation only; the broker must also reject symlink escapes on disk. */
export function privateStoreDirectory(projectDirectory: string, configured = ".harness"): string {
  if (!isAbsolute(projectDirectory)) throw new ContractError("Project directory must be absolute.");
  const project = resolve(projectDirectory);
  const directory = resolve(project, configured);
  const path = relative(project, directory);
  if (!path || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path) || path.split(sep).includes(".git")) {
    throw new ContractError("Private store must be a non-Git directory inside the project.");
  }
  return directory;
}

export function assertManagedScope(scope: ManagedScope): void {
  const config = scope.configuration;
  for (const [name, value] of Object.entries({
    configurationId: config.id, configurationRevision: config.revision,
    rootAgentId: scope.rootAgentId, agentId: scope.agentId,
    workingCopyId: scope.workingCopyId, policyRevision: scope.policyRevision,
  })) {
    if (!value.trim()) throw new ContractError(`Managed scope has an empty ${name}.`);
  }
  if (!isAbsolute(config.launcherPath)) throw new ContractError("Managed launcher path must be absolute.");
  if (!isAbsolute(config.privateStoreDirectory)) throw new ContractError("Managed private store path must be absolute.");
  privateStoreDirectory(config.projectDirectory, config.privateStoreDirectory);
  if (scope.parentId !== undefined && !scope.parentId.trim()) throw new ContractError("Managed parentId cannot be empty.");
  if ((scope.agentId === scope.rootAgentId) !== (scope.parentId === undefined)) {
    throw new ContractError("Only the managed root may omit parentId.");
  }
  if (scope.parentId === scope.agentId) throw new ContractError("An agent cannot own itself.");
}

export function assertChildLaunch(parentScope: ManagedScope, parent: AgentRecord, launch: ChildLaunch): void {
  assertManagedScope(parentScope);
  assertManagedScope(launch.scope);
  const childScope = launch.scope;
  const a = parentScope.configuration;
  const b = childScope.configuration;
  if (a.id !== b.id || a.revision !== b.revision || a.launcherPath !== b.launcherPath ||
      a.projectDirectory !== b.projectDirectory || a.privateStoreDirectory !== b.privateStoreDirectory ||
      JSON.stringify(a.extensionIds) !== JSON.stringify(b.extensionIds)) {
    throw new ContractError("Child RPC must use the exact same managed configuration and launcher.");
  }
  if (parent.id !== parentScope.agentId || parent.workingCopyId !== parentScope.workingCopyId ||
      parent.policyRevision !== parentScope.policyRevision || parent.level >= 3 ||
      childScope.rootAgentId !== parentScope.rootAgentId || childScope.parentId !== parent.id ||
      launch.agent.id !== childScope.agentId || launch.agent.parentId !== parent.id ||
      launch.agent.level !== parent.level + 1 || launch.agent.workingCopyId !== childScope.workingCopyId ||
      childScope.workingCopyId === parentScope.workingCopyId || launch.agent.workspaceId !== parent.workspaceId ||
      launch.agent.session.id === parent.session.id || launch.agent.session.file === parent.session.file ||
      launch.agent.policyRevision !== childScope.policyRevision || launch.run.agentId !== launch.agent.id ||
      launch.parentCeiling.agentId !== parent.id || launch.parentCeiling.revision !== parent.policyRevision) {
    throw new ContractError("Child RPC scope, ownership, depth, copy, run or policy ceiling does not match.");
  }
}
