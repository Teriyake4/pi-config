/**
 * Edit-review contracts shared with core (ACP adapter, runtime composition, native children).
 * Core depends on these, never on extension implementation modules; the edit-review extension
 * imports and re-exports them.
 */
import type { AgentId, Cancellation, JournalId } from "../types.ts";
import type { PublishTransaction } from "../workspace/index.ts";

/** Event used to attach an operation abort signal / outcome reporter to a `/review` command. */
export const EDIT_REVIEW_OPERATION_SIGNAL_EVENT = "pi-config:edit-review:v1:operation-signal";

export interface EditReviewPorts {
  /** Feature/session lifetime only; it does not abort native Pi or another agent. */
  readonly signal?: AbortSignal;
  /** Explicit forward reconciliation; the backend owns its recovery lock and journal protocol. */
  readonly recover?: (agentId: AgentId, journalId: JournalId, cancellation?: Cancellation, confirmed?: PublishTransaction) => Promise<PublishTransaction>;
}

export class ReviewError extends Error {
  constructor(message: string) { super(message); this.name = "ReviewError"; }
}

export const REVIEW_HELP = "/review [--] [path] | /review status|accept|reject [-- <path>] | /review undo|skip|on|recovery|recheck";
export type ReviewAction = "preview" | "status" | "accept" | "reject" | "undo" | "skip" | "on" | "recovery" | "recheck";

export function parseReview(args: string): { action: ReviewAction; path?: string } {
  const input = args.trimStart();
  if (!input) return { action: "preview" };
  const explicit = /^(?:(status|accept|reject)\s+)?--(?:[ \t](.*))?$/s.exec(input);
  if (explicit) {
    if (!explicit[2]) throw new ReviewError(REVIEW_HELP);
    return { action: (explicit[1] as "status" | "accept" | "reject" | undefined) ?? "preview", path: explicit[2] };
  }
  const trimmed = input.trimEnd();
  if (/^(status|accept|reject|undo|skip|on|recovery|recheck)$/.test(trimmed)) return { action: trimmed as ReviewAction };
  if (trimmed === "review") return { action: "on" };
  return { action: "preview", path: trimmed };
}
