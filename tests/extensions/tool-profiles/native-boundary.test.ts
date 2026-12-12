import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createAgentSessionFromServices, createAgentSessionServices, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { offlineModels, until } from "../../core/runner-fixtures.ts";
import profiles, { NATIVE_PROFILES_REQUEST } from "../../../extensions/tool-profiles/index.ts";
import { getNativeCoordinator } from "../../../core/pi/native-coordinator.ts";

test("stock SDK keeps native follow-ups on the running profile and applies the last choice before a deferred new prompt", { timeout: 20000 }, async () => {
  const parent = join(process.cwd(), ".test-tmp");
  await mkdir(parent, { recursive: true });
  const cwd = await mkdtemp(join(parent, "native-profile-boundary-"));
  const offline = await offlineModels();
  let pi!: ExtensionAPI;
  let sendAfterSettlement = false;
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
  const agentDir = join(cwd, "config");
  const services = await createAgentSessionServices({ cwd, agentDir, settingsManager, modelRuntime: offline.models,
    resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [api => {
        pi = api;
        profiles(api);
        api.on("agent_settled", () => {
          if (!sendAfterSettlement) return;
          sendAfterSettlement = false;
          api.sendUserMessage("fresh extension-owned follow-up");
        });
      }],
    },
  });
  const model = offline.models.getModel("anthropic", "claude-opus-4-6")!;
  const { session } = await createAgentSessionFromServices({ services, model, sessionManager: SessionManager.create(cwd, join(cwd, "sessions")) });
  const request = (id: string) => new Promise<object>(reply => pi.events.emit(NATIVE_PROFILES_REQUEST, { type: "set", id, reply }));
  const loadouts: boolean[] = [];
  const stream = offline.models.streamSimple;
  offline.models.streamSimple = (model, context, options) => {
    loadouts.push(session.getActiveToolNames().includes("write"));
    return stream(model, context, options);
  };
  try {
    await session.bindExtensions({ mode: "rpc" });
    assert.equal(getNativeCoordinator(pi).state, "ready", String(getNativeCoordinator(pi).error));
    assert.deepEqual(await request("ask"), { selectedId: "ask", name: "Ask" });
    offline.hold = true;
    const running = session.prompt("initial");
    await until(() => offline.pending.length === 1);
    await session.followUp("host-owned queued message");
    assert.deepEqual(await request("write"), { selectedId: "ask", name: "Ask", queuedId: "write", queuedName: "Write" });
    assert.deepEqual(await request("ask"), { selectedId: "ask", name: "Ask" });
    await request("minimal");
    await request("write");
    assert.equal(session.getActiveToolNames().includes("write"), false);
    sendAfterSettlement = true;
    offline.releaseAll();
    await running;
    assert.deepEqual(loadouts, [false, false, true]);

    await session.prompt("/profile duplicate ask Temporary");
    const listed = await new Promise<{ choices: { id: string; name: string }[] }>(reply => pi.events.emit(NATIVE_PROFILES_REQUEST, { type: "list", reply }));
    const customId = listed.choices.find(choice => choice.name === "Temporary")!.id;
    offline.hold = true;
    const secondRun = session.prompt("queue a profile that will disappear");
    await until(() => offline.pending.length === 1);
    await request(customId);
    await rm(join(cwd, ".harness", "tool-profiles.json"));
    sendAfterSettlement = true;
    offline.releaseAll();
    await secondRun;
    assert.deepEqual(loadouts, [false, false, true, true], "invalid queued choice blocks a fresh deferred prompt");
    assert.deepEqual(session.getActiveToolNames(), [], "failed activation fences tools");
    const blocked = await new Promise<{ selectedId: string; queuedId: string; blocked: string }>(reply => pi.events.emit(NATIVE_PROFILES_REQUEST, { type: "list", reply }));
    assert.equal(blocked.selectedId, "write");
    assert.equal(blocked.queuedId, customId);
    assert.match(blocked.blocked, /unknown profile/u);
    await session.prompt("still blocked");
    assert.equal(offline.requests, 4);
    await request("ask");
    await session.prompt("after repair");
    assert.deepEqual(loadouts, [false, false, true, true, false]);
  } finally {
    offline.releaseAll();
    await getNativeCoordinator(pi).dispose();
    session.dispose();
    await rm(cwd, { recursive: true, force: true });
  }
});
