import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import type { AgentSession, CreateAgentSessionOptions, ExtensionAPI, ResourceLoader, RpcCommand } from "@earendil-works/pi-coding-agent";
import { PI_VERSION, SUPPORTED_PI_VERSIONS } from "../../core/pi/index.ts";
import { assertSdkVersion, assertSdkVersionPair, SDK_VERSION } from "../../core/pi/sdk.ts";

/** Compiled against installed declarations; never starts a model. */
export function verifyPinnedPiSurface(pi: ExtensionAPI, session: AgentSession, loader: ResourceLoader): CreateAgentSessionOptions {
  pi.on("agent_settled", (event) => { void event.aborted; });
  pi.on("input", (event) => ({ action: "transform", text: event.text }));
  pi.on("user_bash", () => ({ result: { output: "blocked", exitCode: 1, cancelled: false, truncated: false } }));
  pi.setActiveTools([]);
  pi.sendUserMessage("steer", { deliverAs: "steer", expandPromptTemplates: false });
  void session.prompt("follow up", { streamingBehavior: "followUp", expandPromptTemplates: false });
  void session.clearQueue();
  void session.abort();
  const commands: RpcCommand[] = [
    { id: "prompt-1", type: "prompt", message: "text", streamingBehavior: "steer" },
    { id: "queue-1", type: "clear_queue" },
    { id: "abort-1", type: "abort" },
  ];
  void commands;
  return { noTools: "all", tools: [], resourceLoader: loader };
}

test("Pi compatibility: distributed manifest declares host SDK only as peer *", async () => {
  const manifest = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")) as {
    dependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
  };
  assert.equal(manifest.dependencies?.["@earendil-works/pi-coding-agent"], undefined);
  assert.equal(manifest.peerDependencies?.["@earendil-works/pi-coding-agent"], "*");
});

test("Pi compatibility: actual SDK export and manifest match an exact reviewed version", async () => {
  const entry = import.meta.resolve("@earendil-works/pi-coding-agent");
  const manifest = JSON.parse(await readFile(new URL("../package.json", entry), "utf8")) as { name: string; version: string };
  assert.equal(manifest.name, "@earendil-works/pi-coding-agent");
  assert.equal(manifest.version, SDK_VERSION);
  await assertSdkVersion();
});

test("Pi compatibility: only reviewed exact SDK pairs pass", () => {
  assert.equal(PI_VERSION, "1.4.0");
  assert.deepEqual(SUPPORTED_PI_VERSIONS, ["1.4.0", "1.6.0"]);
  for (const version of SUPPORTED_PI_VERSIONS) assert.doesNotThrow(() => assertSdkVersionPair(version, version));
  for (const version of ["1.5.0", "1.6.1", "1.6.0-beta.1", "2.0.0", "v1.6.0", undefined, 10600]) {
    assert.throws(() => assertSdkVersionPair(version, version), /exact reviewed Pi version/);
  }
  assert.throws(() => assertSdkVersionPair("1.4.0", "1.6.0"), /matching SDK export and manifest/);
  assert.throws(() => assertSdkVersionPair("1.6.0", "1.4.0"), /matching SDK export and manifest/);
});
