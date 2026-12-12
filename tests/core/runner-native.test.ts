import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createNativeRunner } from "../../core/pi/runners.ts";
import { createControlledLoader, createControlledSession } from "../../core/pi/sdk.ts";
import { createSessionFile } from "../../core/pi/private.ts";
import { gate, offlineModels, until } from "./runner-fixtures.ts";

const project = fileURLToPath(new URL("../../", import.meta.url));
for (const kind of ["interactive", "rpc"] as const) for (const intent of ["steer", "followUp"] as const) {
  test(`native ${kind}/${intent}: clear+abort does not restore an equal-text message held after native dequeue; delivery uses its persisted entry ID`, { timeout: 15000 }, async (t) => {
    const parent = join(project, ".test-tmp"); await mkdir(parent, { recursive: true });
    const directory = await mkdtemp(join(parent, "runner-native-"));
    const store = join(directory, ".harness"); const file = join(store, "pi", "session.jsonl");
    const offline = await offlineModels(); offline.hold = true;
    const started = gate(), release = gate();
    const errors: string[] = [];
    const loader = await createControlledLoader(directory, [{ name: "native-input-gates", factory(pi) {
      pi.on("input", (event) => event.text === "same prompt" ? { action: "transform", text: "transformed same prompt" } : { action: "continue" });
      pi.on("message_start", async (event) => {
        if (event.message.role === "user" && JSON.stringify(event.message.content).includes("transformed same prompt")) {
          started.open(); await release.promise;
        }
      });
    } }]);
    await createSessionFile(store, file, randomUUID(), directory);
    const manager = SessionManager.open(file);
    const model = offline.models.getModels("anthropic")[0]!;
    const session = await createControlledSession({ cwd: directory, loader, manager, models: offline.models,
      settings: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" }), provider: model.provider, modelId: model.id });
    const receipts: { inputId: string; entryId?: string }[] = [];
    const changes: string[] = [];
    const runner = createNativeRunner({ agentId: "child", kind, session, async cancelFor() {}, async validateTools() {},
      onDeliveredInput(input, entryId) {
        assert.ok(entryId);
        assert.ok(manager.getBranch().some((entry) => entry.type === "message" && entry.id === entryId && entry.message.role === "user"));
        receipts.push({ inputId: input.id, entryId });
      },
    });
    runner.events.subscribe("input", (event) => changes.push(`${event.inputId}:${event.state}`));
    await session.bindExtensions({ mode: "rpc", onError(error) { errors.push(`${error.event}: ${error.error}`); } });
    t.after(async () => { release.open(); offline.releaseAll(); await runner.close(); session.dispose(); await rm(directory, { recursive: true, force: true }); });

    assert.equal((await runner.submit({ id: "initial", text: "first prompt", intent })).disposition, "started");
    await until(() => offline.pending.length === 1 && receipts.length === 1);
    for (const id of ["in-flight", "still-queued"]) {
      assert.equal((await runner.submit({ id, text: "same prompt", intent })).disposition, "queued");
    }
    offline.hold = false; offline.pending.shift()!();
    await started.promise;
    assert.equal((intent === "steer" ? session.getSteeringMessages() : session.getFollowUpMessages()).length, 1);
    assert.ok(!changes.includes("in-flight:delivered"), "an awaited message_start is not persistent delivery");
    const unsent = await runner.clearQueuedInput();
    assert.deepEqual(unsent.map((input) => [input.id, input.text]), [["still-queued", "same prompt"]]);
    assert.deepEqual(await runner.clearQueuedInput(), []);
    assert.ok(!changes.includes("in-flight:cancelled"));
    const stopping = runner.abortAndWait();
    await new Promise((resolve) => setImmediate(resolve));
    release.open(); await stopping;

    assert.deepEqual(changes.filter((change) => change.startsWith("in-flight:")), ["in-flight:queued", "in-flight:delivered"]);
    assert.deepEqual(changes.filter((change) => change.startsWith("still-queued:")), ["still-queued:queued", "still-queued:cancelled"]);
    const receipt = receipts.find((item) => item.inputId === "in-flight"); assert.ok(receipt?.entryId);
    const entries = SessionManager.open(file).getEntries();
    assert.ok(entries.some((entry) => entry.type === "message" && entry.id === receipt.entryId && entry.message.role === "user"));
    assert.equal(entries.filter((entry) => entry.type === "message" && entry.message.role === "user").length, 2);
    assert.deepEqual(errors, []);
  });
}
