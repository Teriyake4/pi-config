import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PassThrough } from "node:stream";
import test from "node:test";
import { composeManaged } from "../../core/runtime/composition.ts";
import { createPiHost } from "../../core/pi/host.ts";
import type { AuthorizedOperation, ToolProfile } from "../../core/policy/index.ts";
import type { ConcretePolicyService } from "../../core/policy/service.ts";
import type { CommandRequest } from "../../core/workspace/index.ts";
import { createWorkspaceServices } from "../../core/workspace/service.ts";
import type { CommandExecutionOptions } from "../../extensions/sandbox/index.ts";

const project = fileURLToPath(new URL("../../", import.meta.url));

test("host authorization: all-eight composition retains original read/list/search/edit/write and container proofs; direct prompt reads consume one approval", { timeout: 20000 }, async () => {
  const parent = join(project, ".test-tmp"); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "host-authorization-"));
  await writeFile(join(directory, "source.txt"), "original source\n");
  const runtimePath = join(directory, "fake-container.mjs"); const log = join(directory, "runtime-actions.log");
  // Simulates only the container CLI protocol. It never executes the requested command.
  await writeFile(runtimePath, `#!${process.execPath}\nimport { appendFileSync } from 'node:fs';\nconst action = process.argv[2]; appendFileSync(${JSON.stringify(log)}, action + '\\n');\nif (action === 'image') console.log(JSON.stringify({Id:'sha256:${"a".repeat(64)}',Config:{Volumes:null}}));\nelse if (action === 'start') console.log('verified command protocol');\nelse if (!['info','create','rm','kill'].includes(action)) process.exitCode = 1;\n`, { mode: 0o755 });
  const issued = new Set<AuthorizedOperation>(); const workspaceProofs: AuthorizedOperation[] = []; const verified: AuthorizedOperation[] = [];
  const input = new PassThrough();
  let launch: Awaited<ReturnType<typeof composeManaged>> | undefined;
  try {
    launch = await composeManaged({ projectDirectory: directory, model: { provider: "anthropic", id: "claude-opus-4-6" }, presentation: "console", container: { runtimePath, image: "test-local-image" },
      hostFactory(options) { return createPiHost({ ...options, input, output: new PassThrough(), diagnostics: new PassThrough() }); },
      async workspaceFactory(options) {
        assert.equal(typeof options.revalidateAuthorization, "function"); assert.equal(typeof options.authorizeOperation, "function");
        const backend = await createWorkspaceServices(options);
        return { ...backend, workspace: { ...backend.workspace,
          async readAllowedFile(agentId, file, options) { if (options.authorization) workspaceProofs.push(options.authorization); return backend.workspace.readAllowedFile(agentId, file, options); },
          async listReadableFiles(agentId, copyId, options) { if (options?.authorization) workspaceProofs.push(options.authorization); return backend.workspace.listReadableFiles(agentId, copyId, options); },
          async writeStaged(authorization, image, cancellation) { workspaceProofs.push(authorization); return backend.workspace.writeStaged(authorization, image, cancellation); },
        } };
      },
    });
    const runtime = launch.runtime; const id = runtime.scope.agentId; const policy = runtime.policy as ConcretePolicyService;
    const authorize = policy.authorize.bind(policy); const revalidate = policy.revalidate.bind(policy);
    const authorizations: { proof: AuthorizedOperation; cancellation: unknown }[] = [];
    policy.authorize = async (request, cancellation) => { const proof = await authorize(request, cancellation); issued.add(proof); authorizations.push({ proof, cancellation }); return proof; };
    policy.revalidate = async (proof) => { await revalidate(proof); verified.push(proof); };
    const approvalFailures: unknown[] = []; let approvalCount = 0;
    const off = runtime.events.subscribe("approval.requested", (pending) => {
      approvalCount++; void runtime.approvals.resolve(id, pending.id, pending.binding, "approve").catch((error: unknown) => approvalFailures.push(error));
    });
    try {
      assert.equal((await runtime.tools.dispatch(id, "read", { path: "source.txt" })).text, "original source\n");
      await runtime.tools.dispatch(id, "list", {});
      await runtime.tools.dispatch(id, "search", { query: "original" });
      await runtime.tools.dispatch(id, "edit", { path: "source.txt", oldText: "original", newText: "edited" });
      await runtime.tools.dispatch(id, "write", { path: "created.txt", content: "created by authorized staging\n" });
      assert.ok(workspaceProofs.length >= 7);
      for (const proof of workspaceProofs) assert.ok(issued.has(proof), "workspace received a cloned or unissued proof");
      assert.ok(workspaceProofs.every((proof) => verified.includes(proof)));
      assert.equal(await readFile(join(directory, "source.txt"), "utf8"), "original source\n");

      const run = runtime.commands.run.bind(runtime.commands);
      let commandRequest!: CommandRequest; let execution!: CommandExecutionOptions;
      runtime.commands.run = async (request, options?: CommandExecutionOptions) => {
        assert.ok(options?.authorization && issued.has(options.authorization));
        if (options.networkAuthorization) assert.ok(issued.has(options.networkAuthorization));
        commandRequest = request; execution = options;
        return run(request, options);
      };
      const result = await runtime.tools.dispatch(id, "bash", { command: "not-executed-by-the-protocol-fixture", network: "off" });
      assert.match(result.text, /verified command protocol/); assert.equal(result.isError, false);
      assert.equal(approvalCount, 1); assert.equal(execution.networkAuthorization, undefined);
      assert.ok(verified.filter((proof) => proof === execution.authorization).length >= 3);
      await assert.rejects(policy.revalidate(structuredClone(execution.authorization!)), /not issued by this broker/);
      await assert.rejects(runtime.commands.run(commandRequest, execution), /already been executed/);
      assert.equal((await readFile(log, "utf8")).split("\n").filter((action) => action === "create").length, 1);

      const current = await policy.effective(id);
      const promptProfile: ToolProfile = { schemaVersion: 1, id: "prompt-read-fixture", name: "Prompt read fixture", tools: current.toolIds,
        read: [{ rootId: "project", relativePrefix: "", effect: "allow" }, { rootId: "project", relativePrefix: "source.txt", effect: "prompt" }],
        write: current.write, command: current.command, commandNetwork: "off" };
      const selected = await policy.resolve({ agentId: id, selected: promptProfile, workspace: await runtime.workspace.policyFor(id) });
      await policy.install(id, selected); await runtime.sessions.setProfile(id, promptProfile.id, selected.revision);
      const before = authorizations.length; const controller = new AbortController(); const readOptions = { maxBytes: 64, signal: controller.signal };
      const copy = await runtime.workspace.currentWorkingCopy(id);
      const file = { workspaceId: copy.workspaceId, rootId: "project", path: "source.txt" };
      assert.equal((await runtime.workspace.readAllowedFile(id, file, readOptions)).text, "edited source\n");
      assert.equal(authorizations.length, before + 1); assert.equal(approvalCount, 2);
      assert.equal(authorizations.at(-1)!.cancellation, readOptions, "composition must forward the original cancellation/options object");
      assert.ok(verified.includes(authorizations.at(-1)!.proof));
      assert.deepEqual(approvalFailures, []);
    } finally { off(); }
  } finally { await launch?.close(); input.end(); await rm(directory, { recursive: true, force: true }); }
});
