import { fileURLToPath } from "node:url";
import { createEventChannel } from "../../core/events.ts";
import type { EventChannel } from "../../core/events.ts";
import type { PolicySnapshot } from "../../core/policy/index.ts";
import type { HarnessEvents, HarnessRuntime, HarnessServices, RuntimeLifetime } from "../../core/runtime/index.ts";
import type { AgentRecord, ManagedScope } from "../../core/sessions/index.ts";

export function testScope(): ManagedScope {
  return {
    configuration: {
      id: "test-config", revision: "config-1",
      launcherPath: fileURLToPath(new URL("../../core/runtime/launcher.ts", import.meta.url)),
      projectDirectory: fileURLToPath(new URL("../../", import.meta.url)),
      privateStoreDirectory: fileURLToPath(new URL("../../.test-tmp/private", import.meta.url)),
      extensionIds: ["sandbox"],
    },
    rootAgentId: "root", agentId: "root", workingCopyId: "root-copy", policyRevision: "policy-1",
  };
}

export function testPolicy(): PolicySnapshot {
  return {
    schemaVersion: 1, agentId: "root", revision: "policy-1", profileId: "minimal",
    toolIds: [], read: [], write: [], command: "deny", commandNetwork: "off",
  };
}

export function testAgent(): AgentRecord {
  return {
    id: "root", level: 1, task: "test", model: { provider: "scripted", id: "test" },
    workspaceId: "workspace", workingCopyId: "root-copy", session: { id: "pi-root", file: "private/root.jsonl" },
    profileId: "minimal", policyRevision: "policy-1", status: "idle", updatedAt: "2026-01-01T00:00:00Z",
  };
}

/** Tests only: every unconfigured service access throws, never silently succeeds. */
export function unavailableService<T extends object>(name: string): T {
  return new Proxy({} as T, {
    get(_target, property) { throw new Error(`Unconfigured test service: ${name}.${String(property)}`); },
  });
}

export function testServices(overrides: Partial<HarnessServices> = {}): HarnessServices {
  return {
    workspace: unavailableService("workspace"), policy: unavailableService("policy"),
    sessions: unavailableService("sessions"), approvals: unavailableService("approvals"),
    runners: unavailableService("runners"), transcripts: unavailableService("transcripts"),
    attachments: unavailableService("attachments"), tools: unavailableService("tools"),
    commands: unavailableService("commands"), journal: unavailableService("journal"),
    ...overrides,
  };
}

export function testRuntime(): { runtime: HarnessRuntime; channel: EventChannel<HarnessEvents> } {
  const channel = createEventChannel<HarnessEvents>();
  return { runtime: { apiVersion: 1, scope: testScope(), events: channel.source, ...testServices() }, channel };
}

export function testLifetime(services: HarnessServices, dispose: () => Promise<void> = async () => {}): RuntimeLifetime {
  return { services, events: createEventChannel<HarnessEvents>().source, dispose };
}
