import assert from "node:assert/strict";
import test from "node:test";
import type { GeneratedAttachment } from "../../../core/attachments/index.ts";
import { authorizeRepositoryMapAttachment, repositoryMapAttachment } from "../../../extensions/repository-map/attachments.ts";
import { RepositoryMapService } from "../../../extensions/repository-map/map.ts";
import { chars, fixture, identity, key } from "./fixtures.ts";

async function generatedFixture() {
  const f = fixture(); f.put("code.ts", "Code"); f.put("notes unsupported.xyz", "Notes");
  const service = new RepositoryMapService({ ...f.runtime, indexer: f.indexer });
  const map = await service.generate("root", 10_000, {}, chars);
  const input = repositoryMapAttachment(map);
  const stored: GeneratedAttachment = structuredClone({ ...input, id: "generated-id" });
  return { f, service, map, input, stored };
}

test("generated source manifest is deeply immutable and records full identities/fingerprints including unsupported paths", async () => {
  const h = await generatedFixture();
  assert(Object.isFrozen(h.input)); assert(Object.isFrozen(h.input.source)); assert(Object.isFrozen(h.input.source.files));
  assert(h.input.source.files.every((file) => Object.isFrozen(file) && Object.isFrozen(file.file)));
  assert.deepEqual(h.input.source.files.map((file) => file.file.path), ["code.ts", "notes unsupported.xyz"]);
  assert(h.input.source.files.every((file) => file.copyId === "copy-a"));
  assert.deepEqual(h.input.source.files.map((file) => file.fingerprint), ["Code", "Notes"]);
  assert.equal(h.input.text, h.map.text);
  assert.equal(Reflect.set(h.input.source.files[0]!.file, "path", "tampered.ts"), false);
});

test("manifest contains only whole entries actually rendered within budget, not omitted sources", async () => {
  const h = await generatedFixture();
  const smaller = await h.service.generate("root", h.map.tokenCount - 1, {}, chars);
  assert.equal(smaller.entries.length, 1);
  const input = repositoryMapAttachment(smaller);
  assert.equal(input.source.files.length, 1);
  assert.equal(input.source.files[0]?.file.path, smaller.entries[0]?.file.path);
});

test("persisted source authorizer works without the original cache or closures and rechecks restored sources", async () => {
  const h = await generatedFixture();
  h.service.cache.clear();
  const restored = JSON.parse(JSON.stringify(h.stored)) as GeneratedAttachment;
  await authorizeRepositoryMapAttachment(h.f.runtime, "root", restored);
  h.f.denied.add(key(identity("notes unsupported.xyz")));
  await assert.rejects(authorizeRepositoryMapAttachment(h.f.runtime, "root", restored), /revoked/u);
  h.f.denied.clear(); h.f.put("code.ts", "Changed");
  await assert.rejects(authorizeRepositoryMapAttachment(h.f.runtime, "root", restored), /source changed/u);
});

test("legacy/malformed manifests, other owners/producers and duplicate identities fail closed", async () => {
  const h = await generatedFixture();
  const invalidSources: unknown[] = [
    { producer: "repository-map", copyId: "copy-a", revision: "revision-1" },
    { ...h.input.source, manifestVersion: 2 },
    { ...h.input.source, files: [] },
    { ...h.input.source, files: [{ file: identity("code.ts"), copyId: "copy-a" }] },
    { ...h.input.source, files: [h.input.source.files[0], h.input.source.files[0]] },
    { ...h.input.source, files: [{ ...h.input.source.files[0], copyId: "sibling" }] },
    { ...h.input.source, producer: "unknown" },
  ];
  for (const source of invalidSources) {
    const attachment = { ...h.stored, source } as GeneratedAttachment;
    await assert.rejects(authorizeRepositoryMapAttachment(h.f.runtime, "root", attachment));
  }
  await assert.rejects(authorizeRepositoryMapAttachment(h.f.runtime, "other-agent", h.stored), /invalid source provenance/u);
});

test("persisted copy/revision changes reject sending instead of silently refreshing an already-previewed map", async () => {
  const h = await generatedFixture();
  h.f.revise("next-revision");
  await assert.rejects(authorizeRepositoryMapAttachment(h.f.runtime, "root", h.stored), /working copy changed/u);
  h.f.revise("revision-1"); h.f.select("sibling");
  await assert.rejects(authorizeRepositoryMapAttachment(h.f.runtime, "root", h.stored), /working copy changed/u);
});
