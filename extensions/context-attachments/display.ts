/**
 * Display-only presentation of native user messages. Never used for protocol work: canonical
 * text, persisted history, hashes, proofs and model context keep the send marker byte-for-byte.
 */
import { sendIds } from "../../core/attachments/send-markers.ts";

// Exactly the composer's shape: `<prose>\n\n[context-attachments send:<id>]` at the very end
// (trailing whitespace tolerated because renderers may trim), or a marker-only message.
const TRAILING = /(?:^|\n\n)\[context-attachments send:([a-zA-Z0-9-]+)\][ \t\r\n]*$/u;

/** Removes one trailing standalone send marker (and only its `\n\n` delimiter); everything else is kept. */
export function hideTrailingSendMarker(markdown: string): string {
  const match = TRAILING.exec(markdown);
  if (!match) return markdown;
  // Only a marker the shared protocol parser recognizes as its final send ID.
  if (sendIds(markdown).at(-1) !== match[1]) return markdown;
  return markdown.slice(0, match.index);
}

type TransformerHost = {
  registerMarkdownTransformer?: (transformer: (markdown: string, context: { messageType: string }) => string, options?: { messageTypes?: string[] }) => void;
};

/** Registers the user-transcript transformer when the host supports it (Pi ≥ 1.6); inert on Pi 1.4. */
export function registerSendMarkerDisplay(pi: object): boolean {
  const host = pi as TransformerHost;
  if (typeof host.registerMarkdownTransformer !== "function") return false;
  host.registerMarkdownTransformer((markdown, context) => context.messageType === "user" ? hideTrailingSendMarker(markdown) : markdown, { messageTypes: ["user"] });
  return true;
}
