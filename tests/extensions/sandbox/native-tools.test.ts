import test from "node:test";
import assert from "node:assert/strict";
import { createNativeSandboxToolRegistry } from "../../../extensions/sandbox/index.ts";
import { nativeDefinitions, validateNativeArguments } from "../../../extensions/sandbox/native-tools.ts";
import { memoryServices, blob } from "./fixtures.ts";

function setup() {
  const services = memoryServices();
  const tools = createNativeSandboxToolRegistry({ ...services, async putBlob(bytes) { const reference = blob(bytes); services.blobs.set(reference.id, bytes); return reference; } });
  services.current = { ...services.current, toolIds: tools.capabilities().map(tool => tool.id) };
  return { ...services, tools, services };
}
test("native routes reuse SDK schemas and preserve legacy aliases", async () => {
  const { tools, services } = setup();
  for (const definition of nativeDefinitions) assert.ok(tools.requirePolicyBackedTool(definition.name));
  assert.equal(validateNativeArguments(nativeDefinitions[0]!.parameters, { path: "file.txt", offset: "1" }), false);
  assert.equal(validateNativeArguments(nativeDefinitions[0]!.parameters, { path: "file.txt", offset: 2, limit: 1 }), true);
  assert.equal((await tools.dispatch("root", "read", { path: "file.txt", offset: 2, limit: 1 })).text, "two needle");
  assert.match((await tools.dispatch("root", "grep", { pattern: "NEED.*", ignoreCase: true })).text, /file.txt:2:two needle/);
  assert.equal(services.requests.find(r => r.toolId === "grep")?.operation, "search");
  assert.equal((await tools.dispatch("root", "find", { pattern: "**/*.txt" })).text, "file.txt\nsrc/other.txt");
  assert.equal((await tools.dispatch("root", "ls", {})).text, "file.txt\nsrc/");
  assert.match((await tools.dispatch("root", "search", { query: "needle" })).text, /needle/);
  await tools.dispatch("root", "edit", { path: "file.txt", edits: [{ oldText: "one", newText: "ONE" }, { oldText: "two", newText: "TWO" }] });
  assert.match(services.files.get("file.txt")!, /^ONE/);
});
test("unsupported shell, host paths, malformed schemas and profile alias substitution fail closed", async () => {
  const { tools, services } = setup();
  await assert.rejects(tools.dispatch("root", "powershell", { command: "echo unsafe" }), /unsupported/);
  await assert.rejects(tools.dispatch("root", "read", { path: "/etc/passwd" }), /staged/);
  await assert.rejects(tools.dispatch("root", "read", { path: "file.txt", offset: 0 }), /range/);
  await assert.rejects(tools.dispatch("root", "bash", { command: "echo", unexpected: true }), /arguments/);
  services.current = { ...services.current, toolIds: ["search"] };
  await assert.rejects(tools.dispatch("root", "grep", { pattern: "needle" }), /denied/);
  assert.equal(services.commandsRun.length, 0);
});
test("native indirect authorization rechecks every call", async () => {
  const { tools, services } = setup();
  await tools.setIndirectPolicy("root", services.current);
  await tools.dispatchIndirect("root", "ls", {});
  services.current = { ...services.current, revision: "changed" };
  await assert.rejects(tools.dispatchIndirect("root", "ls", {}), /route denied/);
});
