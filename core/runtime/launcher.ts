import { ContractError, FeaturePendingError } from "../errors.ts";
import { isSupportedPiVersion, SUPPORTED_PI_VERSIONS } from "../pi/index.ts";
import type { ManagedExtension, PiHostAdapter, PiHostSession } from "../pi/index.ts";
import type { ManagedScope } from "../sessions/index.ts";
import type { HarnessRuntime, RuntimeLifetime } from "./index.ts";
import { assertManagedScope } from "./scopes.ts";
import { SubagentToolBinding } from "../tools/index.ts";

export interface ManagedLaunchOptions {
  readonly mode: "interactive" | "rpc";
  readonly scope: ManagedScope;
  readonly extensions: readonly ManagedExtension[];
  readonly host: PiHostAdapter;
  /** Must prepare broker, policy, recovery and context filtering BEFORE host.start loads resources. */
  createServices(scope: ManagedScope): Promise<RuntimeLifetime>;
}

export interface ManagedLaunch {
  readonly runtime: HarnessRuntime;
  wait(): Promise<void>;
  close(): Promise<void>;
}

/** Startup orchestration, not a runnable Pi/sandbox backend. There is deliberately no default host. */
export async function launchManaged(options: ManagedLaunchOptions): Promise<ManagedLaunch> {
  assertManagedScope(options.scope);
  if (!isSupportedPiVersion(options.host.version)) throw new ContractError(`Expected reviewed Pi ${SUPPORTED_PI_VERSIONS.join(" or ")}, got ${options.host.version}.`);
  const ids = options.extensions.map((extension) => extension.id);
  if (new Set(ids).size !== ids.length) throw new ContractError("Duplicate managed extension IDs.");
  if (JSON.stringify(ids) !== JSON.stringify(options.scope.configuration.extensionIds)) {
    throw new ContractError("Managed extensions must match the pinned configuration in order.");
  }
  for (const extension of options.extensions) {
    if (extension.implementation !== "ready") throw new FeaturePendingError(extension.id);
  }
  const scope = Object.freeze({
    ...options.scope,
    configuration: Object.freeze({
      ...options.scope.configuration,
      extensionIds: Object.freeze([...options.scope.configuration.extensionIds]),
    }),
  });
  const lifetime = await options.createServices(scope);
  const runtime: HarnessRuntime = Object.freeze({ ...lifetime.services, apiVersion: 1, scope, events: lifetime.events });
  let session: PiHostSession | undefined;
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      const errors: unknown[] = [];
      for (const cleanup of [() => session?.close(), () => lifetime.services.runners.closeAll(), () => lifetime.dispose()]) {
        try { await cleanup(); } catch (error) { errors.push(error); }
      }
      if (errors.length) throw new AggregateError(errors, "Managed launch cleanup failed.");
    })();
    return closing;
  };
  try {
    // Per-launch reserved-name binding: the registrar goes only to the subagents feature.
    const subagentTools = new SubagentToolBinding();
    session = await options.host.start({
      mode: options.mode,
      scope,
      runtime,
      subagentTools,
      extensions: options.extensions.map((extension) => ({
        name: extension.id,
        factory: (pi) => {
          if (closing) throw new ContractError("Managed runtime is closed.");
          return extension.forManagedStartup(runtime, extension.id === "subagents"
            ? { subagentTools, claimSubagentRegistrar: () => subagentTools.claimRegistrar() }
            : { subagentTools })(pi);
        },
      })),
      nativeOptions: { noTools: "all", tools: [] },
      startupPolicy: {
        resourceDiscovery: "disabled",
        resources: "explicit-policy-readable-only",
        hostShell: "forbidden",
        indirectTools: "disabled-until-policy-backed",
        restoredContext: "policy-filtered-before-model",
        nativeFileAttachments: "disabled-or-intercepted-before-read",
      },
    });
  } catch (error) {
    try { await close(); } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Managed startup and cleanup failed.");
    }
    throw error;
  }
  return { runtime, wait: () => session!.wait(), close };
}
