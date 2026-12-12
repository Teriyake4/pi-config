import type { AuthorizedOperation } from "../policy/index.ts";
import type { Cancellation } from "../types.ts";
import type { CommandResult } from "../workspace/index.ts";

/** Internal completion attestation: a late abort cannot turn a settled broker result into cancellation. */
export const settledLiveCommandResults = new WeakSet<CommandResult>();

export interface CommandExecutionOptions extends Cancellation {
  readonly authorization?: AuthorizedOperation;
  readonly networkAuthorization?: AuthorizedOperation;
  /** Request a bounded combined transcript in the order the supervisor's pipes deliver data. */
  readonly retainOutputOrder?: true;
}
