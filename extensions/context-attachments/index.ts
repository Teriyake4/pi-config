import { defineManagedExtension } from "../../core/pi/index.ts";
import { registerNativeContextAttachments } from "./native.ts";

export { registerNativeContextAttachments } from "./native.ts";
export { createAttachmentService, renderAttachmentContext, visibleReference } from "./service.ts";
export type { AttachmentServiceOptions, ContextAttachmentService, AttachmentBlobs, AttachmentPersistence } from "./service.ts";
export { createAttachmentComposer, REJECTED_ENTRY_TYPE, ABANDONED_ENTRY_TYPE } from "./composer.ts";
export type { AttachmentComposerOptions, AttachmentSendManifest } from "./composer.ts";

export default defineManagedExtension("context-attachments", async (pi, runtime) => {
  // The normal native factory never loads or requires managed input identity/abandonment.
  const { registerManagedContextAttachments } = await import("./managed.ts");
  await registerManagedContextAttachments(pi, runtime);
}, registerNativeContextAttachments);
