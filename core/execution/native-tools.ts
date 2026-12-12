import path from "node:path";
import { createReadToolDefinition, createWriteToolDefinition, createEditToolDefinition, createBashToolDefinition, createPowerShellToolDefinition, createGrepToolDefinition, createFindToolDefinition, createLsToolDefinition } from "@earendil-works/pi-coding-agent";

import { ContractError } from "../errors.ts";
import type { JsonObject } from "../types.ts";
import type { PolicyBackedTool } from "../tools/index.ts";
import { createSandboxTools, type SandboxToolsOptions } from "./tools.ts";

export const nativeDefinitions = [createReadToolDefinition("."), createWriteToolDefinition("."), createEditToolDefinition("."), createBashToolDefinition("."), createPowerShellToolDefinition("."), createGrepToolDefinition("."), createFindToolDefinition("."), createLsToolDefinition(".")];

function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
export function validateNativeArguments(schema: unknown, input: JsonObject): boolean {
  const check = (shape: unknown, value: unknown): boolean => {
    if (!record(shape)) return false;
    if (shape.type === "object") {
      if (!record(value) || !record(shape.properties)) return false;
      const properties = shape.properties;
      if (Array.isArray(shape.required) && shape.required.some(key => typeof key !== "string" || value[key] === undefined)) return false;
      return Object.entries(value).every(([key, child]) => check(properties[key], child));
    }
    if (shape.type === "array") return Array.isArray(value) && value.every(child => check(shape.items, child));
    return typeof value === shape.type && (typeof value !== "number" || Number.isFinite(value));
  };
  return check(schema, input);
}

/** Native names authorize as themselves, never as an alias with broader profile permissions. */
export function createNativeSandboxTools(options: SandboxToolsOptions): readonly PolicyBackedTool[] {
  const legacy = new Map(createSandboxTools(options).map(tool => [tool.capability.id, tool]));
  const routes: Record<string, string> = { grep: "search", find: "list", ls: "list", powershell: "bash" };
  return [...nativeDefinitions.map(definition => {
    const id = definition.name;
    const base = legacy.get(routes[id] ?? id)!;
    const adapt = (input: JsonObject): JsonObject => {
      if (!validateNativeArguments(definition.parameters, input)) throw new ContractError(`Invalid native ${id} arguments.`);
      if (id === "powershell") throw new ContractError("PowerShell is unsupported by the sandbox backend; no host fallback is available.");
      const args = { ...input };
      // Native absolute paths are deliberately not mapped to host paths. Only staged relative paths.
      if (args.path === ".") args.path = "";
      if (typeof args.path === "string" && (path.isAbsolute(args.path) || args.path.startsWith("~"))) throw new ContractError("Use a staged root-relative path, not a host path.");
      if (id === "read") {
        if (args.offset !== undefined || args.limit !== undefined) {
          const start = Number(args.offset ?? 1), limit = Number(args.limit ?? 1000000);
          if (!Number.isSafeInteger(start) || start < 1 || !Number.isSafeInteger(limit) || limit < 1) throw new ContractError("Invalid native read range.");
          args.startLine = start; args.endLine = start + limit - 1;
        }
        delete args.offset; delete args.limit;
      }
      if (id === "grep") {
        // The shared gateway bounds reads and authorizes each returned file separately.
        args.query = args.pattern!; delete args.pattern;
        args.nativeGrep = true;
      }
      if (id === "find") { args.fileGlob = args.pattern!; delete args.pattern; }
      if (id === "ls") args.directoryEntries = true;
      return args;
    };
    return {
      capability: { ...base.capability, id },
      async describeOperation(agentId, args) { return { ...await base.describeOperation(agentId, adapt(args)), toolId: id }; },
      execute(authorization, args, cancellation) { return base.execute(authorization, adapt(args), cancellation); },
    } satisfies PolicyBackedTool;
  }), legacy.get("list")!, legacy.get("search")!];
}
