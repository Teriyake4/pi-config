import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { HarnessRuntime } from "../runtime/index.ts";

/**
 * Cooperative public event-bus bridge from generated-context producers (for
 * example repository-map) to the composer that owns the visible draft (the
 * context-attachments feature). No cross-feature imports, no queue: the
 * consumer synchronously inserts a readable removable token into the exact
 * editor of the requesting runtime/context, or refuses.
 *
 * Lookup and insertion are synchronous. The bridge never reads files, uses the
 * network, stores attachments, or authorizes sources; producers keep store and
 * source authorization, consumers keep send-time authorization.
 */
const CHANNEL = "pi-config:generated-draft-editor:v1";

export interface GeneratedDraftReference { readonly kind: "generated"; readonly attachmentId: string }
/** Returns true only when the token was inserted into the still-current, unchanged-target draft. */
export type GeneratedDraftEditor = (reference: GeneratedDraftReference, label: string) => boolean;

interface Request {
  readonly runtime: HarnessRuntime;
  readonly context: ExtensionContext;
  accept(editor: GeneratedDraftEditor): void;
}

export function findGeneratedDraftEditor(pi: Pick<ExtensionAPI, "events">, runtime: HarnessRuntime, context: ExtensionContext): GeneratedDraftEditor | undefined {
  const editors: GeneratedDraftEditor[] = [];
  let open = true;
  pi.events.emit(CHANNEL, Object.freeze({
    runtime, context,
    accept(editor: GeneratedDraftEditor) { if (open && typeof editor === "function" && !editors.includes(editor)) editors.push(editor); },
  } satisfies Request));
  open = false;
  // Ambiguous receivers must not be guessed between: misrouting is worse than not attaching.
  return editors.length === 1 ? editors[0] : undefined;
}

export function registerGeneratedDraftEditor(
  pi: Pick<ExtensionAPI, "events">,
  resolve: (runtime: HarnessRuntime, context: ExtensionContext) => ReturnType<typeof findGeneratedDraftEditor>,
): () => void {
  return pi.events.on(CHANNEL, (data: unknown) => {
    const request = data as Partial<Request> | undefined;
    if (!request || typeof request.accept !== "function" || !request.runtime || !request.context) return;
    const editor = resolve(request.runtime, request.context);
    if (editor) request.accept(editor);
  });
}
