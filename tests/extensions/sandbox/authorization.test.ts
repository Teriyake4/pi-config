import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { ContainerCommandBackend } from "../../../extensions/sandbox/index.ts";
import type { CommandExecutionOptions } from "../../../extensions/sandbox/index.ts";
import { containerFixture } from "./fixtures.ts";

test("container authorization: no proof or missing central verifier fails closed, including availability", async (t) => {
  const f = await containerFixture(t);
  const { revalidateAuthorization: _verifier, ...unverified } = f.options;
  const unavailable = new ContainerCommandBackend(unverified);
  assert.equal((await unavailable.probe()).available, false);
  await assert.rejects(unavailable.run(f.request, f.executionFor(f.request)), /original issued authorization and central verifier/);
  await assert.rejects(f.backend().concrete.run(f.request), /original issued authorization and central verifier/);
  assert.equal(f.runtime.calls.length, 0);
});

test("container authorization: rejects cloned, changed-request and replayed proofs", async (t) => {
  const f = await containerFixture(t); const backend = f.backend().concrete;
  const original = f.executionFor(f.request);
  await assert.rejects(backend.run(f.request, structuredClone(original)), /not issued/);
  await assert.rejects(backend.run({ ...f.request, command: "unauthorized arguments" }, original), /differs/);
  const valid = f.executionFor(f.request);
  await backend.run(f.request, valid);
  await assert.rejects(backend.run(f.request, valid), /already been executed/);
});

test("container authorization: enabled network requires its own exact original proof", async (t) => {
  const f = await containerFixture(t); const backend = f.backend({ approvedNetwork: "bridge" }).concrete;
  const request = { ...f.request, network: "approved" as const };
  const execution = f.executionFor(request);
  await assert.rejects(backend.run(request, { authorization: execution.authorization! }), /own exact issued authorization/);
  const changed = f.executionFor(request);
  const unrelated = f.executionFor({ ...request, command: "another request" });
  await assert.rejects(backend.run(request, { ...changed, networkAuthorization: unrelated.networkAuthorization! }), /own exact issued authorization/);
  assert.ok(!f.runtime.calls.some((call) => call.args[0] === "create"));
});

for (const phase of ["image", "create"] as const) test(`container authorization: policy changes during ${phase} invalidate the originating proof even with identical mounts`, async (t) => {
  const f = await containerFixture(t); const proofs: NonNullable<CommandExecutionOptions["authorization"]>[] = [];
  const verifier = f.options.revalidateAuthorization!;
  const backend = f.backend({ async revalidateAuthorization(proof) { proofs.push(proof); await verifier(proof); } });
  f.runtime.setHandler((call) => {
    if (call.args[0] === phase) f.changePolicy();
    f.runtime.normal(call);
  });
  await assert.rejects(backend.run(f.request), /Policy revision changed/);
  assert.ok(proofs.length >= 2); assert.ok(proofs.every((proof) => proof === proofs[0]), "verifier must receive the same issued object at every boundary");
  assert.ok(!f.runtime.calls.some((call) => call.args[0] === "start"));
  if (phase === "image") assert.ok(!f.runtime.calls.some((call) => call.args[0] === "create"));
  else assert.equal(f.runtime.calls.at(-1)!.args[0], "rm");
});

for (const resource of [
  ".docker/config.json", ".azure/msal_token_cache.bin", ".config/gh/hosts.yml", ".config/gcloud/credentials.db",
  ".git-credentials", ".git-credentials.old", "service.p12", "private.pfx.backup", "credentials.yaml.bak",
]) test(`container protection: central rules reject ${resource}`, async (t) => {
  const f = await containerFixture(t); const destination = join(f.staged, resource);
  await mkdir(dirname(destination), { recursive: true }); await writeFile(destination, "protected");
  await assert.rejects(f.backend().run(f.request), /Protected file/);
  assert.equal(f.runtime.calls.length, 0);
});

test("container protection: verified .harness staging ancestors are not resource identities; ordinary config remains allowed", async (t) => {
  const f = await containerFixture(t);
  const staging = join(f.project, ".harness", "workspace", "copies");
  const copy = join(staging, "copy", "root");
  for (const resource of [".docker/project.json", ".azure/project.json", ".config/application/config.json"]) {
    const destination = join(copy, resource); await mkdir(dirname(destination), { recursive: true }); await writeFile(destination, "ordinary project config");
  }
  const request = { ...f.request, mounts: [{ ...f.request.mounts[0]!, hostPath: copy }] };
  const result = await f.backend({ stagingDirectory: staging, permittedMounts: async () => request.mounts }).run(request);
  assert.equal(result.termination, "exited"); assert.equal(result.exitCode, 0);
});
