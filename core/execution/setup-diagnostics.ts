import { accessSync, constants } from "node:fs";
import path from "node:path";

/** Actionable, secret-free sandbox prerequisite diagnostics. Commands stay fail-closed. */
export interface SetupProbe {
  readonly platform: NodeJS.Platform;
  /** PATH visible to this (possibly GUI-launched) process. */
  readonly path: string;
  readonly executable?: (file: string) => boolean;
}
const isExecutable = (file: string): boolean => { try { accessSync(file, constants.X_OK); return true; } catch { return false; } };
export function findOnPath(name: string, probe: SetupProbe): string | undefined {
  const exec = probe.executable ?? isExecutable;
  return probe.path.split(":").filter(Boolean).map(dir => path.join(dir, name)).find(exec);
}
const GUI_PATH_NOTE = "If it is installed, Pi may have inherited a minimal PATH from a GUI launcher (Zed, VS Code, Finder/Dock): start Pi from a login shell or add the install directory to the launcher's PATH.";

export function missingPrerequisites(probe: SetupProbe): string[] {
  const problems: string[] = [];
  if (!findOnPath("rg", probe)) {
    problems.push(`ripgrep (rg) not found on PATH; the sandbox runtime needs it to scan for protected files. Install it: ${probe.platform === "darwin" ? "`brew install ripgrep`" : "`apt install ripgrep` / `dnf install ripgrep` / `pacman -S ripgrep`"}. ${GUI_PATH_NOTE}`);
  }
  if (probe.platform === "linux") {
    if (!findOnPath("bwrap", probe)) problems.push(`bubblewrap (bwrap) not found; install it: \`apt install bubblewrap\` / \`dnf install bubblewrap\`. ${GUI_PATH_NOTE}`);
    if (!findOnPath("socat", probe)) problems.push(`socat not found; install it: \`apt install socat\` / \`dnf install socat\`. ${GUI_PATH_NOTE}`);
  }
  return problems;
}

export const NESTED_SANDBOX_EPERM = "Process spawn/inspection was denied with EPERM. Pi appears to be running inside another sandbox (e.g. an editor/agent terminal such as Zed's, a container, or an existing Seatbelt profile); macOS cannot nest Seatbelt sandboxes (`sandbox_apply: Operation not permitted`). Run Pi from a normal terminal. This is not a missing @anthropic-ai/sandbox-runtime install.";

export function isEperm(error: unknown): boolean {
  for (let e: unknown = error, depth = 0; e && depth < 5; e = (e as { cause?: unknown }).cause, depth++) {
    if ((e as NodeJS.ErrnoException).code === "EPERM" || /\bEPERM\b|Operation not permitted/.test((e as Error).message ?? "")) return true;
  }
  return false;
}

/** Turns an unavailability reason into a specific message. */
export function explainSetupFailure(error: unknown, probe: SetupProbe): string {
  if (isEperm(error)) return NESTED_SANDBOX_EPERM;
  const message = error instanceof Error ? error.message : String(error);
  if (/sandbox-runtime@/.test(message)) return `${message} (run \`npm install\` in pi-config).`;
  return message;
}

export const SANDBOX_UNAVAILABLE_SUFFIX = "Bash commands are denied (fail-closed; never run unsandboxed). File tools are unaffected.";
