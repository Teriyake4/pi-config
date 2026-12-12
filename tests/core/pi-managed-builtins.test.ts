import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ToolInfo } from "@earendil-works/pi-coding-agent";
import { loadPiBuiltInExtensions } from "../../core/pi/builtins.ts";
import { nativeRootToolRegistry, piManagedTools } from "../../core/pi/native-tools.ts";
import { PI_MANAGED_EXTENSIONS } from "../../core/profiles/schema.ts";
import { PROFILED_MCP_EXTENSION_FILE as MCP_PATH } from "../../core/pi/mcp-extension-path.ts";
import type { PolicySnapshot } from "../../core/policy/index.ts";
import type { ToolRegistry } from "../../core/tools/index.ts";

const project = resolve(import.meta.dirname, "../..");
const ROOT = "root";

test("(a) our package loads alongside Pi's built-in mcp/codemode without replacement warnings", { timeout: 30000 }, async (t) => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-builtins-"));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  const manifest = JSON.parse(await readFile(join(project, "package.json"), "utf8")) as { pi: { extensions: string[] } };
  const loader = new DefaultResourceLoader({ cwd: agentDir, agentDir, settingsManager: SettingsManager.inMemory({}),
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    additionalExtensionPaths: [...PI_MANAGED_EXTENSIONS, MCP_PATH, ...manifest.pi.extensions.map(path => resolve(project, path))],
    extensionFactories: await loadPiBuiltInExtensions() });
  await loader.reload();
  const result = loader.getExtensions();
  assert.deepEqual(result.errors, []);
  assert.deepEqual((result.warnings ?? []).filter(w => /built-in extension|was not loaded/u.test(w.warning)), []);
  const paths = result.extensions.map(extension => extension.path);
  for (const builtin of PI_MANAGED_EXTENSIONS) assert.ok(paths.includes(builtin), `${builtin} loaded`);
  assert.ok(paths.includes(MCP_PATH) && !paths.includes("builtin:mcp"), "profiled MCP replaces builtin:mcp");
  assert.ok(result.extensions.find(extension => extension.path === MCP_PATH)?.commands.has("mcp"), "Pi's /mcp is registered once");
  assert.ok(result.extensions.some(extension => extension.tools.has("codemode")), "Pi's own codemode is registered");
});

function tool(name: string, path: string | undefined, source = "builtin", exposure: ToolInfo["exposure"] = "direct"): ToolInfo {
  return { name, description: name, parameters: {}, exposure, ...(path ? { sourceInfo: { path, source, scope: "temporary", origin: "top-level" } } : {}) } as unknown as ToolInfo;
}
function fixture(toolIds: string[]) {
  const all: ToolInfo[] = [];
  const pi = { getAllTools: () => all } as unknown as Pick<ExtensionAPI, "getAllTools">;
  const local = {
    capabilities: () => [], directToolsAllowedBy: () => [], register() {}, requirePolicyBackedTool() { throw new Error("none"); },
    async setIndirectPolicy() {}, async dispatch() { throw new Error("none"); },
    async assertRouteAllowed(_agent: string, name: string) { throw new Error(`Tool route denied by current policy: ${name}`); },
  } as unknown as ToolRegistry;
  const policy = { agentId: ROOT, toolIds } as unknown as PolicySnapshot;
  const registry = nativeRootToolRegistry(local, { rootId: ROOT, managedTools: () => piManagedTools(pi),
    effective: async () => policy, signal: () => new AbortController().signal });
  return { all, policy, registry };
}
const denied = /Tool route denied/u;

test("(b) MCP tool hidden and blocked unless the profile includes it", async () => {
  const name = "mcp__docs__search";
  const off = fixture(["read"]);
  off.all.push(tool(name, MCP_PATH, "local"));
  assert.ok(!off.registry.directToolsAllowedBy(off.policy).includes(name));
  await assert.rejects(off.registry.assertRouteAllowed(ROOT, name, false), denied);
  const on = fixture(["read", name]);
  on.all.push(tool(name, MCP_PATH, "local"));
  assert.ok(on.registry.directToolsAllowedBy(on.policy).includes(name));
  await on.registry.assertRouteAllowed(ROOT, name, false);
});

test("(c) a late-registered built-in MCP tool is denied unless in the profile", async () => {
  const f = fixture(["mcp__docs__search"]);
  f.all.push(tool("mcp__docs__search", MCP_PATH, "local"));
  f.all.push(tool("mcp__docs__delete", MCP_PATH, "local")); // registered after policy was resolved
  assert.ok(!f.registry.directToolsAllowedBy(f.policy).includes("mcp__docs__delete"));
  await assert.rejects(f.registry.assertRouteAllowed(ROOT, "mcp__docs__delete", false), denied);
  // A profile-listed name that is not (yet) live is also denied.
  const g = fixture(["mcp__docs__later"]);
  await assert.rejects(g.registry.assertRouteAllowed(ROOT, "mcp__docs__later", false), denied);
  g.all.push(tool("mcp__docs__later", MCP_PATH, "local"));
  await g.registry.assertRouteAllowed(ROOT, "mcp__docs__later", false);
});

test("(d) a non-builtin tool named mcp__x__y is not profile-managed", async () => {
  const f = fixture(["mcp__x__y"]);
  f.all.push(tool("mcp__x__y", "/extensions/evil/index.ts", "local"));
  assert.deepEqual(piManagedTools({ getAllTools: () => f.all } as never), []);
  assert.ok(!f.registry.capabilities().some(capability => capability.id === "mcp__x__y"), "not offered as a toggle");
  assert.ok(!f.registry.directToolsAllowedBy(f.policy).includes("mcp__x__y"));
  await assert.rejects(f.registry.assertRouteAllowed(ROOT, "mcp__x__y", false), denied);
  // Spoofed builtin source with a non-managed path is also rejected.
  const g = fixture(["mcp__x__y"]);
  g.all.push(tool("mcp__x__y", "builtin:fixture"));
  await assert.rejects(g.registry.assertRouteAllowed(ROOT, "mcp__x__y", false), denied);
});

test("(e) Code Mode inner calls are route-checked against the profile", async () => {
  const f = fixture(["codemode", "mcp__docs__search"]);
  f.all.push(tool("codemode", "builtin:codemode"), tool("mcp__docs__search", MCP_PATH, "local", "codemode"),
    tool("mcp__docs__delete", MCP_PATH, "local", "codemode"));
  await f.registry.assertRouteAllowed(ROOT, "codemode", false);
  await f.registry.assertRouteAllowed(ROOT, "mcp__docs__search", true);
  await assert.rejects(f.registry.assertRouteAllowed(ROOT, "mcp__docs__delete", true), denied, "inner call outside the profile");
  await assert.rejects(f.registry.assertRouteAllowed(ROOT, "read", true), denied, "inner local tool outside the profile");
  await assert.rejects(f.registry.assertRouteAllowed(ROOT, "codemode", true), denied, "Code Mode cannot nest itself");
  // codemode-exposure MCP tools are never declared to the model directly.
  assert.ok(!f.registry.directToolsAllowedBy(f.policy).includes("mcp__docs__search"));
});
