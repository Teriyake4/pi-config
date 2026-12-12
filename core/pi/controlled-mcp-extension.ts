import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createProfiledMcpExtension } from "./mcp-extension.ts";
import { installNativeCoordinator } from "./native-coordinator.ts";

/** Controlled `npm start` entry; deliberately distinct from standalone and ACP MCP loading. */
export default async function controlledProfiledMcpExtension(pi: ExtensionAPI): Promise<void> {
  let coordinator: ReturnType<typeof installNativeCoordinator> | undefined;
  await createProfiledMcpExtension({}, () => coordinator)(pi);
  coordinator = installNativeCoordinator(pi);
}
