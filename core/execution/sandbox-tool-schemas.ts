import type { JsonObject } from "../types.ts";
import { frozenJson } from "./registry.ts";
import { SANDBOX_APPROVAL_SCHEMA } from "./sandbox-approval.ts";
import type { SANDBOX_TOOL_IDS } from "./tools.ts";

const string = { type: "string" };
const integer = { type: "integer", minimum: 1 };
const common = { rootId: string, path: string, maxBytes: { ...integer, maximum: 1048576 } };
function schema(properties: JsonObject, required: string[] = []): JsonObject {
  return { type: "object", properties, required, additionalProperties: false };
}
export const SANDBOX_TOOL_SCHEMAS: Readonly<Record<typeof SANDBOX_TOOL_IDS[number], JsonObject>> = frozenJson({
  read: schema({ ...common, startLine: integer, endLine: integer }, ["path"]),
  list: schema({ ...common, limit: { ...integer, maximum: 1000 } }),
  search: schema({ ...common, query: string, limit: { ...integer, maximum: 1000 } }, ["query"]),
  write: schema({ rootId: string, path: string, content: string }, ["path", "content"]),
  edit: schema({ ...common, oldText: string, newText: string }, ["path", "oldText", "newText"]),
  bash: schema({ sandboxApproval: SANDBOX_APPROVAL_SCHEMA, rootId: string, command: string, timeout: { ...integer, maximum: 300 }, timeoutMs: { ...integer, maximum: 300000 }, maxOutputBytes: { ...integer, maximum: 1048576 }, network: { type: "string", enum: ["off", "approved"] } }, ["command"]),
});

