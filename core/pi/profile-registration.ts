import type { ExtensionAPI, ExtensionContext } from "./index.ts";
import type { HarnessRuntime } from "../runtime/index.ts";
import type { ToolProfile } from "../policy/index.ts";

export interface ProfileController {
  reopen(): Promise<{ selected: ToolProfile }>;
  command(args: string): Promise<string>;
  describe(): Promise<string>;
}

/** Registration glue only; the feature controller and injected store own all profile logic. */
export function registerManagedProfiles(pi: ExtensionAPI, runtime: HarnessRuntime, controller: ProfileController, options: { startup?: () => Promise<{ selected: ToolProfile }> } = {}): void {
  let context: ExtensionContext | undefined;
  const report = (error: unknown, ctx: ExtensionContext): void => {
    if (ctx.hasUI) {
      ctx.ui.setStatus("tool-profiles", "Profile: blocked");
      ctx.ui.notify(error instanceof Error ? error.message : "Profile operation failed.", "error");
    }
    if (error instanceof AggregateError) ctx.shutdown();
  };
  const off = runtime.events.subscribe("policy.changed", (policy) => {
    if (policy.agentId === runtime.scope.agentId && context?.hasUI) context.ui.setStatus("tool-profiles", `Profile: ${policy.profileId}`);
  });
  pi.on("session_start", async (_event, ctx) => {
    context = ctx;
    try {
      const active = await (options.startup ? options.startup() : controller.reopen());
      if (ctx.hasUI) ctx.ui.setStatus("tool-profiles", `Profile: ${active.selected.name} [${active.selected.id}]`);
    } catch (error) { report(error, ctx); throw error; }
  });
  pi.registerCommand("profile", {
    description: "Show, list, switch, create, duplicate, or reload managed tool profiles",
    async handler(args, ctx) {
      context = ctx;
      try {
        const text = await controller.command(args);
        if (ctx.hasUI) { ctx.ui.notify(text, "info"); ctx.ui.setStatus("tool-profiles", (await controller.describe()).split("\n")[0]); }
      } catch (error) { report(error, ctx); }
    },
  });
  pi.on("session_shutdown", () => { off(); context = undefined; });
}
