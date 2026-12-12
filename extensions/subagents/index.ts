import { defineManagedExtension } from "../../core/pi/index.ts";
import { registerManagedSubagents, registerNativeSubagents } from "./registration.ts";

export { SubagentController } from "./controller.ts";
export type { ChildResult, GroupResult, SubagentServices, SubagentControllerOptions } from "./controller.ts";
export { ResultDeliveryLedger, piResultDeliveryPort, RESULT_MESSAGE_TYPE, resultDeliveryIds, resultMessage } from "./delivery.ts";
export type { DeliveryReference, ResultDeliveryPort, ResultDeliveryMode, ResultDraft } from "./delivery.ts";
export { createSubagentsTool, SUBAGENT_TOOL_NAMES, SUBAGENTS_TOOL_ID, subagentEnvelope } from "./tool.ts";

export default defineManagedExtension("subagents", registerManagedSubagents, registerNativeSubagents);

export { subscribeChildActivity } from "./activity.ts";
export type { ChildActivity } from "./activity.ts";
export { LIFECYCLE_CHANNEL } from "./view/events.ts";
export type { LifecycleEvent } from "./view/events.ts";
export { MAIN_HANDLE, parseMention } from "./view/mentions.ts";
export { COMPLETION_CARD_TYPE } from "./view/completion.ts";
