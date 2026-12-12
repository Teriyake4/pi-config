import { randomUUID } from "node:crypto";
import type { NetworkChoice, NetworkPromptRequest } from "../policy/network.ts";
import { networkPromptText } from "../pi/approval-prompt.ts";

/**
 * ACP mapping for bash network domain prompts. ACP option kinds are allow_once / allow_always /
 * reject_once / reject_always. "once" → allow_once; session/project/everywhere → allow_always (distinct
 * optionIds and names); abort → reject_once. Unknown/absent/cancelled outcomes are abort.
 */
const KINDS: Readonly<Record<NetworkChoice, "allow_once" | "allow_always" | "reject_once">> = {
  abort: "reject_once", once: "allow_once", session: "allow_always", project: "allow_always", everywhere: "allow_always",
};
const NAMES: Readonly<Record<NetworkChoice, string>> = {
  abort: "Reject", once: "Allow once (this command)", session: "Allow for this session",
  project: "Allow for this project", everywhere: "Allow everywhere",
};
type Send = (params: Record<string, unknown>) => Promise<unknown>;
type Update = (kind: string, fields: Record<string, unknown>) => void;

export function acpNetworkOptions(toolCallId: string, choices: readonly NetworkChoice[]) {
  return choices.map(choice => ({ optionId: `${toolCallId}:${choice}`, name: NAMES[choice], kind: KINDS[choice] }));
}
export async function acpNetworkPrompt(request: NetworkPromptRequest, scope: AbortSignal, send: Send, update: Update, current: () => boolean): Promise<NetworkChoice | undefined> {
  if (scope.aborted) return undefined;
  const toolCallId = `network:${randomUUID()}`;
  const target = request.port === undefined ? request.host : `${request.host}:${request.port}`;
  const toolCall = { toolCallId, title: `Bash network access to ${target}?`, kind: "fetch", status: "pending",
    content: [{ type: "content", content: { type: "text", text: networkPromptText(request) } }] };
  update("tool_call", toolCall);
  let choice: NetworkChoice | undefined;
  try {
    const response = await send({ toolCall, options: acpNetworkOptions(toolCallId, request.choices) }) as { outcome?: { outcome?: unknown; optionId?: unknown } } | undefined;
    const outcome = response && typeof response === "object" ? response.outcome : undefined;
    if (!scope.aborted && current() && outcome?.outcome === "selected" && typeof outcome.optionId === "string") {
      choice = request.choices.find(c => `${toolCallId}:${c}` === outcome.optionId);
    }
  } catch { choice = undefined; }
  const allowed = !!choice && choice !== "abort";
  const text = (note: string) => [{ type: "content", content: { type: "text", text: note } }];
  const chosen = choice ? ({ abort: "Denied.", once: "Allowed once for this command.", session: "Allowed for this session.",
    project: "Allowed and saved for this project.", everywhere: "Allowed and saved everywhere." } as const)[choice] : "Denied.";
  if (allowed && (choice === "project" || choice === "everywhere") && request.outcome) {
    // The card settles only after the save is attempted, so a fallback is shown instead of a false "saved".
    void request.outcome.then(note => update("tool_call_update", { toolCallId, status: "completed", content: text(note ?? chosen) }), () => {});
  } else update("tool_call_update", { toolCallId, status: allowed ? "completed" : "failed", content: text(chosen) });
  return choice;
}
