import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PassThrough } from "node:stream";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { composeManaged } from "../../core/runtime/composition.ts";
import { createPiHost } from "../../core/pi/host.ts";
import { EXTENSION_IDS } from "../../core/pi/index.ts";
import { RepositoryMapService, repositoryMapAttachment, TreeSitterSymbolIndexer } from "../../extensions/repository-map/index.ts";
import { SEND_ENTRY_TYPE } from "../../extensions/context-attachments/composer.ts";
import type { AttachmentSendManifest } from "../../extensions/context-attachments/composer.ts";
import { offlineModels, until } from "./runner-fixtures.ts";

const project = fileURLToPath(new URL("../../", import.meta.url));
for (const retryId of ["same-id", "new-id"] as const) {
  test(`host all-eight: TypeScript generated map survives native offline auth rejection, then ${retryId} retry sends context once and durably consumes its queue`, { timeout: 15000 }, async (t) => {
    const parent = join(project, ".test-tmp"); await mkdir(parent, { recursive: true });
    const directory = await mkdtemp(join(parent, "host-preflight-abandon-"));
    await writeFile(join(directory, "source.ts"), "export function integrationExample(value: number): number { return value + 1; }\n");
    const offline = await offlineModels(); const contexts: string[] = [];
    const stream = offline.models.streamSimple.bind(offline.models);
    offline.models.streamSimple = (model, context, options) => {
      const users = context.messages.filter((message) => message.role === "user");
      const content = users.at(-1)?.content;
      contexts.push(typeof content === "string" ? content : content?.filter((part) => part.type === "text").map((part) => part.text).join("\n") ?? "");
      return stream(model, context, options);
    };
    // No credentials or provider discovery/network: reject at the SDK's real auth check,
    // after the managed input hook has durably prepared its attachment manifest.
    offline.models.hasConfiguredAuth = () => false;
    offline.models.checkAuth = async () => undefined;
    const input = new PassThrough(); const errors: string[] = [];
    const launch = await composeManaged({ projectDirectory: directory, model: { provider: "anthropic", id: "claude-opus-4-6" }, presentation: "console",
      hostFactory(options) { return createPiHost({ ...options, models: offline.models, input, output: new PassThrough(), diagnostics: new PassThrough(), onExtensionError(error) { errors.push(error.event); } }); },
    });
    t.after(async () => { offline.releaseAll(); await launch.close(); input.end(); await rm(directory, { recursive: true, force: true }); });
    const runtime = launch.runtime; const id = runtime.scope.agentId;
    assert.deepEqual(runtime.scope.configuration.extensionIds, [...EXTENSION_IDS]);
    const map = await new RepositoryMapService({ workspace: runtime.workspace, policy: runtime.policy, indexer: new TreeSitterSymbolIndexer() }).generate(id, 4096);
    assert.match(map.text, /source\.ts/); assert.equal(map.entries.length, 1);
    // The real default indexer honestly falls back to paths when local grammars are absent.
    const generated = await runtime.attachments.storeGenerated(repositoryMapAttachment(map));
    const draft = await runtime.attachments.queueDraftReference!(id, { kind: "generated", attachmentId: generated.id });
    const runner = runtime.runners.for(id); const changes: string[] = [];
    runner.events.subscribe("input", (event) => changes.push(`${event.inputId}:${event.state}`));
    const original = { id: "failed-preflight", text: "explain this TypeScript repository", intent: "followUp" as const };
    await assert.rejects(runner.submit(original), /[Nn]o API key|[Aa]uthentication/);
    const agent = await runtime.sessions.requireAgent(id);
    const failedEntries = SessionManager.open(agent.session.file!).getEntries();
    assert.equal(failedEntries.filter((entry) => entry.type === "message" && entry.message.role === "user").length, 0);
    assert.ok(failedEntries.some((entry) => entry.type === "custom" && entry.customType === SEND_ENTRY_TYPE && (entry.data as AttachmentSendManifest).inputId === original.id));
    assert.deepEqual(changes, ["failed-preflight:cancelled"]);
    assert.deepEqual((await runtime.attachments.draftReferences!(id)).map((item) => item.id), [draft.id]);
    assert.equal(offline.requests, 0); assert.equal(agent.activeRunId, undefined);

    // Deliberately retry immediately after rejection: no polling, sleeps or fixture-driven
    // cancellation to conceal an asynchronous release/manifest-rehydration race.
    offline.models.hasConfiguredAuth = () => true;
    const retry = { ...original, id: retryId === "same-id" ? original.id : "retry-new-id" };
    assert.equal((await runner.submit(retry)).disposition, "started");
    await until(async () => (await runtime.sessions.requireAgent(id)).status === "completed" && (await runtime.attachments.draftReferences!(id)).length === 0);
    assert.equal(offline.requests, 1); assert.equal(contexts.length, 1);
    assert.equal(contexts[0]!.split(map.text).length - 1, 1, "the successful prompt must contain exactly one authorized map body");
    const durable = JSON.parse(await readFile(join(runtime.scope.configuration.privateStoreDirectory, "context-attachments", "metadata.json"), "utf8")) as { drafts: unknown[]; sends: { sendId: string; piEntryId?: string }[] };
    assert.deepEqual(durable.drafts, []);
    const entries = SessionManager.open(agent.session.file!).getEntries();
    const users = entries.filter((entry) => entry.type === "message" && entry.message.role === "user");
    assert.equal(users.length, 1);
    assert.ok(durable.sends.some((send) => send.piEntryId === users[0]!.id));
    const canonicalText = users.map((entry) => entry.type === "message" && entry.message.role === "user"
      ? typeof entry.message.content === "string" ? entry.message.content : entry.message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n") : "").join("\n");
    assert.ok(!canonicalText.includes(map.text), "native canonical user entries retain references, never attachment bodies");

    assert.equal((await runner.submit({ id: "ordinary-after-retry", text: "another ordinary prompt", intent: "followUp" })).disposition, "started");
    await until(async () => (await runtime.sessions.requireAgent(id)).status === "completed" && offline.requests === 2);
    assert.ok(!contexts[1]!.includes(map.text), "consumed generated context must not be attached again to a later user prompt");
    assert.deepEqual(await runtime.attachments.draftReferences!(id), []);
    assert.deepEqual(errors, []);
  });
}
