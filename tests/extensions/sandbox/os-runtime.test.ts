import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { DefaultNativeSupervisor, OsCommandBackend } from "../../../extensions/sandbox/os-backend.ts";
import { loadRuntime } from "../../../extensions/sandbox/os-runtime.ts";
import type { AuthorizedOperation } from "../../../core/policy/index.ts";
import type { CommandRequest } from "../../../core/workspace/index.ts";

const quote = (text: string): string => "'" + text.replaceAll("'", "'\\''") + "'";
test("native runtime: real Seatbelt/Bubblewrap staged write and outside read/write denial", { timeout: 25000 }, async t => {
  if (process.platform !== "darwin" && process.platform !== "linux") { t.skip("Supported native OS required"); return; }
  try { await loadRuntime(); }
  catch (error) {
    // Missing install is a supported offline-test skip; incompatible installed versions/APIs are failures.
    if ((error as Error).cause && ((error as Error).cause as NodeJS.ErrnoException).code === "MODULE_NOT_FOUND") {
      t.skip("Pinned runtime is not locally installed; no downloads or approval requested"); return;
    }
    throw error;
  }
  const supervisor = new DefaultNativeSupervisor();
  try { assert.equal(await supervisor.probe(), true); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM" || ((error as Error).cause as NodeJS.ErrnoException | undefined)?.code === "EPERM") {
      t.skip("Runner sandbox blocks OS process discovery; no approval requested"); return;
    }
    throw error;
  }
  const root = await realpath(await mkdtemp(path.resolve(".test-tmp/os-runtime-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = path.join(root, "copy");
  const outside = path.join(root, "outside-canary.txt");
  await mkdir(cwd);
  await writeFile(outside, "outside must remain unchanged");
  const request = {
    id: "os-real-smoke", agentId: "os-real-agent", copyId: "os-real-copy", cwd,
    command: `printf native-smoke > allowed.txt; if /bin/cat ${quote(outside)}; then exit 91; fi; if (printf changed > ${quote(outside)}); then exit 92; fi; /bin/cat allowed.txt`,
    mounts: [{ hostPath: cwd, guestPath: cwd, writable: true }], env: {}, network: "off", timeoutMs: 15000, maxOutputBytes: 8192,
  } as unknown as CommandRequest;
  const authorization = { policyRevision: "os-smoke", request: {
    id: request.id, agentId: request.agentId, toolId: "command", operation: "command", target: { kind: "command", copyId: request.copyId },
    parameters: { command: request.command, network: request.network, timeoutMs: request.timeoutMs, maxOutputBytes: request.maxOutputBytes,
      scope: { cwd: request.cwd, mounts: request.mounts, env: request.env } },
  } } as unknown as AuthorizedOperation;
  const backend = new OsCommandBackend({ stagingDirectory: root, supervisor, denyProtected: [],
    permittedMounts: async () => request.mounts, revalidateAuthorization: async original => { assert.equal(original, authorization); },
  });
  const result = await backend.run(request, { authorization });
  assert.equal(result.termination, "exited");
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout, "native-smoke");
  assert.equal(await readFile(path.join(cwd, "allowed.txt"), "utf8"), "native-smoke");
  assert.equal(await readFile(outside, "utf8"), "outside must remain unchanged");
});
