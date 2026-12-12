import { ContractError } from "../errors.ts";

const MAX_COMMAND_BYTES = 65_536;
export const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;
export const MAX_COMMAND_TIMEOUT_MS = 300_000;

export function assertCommandText(command: string): void {
  if (typeof command !== "string" || !command || command.length > MAX_COMMAND_BYTES || command.includes("\0") || Buffer.byteLength(command) > MAX_COMMAND_BYTES) {
    throw new ContractError(`Invalid command text (expected nonempty text without NUL, at most ${MAX_COMMAND_BYTES} bytes).`);
  }
}

/** Bound encoded UTF-8 too: decoding arbitrary command bytes may expand invalid sequences. */
export function boundedUtf8(bytes: Uint8Array, maximum: number): { text: string; truncated: boolean } {
  const encoded = Buffer.from(Buffer.from(bytes).toString("utf8"));
  if (encoded.length <= maximum) return { text: encoded.toString("utf8"), truncated: false };
  let end = maximum;
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) end--;
  return { text: encoded.subarray(0, end).toString("utf8"), truncated: true };
}
