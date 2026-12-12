import assert from "node:assert/strict";
import test from "node:test";
import type { AttachmentService, GeneratedAttachment, QueuedDraftReference } from "../../../core/attachments/index.ts";

import type { ExtensionAPI, ExtensionCommandContext } from "../../../core/pi/index.ts";
import extension, { authorizeRepositoryMapAttachment, createRepositoryMapExtension } from "../../../extensions/repository-map/index.ts";
import type { RepositoryMapOptions } from "../../../extensions/repository-map/index.ts";
import { chars, fixture, identity, key } from "./fixtures.ts";
import { unavailableService } from "../../helpers/runtime.ts";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { registerGeneratedDraftEditor } from "../../../core/pi/attachment-draft.ts";

type Command = Parameters<ExtensionAPI["registerCommand"]>[1];

// Shared-service contract fixture, NOT the sibling implementation or a live Pi composer.
async function commandFixture(options: RepositoryMapOptions = {}, useQueue = true, useDefault = false) {
  const f = fixture(); f.put("dirty.ts", "Dirty"); f.put("new unsupported file.sql", "select 1");
  const order: string[] = [];
  const stored: Omit<GeneratedAttachment, "id">[] = [];
  const generated = new Map<string, GeneratedAttachment>();
  const queued: QueuedDraftReference[] = [];
  const drafts: QueuedDraftReference[] = [];
  const notices: { text: string; type: string | undefined }[] = [];
  let command: Command | undefined;
  let shutdown: (() => void) | undefined;
  let preview = "";
  let confirm: () => boolean | Promise<boolean> = () => true;
  let onStore = () => {};
  const events = createEventBus();
  let draft = "Explain this";
  const draftLines: string[] = [];
  const pi = {
    events,
    registerCommand(name: string, value: Command) { assert.equal(name, "repo-map"); command = value; },
    on(name: string, callback: () => void) { assert.equal(name, "session_shutdown"); shutdown = callback; return () => {}; },
  } as unknown as ExtensionAPI;
  const attachments: AttachmentService = {
    ...unavailableService<AttachmentService>("attachments"),
    async storeGenerated(input) {
      order.push("store"); stored.push(input); onStore();
      const attachment = structuredClone({ ...input, id: "service-issued-id" });
      generated.set(attachment.id, attachment); return structuredClone(attachment);
    },
    async draftReferences() { return structuredClone(drafts); },
    // The old durable queue is a compat internal: the producer must never call it.
    async queueDraftReference() { throw new Error("repository-map must not use the hidden draft queue"); },
    async prepareForSend(receivingId, sendId, references) {
      const blocks = [];
      for (const reference of references) {
        assert.equal(reference.kind, "generated");
        if (reference.kind !== "generated") throw new Error("Unexpected reference");
        const attachment = generated.get(reference.attachmentId);
        assert(attachment);
        await authorizeRepositoryMapAttachment(f.runtime, receivingId, structuredClone(attachment));
        blocks.push({ id: attachment.id, reference, provenance: attachment.title, text: attachment.text, truncated: false });
      }
      return { receivingId, sendId, blocks, visibleReferences: blocks.map((block) => block.provenance) };
    },
  };
  const runtime = { ...f.runtime, attachments };
  let context!: ExtensionCommandContext;
  // Consumer side of the public bridge: exact runtime + requesting context, synchronous fenced insert.
  if (useQueue) registerGeneratedDraftEditor(pi, (requestRuntime, requestContext) => {
    if (requestRuntime !== runtime || requestContext !== context) return undefined;
    const fence = draft;
    return (reference, label) => {
      if (draft !== fence) return false;
      const attachment = generated.get(reference.attachmentId); assert(attachment);
      order.push("queue");
      draft = `${draft} @[generated:${label}]`; draftLines.push(draft);
      const entry = { id: `draft-${queued.length + 1}`, receivingId: "root", reference: structuredClone(reference) };
      queued.push(entry); return true;
    };
  });
  const selected = useDefault ? extension : createRepositoryMapExtension({ indexer: f.indexer, selectedTokenizer: () => chars, ...options });
  await selected.forManagedStartup(runtime)(pi);
  context = {
    hasUI: true, model: undefined,
    ui: {
      async confirm(_title: string, message: string) { order.push("preview"); preview = message; return await confirm(); },
      notify(text: string, type?: "info" | "warning" | "error") { notices.push({ text, type }); },
    },
  } as unknown as ExtensionCommandContext;
  return {
    f, context, order, queued, drafts, stored, generated, notices,
    get preview() { return preview; },
    get draft() { return draft; },
    editDraft(text: string) { draft = text; },
    events,
    run: async (args = "10000") => { assert(command); await command.handler(args, context); },
    send: async () => attachments.prepareForSend("root", "send-1", queued.map((draft) => draft.reference), { maxBytes: 100_000 }),
    shutdown: () => { assert(shutdown); shutdown(); },
    confirm(callback: () => boolean | Promise<boolean>) { confirm = callback; },
    onStore(callback: () => void) { onStore = callback; },
  };
}

test("managed descriptor is ready and retains its explicit managed registration path", async () => {
  assert.equal(extension.id, "repository-map"); assert.equal(extension.implementation, "ready");
  const h = await commandFixture();
  assert.equal(h.f.listings, 0); assert.equal(h.f.reads.length, 0); assert.equal(h.stored.length, 0);
});

test("default exported extension inserts a readable removable token through the draft-editor bridge", async () => {
  const h = await commandFixture({}, true, true); await h.run();
  assert.deepEqual(h.order, ["preview", "store", "queue"]);
  assert.equal(h.queued.length, 1); assert.equal(h.stored[0]?.estimated, true);
  assert.match(h.stored[0]!.text, /dirty.ts/u);
  assert.equal((await h.send()).blocks[0]?.text, h.stored[0]?.text);
});

test("preview shows full text and tokens first, then inserts the generated service-issued ID", async () => {
  const h = await commandFixture(); await h.run();
  assert.equal(h.draft, "Explain this @[generated:Repository map]");
  assert.deepEqual(h.order, ["preview", "store", "queue"]);
  const stored = h.stored[0]!;
  assert(h.preview.includes(stored.text));
  assert(h.preview.includes(`${stored.tokenCount}/10000 tokens (selected-model tokenizer)`));
  assert.equal(stored.ownerId, "root"); assert.equal(stored.source.copyId, "copy-a");
  assert.deepEqual(h.queued[0]?.reference, { kind: "generated", attachmentId: "service-issued-id" });
  assert.equal(h.queued[0]?.receivingId, "root");
  assert.equal(h.notices.at(-1)?.type, "info");
});

test("default hints prioritize existing file drafts from the shared service", async () => {
  const h = await commandFixture();
  h.drafts.push({ id: "existing-file", receivingId: "root", reference: { kind: "file", copyId: "copy-a", file: identity("new unsupported file.sql") } });
  await h.run();
  assert(h.stored[0]!.text.indexOf("new unsupported file.sql") < h.stored[0]!.text.indexOf("dirty.ts"));
});

test("cancelled, invalid, header-only and non-UI requests never queue or emit a model prompt", async () => {
  const cancel = await commandFixture(); cancel.confirm(() => false); await cancel.run();
  assert.deepEqual(cancel.order, ["preview"]); assert.equal(cancel.stored.length, 0);
  const invalid = await commandFixture();
  for (const value of ["-1", "1.5", "wat", "10000 extra", "9007199254740992"]) await invalid.run(value);
  assert.equal(invalid.f.listings, 0); assert.equal(invalid.queued.length, 0);
  const small = await commandFixture(); await small.run("0");
  assert.equal(small.stored.length, 0); assert.match(small.preview, /header does not fit/u);
  const noUI = await commandFixture();
  (noUI.context as { hasUI: boolean }).hasUI = false; await noUI.run();
  assert.equal(noUI.f.listings, 0); assert.equal(noUI.queued.length, 0);
});

test("no draft editor (standalone opt-in without context-attachments) is explicitly preview-only", async () => {
  const h = await commandFixture({}, false); await h.run();
  assert.equal(h.stored.length, 0); assert.equal(h.queued.length, 0);
  assert.match(h.preview, /no context-attachments draft editor is active/u);
  assert.doesNotMatch(h.preview, /Attach this map/u);
});

test("draft edited during preview refuses insertion instead of misrouting", async () => {
  const h = await commandFixture();
  h.confirm(() => { h.editDraft("something else"); return true; }); await h.run();
  assert.equal(h.stored.length, 1, "storage happened after explicit Attach");
  assert.equal(h.queued.length, 0); assert.equal(h.draft, "something else");
  assert.equal(h.notices.at(-1)?.type, "warning"); assert.match(h.notices.at(-1)!.text, /not attached/u);
});

test("an editor for another context or runtime is not offered", async () => {
  const h = await commandFixture({}, false);
  registerGeneratedDraftEditor({ events: h.events }, () => undefined);
  await h.run(); assert.match(h.preview, /Preview only/u); assert.equal(h.stored.length, 0);
});

test("missing selected tokenizer displays conservative estimate before attach", async () => {
  const h = await commandFixture({ selectedTokenizer: () => undefined }); await h.run();
  assert.match(h.preview, /conservative estimate; selected-model tokenizer unavailable/u);
  assert.equal(h.stored[0]?.estimated, true);
  assert.equal(h.stored[0]?.tokenCount, Buffer.byteLength(h.stored[0]!.text));
});

test("revocation after preview prevents storage for supported and unsupported sources", async () => {
  for (const path of ["dirty.ts", "new unsupported file.sql"]) {
    const h = await commandFixture();
    h.confirm(() => { h.f.denied.add(key(identity(path))); return true; }); await h.run();
    assert.equal(h.stored.length, 0); assert.equal(h.queued.length, 0);
    assert.equal(h.notices.at(-1)?.type, "error");
  }
});

test("revocation during asynchronous storage prevents queueing", async () => {
  const h = await commandFixture();
  h.onStore(() => h.f.denied.add(key(identity("dirty.ts")))); await h.run();
  assert.equal(h.stored.length, 1); assert.equal(h.queued.length, 0);
});

test("shared-service contract fixture reauthorizes immutable generated sources on send/retry", async () => {
  const h = await commandFixture(); await h.run();
  const original = h.stored[0]!.text;
  const first = await h.send(); assert.equal(first.blocks[0]?.text, original);
  h.f.denied.add(key(identity("new unsupported file.sql")));
  await assert.rejects(h.send(), /revoked/u);
  h.f.denied.clear();
  assert.equal((await h.send()).blocks[0]?.text, original);
  h.f.put("dirty.ts", "Changed"); await assert.rejects(h.send(), /source changed/u);
});

test("no overlapping confirmation dialogs and previews cannot attach after session closes", async () => {
  const h = await commandFixture();
  let release!: (value: boolean) => void;
  let opened!: () => void;
  const opening = new Promise<void>((resolve) => { opened = resolve; });
  h.confirm(() => { opened(); return new Promise((resolve) => { release = resolve; }); });
  const first = h.run(); await opening; await h.run();
  assert.match(h.notices.at(-1)!.text, /already open/u);
  h.shutdown(); release(true); await first;
  assert.equal(h.stored.length, 0); assert.equal(h.queued.length, 0);
});
