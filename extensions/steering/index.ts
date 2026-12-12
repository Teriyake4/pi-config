import { VERSION } from "@earendil-works/pi-coding-agent";
import { defineManagedExtension } from "../../core/pi/index.ts";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, NativeRegistration } from "../../core/pi/index.ts";
import type { HarnessRuntime } from "../../core/runtime/index.ts";
import type { NativeHostPorts } from "../../core/runtime/native-services.ts";
import type { InputReceipt } from "../../core/sessions/index.ts";
import { createSteeringController, errorMessage } from "./controller.ts";
import { createNativeQueue, QUEUE_KEY } from "./native-queue.ts";
import type { InterruptionResult, NativeSubmission, SteeringController } from "./controller.ts";

export { createSteeringController } from "./controller.ts";
export type { InputState, InterruptionFailure, InterruptionResult, NativeSubmission, SteeringActions, SteeringController, SteeringEvents, TrackedInput } from "./controller.ts";

export function parseArguments(text: string, needsText: boolean): { readonly text: string } {
  if (/^\s*--agent(?:\s|$|=)/.test(text)) throw new Error("Agent selectors are not supported by steering commands.");
  if (needsText && !text.trim()) throw new Error("Expected input text");
  if (!needsText && text.trim()) throw new Error("Usage: /interrupt");
  return { text };
}

interface Binding {
  readonly runtime: HarnessRuntime;
  readonly controller: SteeringController<InputReceipt | NativeSubmission>;
  readonly native?: NativeHostPorts;
  context?: ExtensionContext;
  reportedObserverErrors: number;
  isCurrent(): boolean;
  requireCurrent(ctx: ExtensionContext): void;
  dispose(): void;
}

function bind(runtime: HarnessRuntime, current: () => boolean, native?: NativeHostPorts): Binding {
  const controller = native ? createSteeringController(runtime, native) : createSteeringController(runtime);
  let active = true;
  const binding: Binding = {
    runtime, controller, ...(native ? { native, context: native.context } : {}), reportedObserverErrors: 0,
    isCurrent: () => active && current() && !native?.signal.aborted,
    requireCurrent(ctx) {
      if (!binding.isCurrent()) throw new Error("Steering binding is stale or shut down");
      if (native && (ctx.sessionManager.getSessionId() !== native.binding.id ||
          ctx.sessionManager.getSessionFile() !== native.binding.file)) throw new Error("Native steering context is stale");
    },
    dispose() {
      if (!active) return;
      active = false;
      unsubscribeInput();
      unsubscribeSubmission();
      controller.dispose();
      const ctx = binding.context;
      if (current() && ctx?.mode === "tui" && ctx.hasUI && (!native ||
          (ctx.sessionManager.getSessionId() === native.binding.id && ctx.sessionManager.getSessionFile() === native.binding.file))) {
        ctx.ui.setStatus("steering", undefined);
      }
    },
  };
  function status(text: string): void {
    if (binding.isCurrent() && binding.context?.mode === "tui" && binding.context.hasUI) binding.context.ui.setStatus("steering", text);
  }
  const unsubscribeInput = controller.events.subscribe("input", (input) => status(`${input.agentId} ${input.id}: ${input.state}`));
  const unsubscribeSubmission = controller.events.subscribe("submission", (submission) => {
    status(`${submission.agentId} request ${submission.requestId}: submitted (delivery unconfirmed)`);
  });
  return binding;
}

function registerCommands(pi: ExtensionAPI, resolve: (ctx: ExtensionCommandContext) => Binding): void {
  function notify(binding: Binding, ctx: ExtensionCommandContext, text: string, kind: "info" | "warning" | "error"): void {
    if (binding.isCurrent() && ctx.hasUI) ctx.ui.notify(text, kind);
  }

  async function command(ctx: ExtensionCommandContext, action: (binding: Binding) => Promise<void>): Promise<void> {
    // Readiness/identity failures reject even when UI exists; never fall back to a retained runtime.
    const binding = resolve(ctx);
    binding.requireCurrent(ctx);
    binding.context = ctx;
    try {
      await action(binding);
      if (binding.native) binding.requireCurrent(ctx);
    } catch (error) {
      if (!ctx.hasUI || !binding.isCurrent()) throw error;
      notify(binding, ctx, errorMessage(error), "error");
    }
    for (const error of binding.controller.observerErrors.slice(binding.reportedObserverErrors)) {
      notify(binding, ctx, `Steering observer failed: ${errorMessage(error)}`, "warning");
    }
    binding.reportedObserverErrors = binding.controller.observerErrors.length;
  }

  for (const [name, intent] of [["steer", "steer"], ["follow-up", "followUp"]] as const) {
    pi.registerCommand(name, {
      description: `${name === "steer" ? "Steer at the next native decision boundary" : "Follow up after the current task"}: <text>`,
      handler: (args, ctx) => command(ctx, async (binding) => {
        const parsed = parseArguments(args, true);
        const receipt = await binding.controller.sendInput({ ...parsed, intent });
        if (binding.native) binding.requireCurrent(ctx);
        if ("acknowledgement" in receipt) {
          notify(binding, ctx, `${receipt.agentId}: request ${receipt.requestId} submitted to Pi (${receipt.intent}); delivery unconfirmed`, "info");
        } else {
          notify(binding, ctx, `${receipt.agentId}: input ${receipt.id} ${receipt.disposition}`, "info");
        }
      }),
    });
  }

  pi.registerCommand("interrupt", {
    description: "Interrupt the current agent (Pi retains control of its native queues)",
    handler: (args, ctx) => command(ctx, async (binding) => {
      parseArguments(args, false);
      const { runtime, controller } = binding;
      const rootEditor = !binding.native && runtime.scope.agentId === runtime.scope.rootAgentId && ctx.mode === "tui" && ctx.hasUI;
      const sessionId = rootEditor ? ctx.sessionManager.getSessionId() : undefined;
      const editorBefore = rootEditor ? ctx.ui.getEditorText() : undefined;
      const result = await controller.interrupt();
      if (binding.native) binding.requireCurrent(ctx);
      if (binding.isCurrent() && rootEditor && result.queueOwnership !== "pi" && result.aborted && result.unsent.length > 0 &&
          result.sessionId === sessionId && ctx.sessionManager.getSessionId() === sessionId &&
          ctx.isIdle() && ctx.ui.getEditorText() === editorBefore) {
        // Managed runners return exact unsent input; the native root never enters this branch.
        ctx.ui.setEditorText([editorBefore, ...result.unsent.map((input) => input.text)].filter((text) => text !== "").join("\n\n"));
      }
      const summary = interruptionSummary(result);
      if (result.failures.length > 0 && !ctx.hasUI) throw new Error(summary);
      notify(binding, ctx, summary, result.failures.length > 0 ? "warning" : "info");
    }),
  });
}

const registerNative: NativeRegistration = (pi, native) => {
  let current: Binding | undefined;
  let queue: ReturnType<typeof createNativeQueue> | undefined;
  pi.on("input", (event, ctx) => queue?.capture(event, ctx));
  pi.on("agent_start", (_event, ctx) => { queue?.started(ctx); });
  pi.on("agent_settled", (event, ctx) => { queue?.settled(event.aborted, ctx); });
  if (VERSION === "1.6.0") pi.registerShortcut(QUEUE_KEY, {
    description: "Manage unsent follow-ups: edit, cancel, steer, or interrupt and send",
    handler: (ctx) => queue?.open(ctx),
  });
  native.onLifecycle({
    ready(runtime, host) {
      const binding = bind(runtime, () => current === binding, host);
      current = binding;
      const ownedQueue = VERSION === "1.6.0" && host.context.mode === "tui" && host.context.hasUI
        ? createNativeQueue(pi, (ctx) => binding.isCurrent() && ctx.mode === "tui" && ctx.hasUI &&
            ctx.sessionManager.getSessionId() === host.binding.id && ctx.sessionManager.getSessionFile() === host.binding.file,
          async () => {
            const result = await binding.controller.interrupt(undefined, { preserveNativePending: true });
            if (!result.aborted || result.failures.length) throw new Error(interruptionSummary(result));
          }) : undefined;
      queue = ownedQueue;
      const invalidate = (): void => {
        binding.dispose();
        if (queue === ownedQueue) {
          queue = undefined;
          ownedQueue?.dispose(host.context);
        }
      };
      host.signal.addEventListener("abort", invalidate, { once: true });
      if (host.signal.aborted) invalidate();
      return () => {
        host.signal.removeEventListener("abort", invalidate);
        try { invalidate(); }
        finally { if (current === binding) current = undefined; }
      };
    },
  });
  registerCommands(pi, (ctx) => {
    const runtime = native.requireRuntime(ctx);
    if (!current || current.runtime !== runtime) throw new Error("Native steering binding is stale or not ready");
    return current;
  });
};

export default defineManagedExtension("steering", (pi, runtime) => {
  const binding = bind(runtime, () => true);
  const unsubscribeStart = pi.on("session_start", (_event, ctx) => { binding.context = ctx; });
  const unsubscribeShutdown = pi.on("session_shutdown", () => {
    binding.dispose();
    unsubscribeStart();
    unsubscribeShutdown();
  });
  registerCommands(pi, () => binding);
}, registerNative);

function interruptionSummary(result: InterruptionResult): string {
  const status = result.recorded ? "interrupted" : result.aborted ? "stopped; interruption not recorded" : "stop not acknowledged";
  const draft = result.unsent.length > 0
    ? `; ${result.unsent.length} unsent input(s) ${result.draftSaved ? "saved to agent draft" : "NOT saved (retained in interruption result)"}` : "";
  const queues = result.queueOwnership === "pi" ? "; native queues remain Pi-owned; no native queue was extracted or restored" : "";
  const failures = result.failures.map(({ stage, error }) => `${stage}: ${errorMessage(error)}`).join("; ");
  return `${result.agentId}: ${status}${draft}${queues}${failures ? `; partial cleanup — ${failures}` : ""}`;
}
