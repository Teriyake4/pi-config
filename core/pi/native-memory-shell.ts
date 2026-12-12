import { mkdtemp, realpath, rm } from "node:fs/promises";

import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { nativeSafety, type DirectoryPin } from "../../native/index.ts";
import { assertSandboxSettingsValid, loadSandboxSettings } from "../policy/deny-list.ts";
import { isProtectedPath } from "../policy/protected.ts";
import { inside, pinDirectory, type DirectoryIdentity } from "../store/files.ts";
import { LIVE_COMMAND_BYTE_LIMIT, seedLiveCommandView } from "../workspace/live-command.ts";
import { canonicalCommandTempBase } from "../execution/command-temp.ts";

/** Stage safe inputs only. Command admission and execution stay in the coordinator. */
export async function stageMemoryShellProject(project: string, projectTrusted: boolean, signal: AbortSignal, onCleanupFailure: () => void) {
  signal.throwIfAborted();
  const [canonicalProject, base] = await Promise.all([realpath(project), canonicalCommandTempBase()]);
  if (canonicalProject !== project) throw new Error("Memory-only shell requires a canonical project cwd.");
  if (inside(project.toLowerCase(), base.toLowerCase(), true)) throw new Error("Memory-only shell temp must be outside the project.");
  signal.throwIfAborted();
  const settings = loadSandboxSettings({ agentDir: getAgentDir(), projectDirectory: project, projectTrusted });
  assertSandboxSettingsValid(settings);
  const sandboxSettings = { denyPatterns: settings.denyPatterns, warnings: settings.warnings, allowSSHAgentSocket: false };
  if (isProtectedPath(project, sandboxSettings)) throw new Error("Memory-only shell project is protected by sandbox policy.");
  const native = nativeSafety();
  const closeWithIdentity = (pin: DirectoryPin): DirectoryIdentity => {
    native.close(pin.fd);
    return { dev: pin.dev, ino: pin.ino };
  };
  const sourceIdentity = closeWithIdentity(pinDirectory(project));
  const staging = await mkdtemp(join(base, "pi-memory-shell-"));
  let stagingIdentity: DirectoryIdentity | undefined;
  const dispose = async () => {
    try {
      closeWithIdentity(pinDirectory(staging, stagingIdentity, true));
      await rm(staging, { recursive: true });
    } catch (error) {
      onCleanupFailure();
      throw error;
    }
  };
  try {
    const cwd = join(staging, "project");
    const parent = pinDirectory(staging, undefined, true);
    let viewIdentity: DirectoryIdentity;
    try {
      stagingIdentity = { dev: parent.dev, ino: parent.ino };
      signal.throwIfAborted();
      viewIdentity = closeWithIdentity(native.pinAt(parent.fd, "project", true));
    } finally { native.close(parent.fd); }
    await seedLiveCommandView({ checkout: project, source: project, sourceIdentity, view: cwd, viewIdentity,
      limits: { maxFileBytes: LIVE_COMMAND_BYTE_LIMIT }, readOnly: true, signal, permitRead: () => true,
      isProtected: path => isProtectedPath(path, sandboxSettings) || isProtectedPath(join(project, path), sandboxSettings) });
    signal.throwIfAborted();
    return { staging, cwd, sandboxSettings, viewIdentity, sourceIdentity, dispose, revalidate() {
      closeWithIdentity(pinDirectory(project, sourceIdentity));
      closeWithIdentity(pinDirectory(staging, stagingIdentity, true));
      closeWithIdentity(pinDirectory(cwd, viewIdentity, true));
    } };
  } catch (error) {
    await dispose();
    throw error;
  }
}
