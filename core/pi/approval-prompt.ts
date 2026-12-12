import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ApprovalBinding } from "../policy/index.ts";
import { NETWORK_CHOICE_LABELS, type NetworkPrompt, type NetworkPromptRequest } from "../policy/network.ts";

/** Core-owned seam for presenting root broker approvals in a non-terminal host (ACP). */
export interface RootApprovalPromptRequest {
  readonly title: string;
  /** Already sanitized (no control/format characters) and at most APPROVAL_DESCRIPTION_MAX characters. */
  readonly description: string;
  readonly binding: ApprovalBinding;
}
/**
 * One host limit for approval text, sized so every request the subagent parser accepts (64,000-char
 * payload plus bounded fields) is always shown in full. Longer descriptions are rejected, never cut.
 */
export const APPROVAL_DESCRIPTION_MAX = 72_000;
/** Resolve true only for an explicit, current allow. Any failure, abort, or absence is deny. */
export type RootApprovalPrompt = ((request: RootApprovalPromptRequest, signal: AbortSignal) => Promise<boolean>) & {
  /** Presenter limit (UTF-8 bytes of the sanitized description). Core rejects larger requests with a reason before queuing. */
  readonly maxDescriptionBytes?: number;
};
/** Explicit, model-actionable rejection for a description a presenter cannot show in full. */
export function assertPresentable(prompt: RootApprovalPrompt | undefined, description: string): void {
  const limit = prompt?.maxDescriptionBytes;
  if (limit === undefined) return;
  const size = Buffer.byteLength(description);
  if (size > limit) throw new Error(`Approval request is too large for this client to show in full (${size} bytes > ${limit}); shorten the prompt. Operation denied.`);
}

const CONFIG = "pi-config:native-approval-prompt:v1";

/** A host supplies the port during extension loading, before the root service starts. */
export function configureNativeApprovalPrompt(pi: ExtensionAPI, prompt: RootApprovalPrompt): void {
  pi.events.on(CONFIG, (request: unknown) => {
    if (request && typeof request === "object" && "accept" in request && typeof request.accept === "function") request.accept(prompt);
  });
}

export function nativeApprovalPrompt(pi: ExtensionAPI): RootApprovalPrompt | undefined {
  return collect(pi, CONFIG);
}
function collect(pi: ExtensionAPI, key: string): RootApprovalPrompt | undefined {
  const prompts: RootApprovalPrompt[] = [];
  pi.events.emit(key, { accept: (prompt: RootApprovalPrompt) => prompts.push(prompt) });
  if (prompts.length > 1) throw new Error("Multiple native approval prompt ports.");
  return prompts[0];
}

const CHILD_CONFIG = "pi-config:native-child-approval-prompt:v1";
/**
 * Trusted presenter for child (subagent) approvals in non-terminal hosts. Production ACP never
 * installs one, so child approvals there fail closed immediately instead of queueing forever.
 */
export function configureNativeChildApprovalPrompt(pi: ExtensionAPI, prompt: RootApprovalPrompt): void {
  pi.events.on(CHILD_CONFIG, (request: unknown) => {
    if (request && typeof request === "object" && "accept" in request && typeof request.accept === "function") request.accept(prompt);
  });
}
export function nativeChildApprovalPrompt(pi: ExtensionAPI): RootApprovalPrompt | undefined {
  return collect(pi, CHILD_CONFIG);
}

const NETWORK_CONFIG = "pi-config:native-network-prompt:v1";
/** Host-supplied presenter for bash network domain prompts (ACP). The TUI falls back to ui.select. */
export function configureNativeNetworkPrompt(pi: ExtensionAPI, prompt: NetworkPrompt): void {
  pi.events.on(NETWORK_CONFIG, (request: unknown) => {
    if (request && typeof request === "object" && "accept" in request && typeof request.accept === "function") request.accept(prompt);
  });
}
export function nativeNetworkPrompt(pi: ExtensionAPI): NetworkPrompt | undefined {
  const prompts: NetworkPrompt[] = [];
  pi.events.emit(NETWORK_CONFIG, { accept: (prompt: NetworkPrompt) => prompts.push(prompt) });
  if (prompts.length > 1) throw new Error("Multiple native network prompt ports.");
  return prompts[0];
}
/** Shared presenter text: target, requesting agent, and the sanitized command summary. */
export function networkPromptText(request: NetworkPromptRequest): string {
  const target = request.port === undefined ? request.host : `${request.host}:${request.port}`;
  return `Bash (${request.agentLabel ?? request.agentId}) wants network access to ${target}.${request.command ? ` Command: ${request.command}` : ""}`;
}
/** TUI presenter: labels from NETWORK_CHOICE_LABELS; anything else (Escape, timeout) = abort. */
export function selectNetworkPrompt(select: (title: string, options: string[], opts: { signal: AbortSignal }) => Promise<string | undefined>): NetworkPrompt {
  return async (request, signal) => {
    const labels = request.choices.map(c => NETWORK_CHOICE_LABELS[c]);
    const picked = await select(`${networkPromptText(request)} Allow?`, labels, { signal });
    return request.choices.find(c => NETWORK_CHOICE_LABELS[c] === picked);
  };
}
