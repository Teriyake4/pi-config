import { SDK_VERSION } from "../../core/pi/sdk.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const project = fileURLToPath(new URL("../../", import.meta.url));
const launcher = join(project, "bin", "pi-harness.ts");
function broker(directory: string) {
  const child = spawn(process.execPath, ["--experimental-strip-types", launcher, "--console", "--provider", "anthropic", "--model", "claude-opus-4-6"], {
    cwd: directory, shell: false, stdio: ["pipe", "pipe", "pipe"], timeout: 15000, killSignal: "SIGKILL", env: { PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8", PI_OFFLINE: "1" },
  });
  let output = "", errors = "", exited = false;
  child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr.on("data", (chunk: Buffer) => { errors += chunk.toString(); });
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject); child.once("close", (code, signal) => { exited = true; resolve({ code, signal }); });
  });
  void exit.catch(() => {});
  return { child, exit, get output() { return output; }, get errors() { return errors; }, get exited() { return exited; },
    async until(predicate: (text: string) => boolean): Promise<void> {
      for (let attempt = 0; attempt < 1000; attempt++) {
        if (predicate(output)) return;
        if (exited) throw new Error(`Managed broker exited before acknowledgement: ${errors}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`Timed out waiting for managed broker: ${errors}`);
    },
  };
}

test("host live CLI: all eight boot, competing broker is excluded, SIGKILL releases owner flock and restart preserves the durable profile catalog without lock deletion or context replay", { timeout: 30000 }, async (t) => {
  const parent = join(project, ".test-tmp"); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "host-restart-"));
  await writeFile(join(directory, "notes.txt"), "permitted source for the isolated managed workspace\n");
  const processes: ReturnType<typeof broker>[] = [];
  const stop = (): void => { for (const process of processes) if (!process.exited) process.child.kill("SIGKILL"); };
  t.signal.addEventListener("abort", stop, { once: true });
  let phase = "initial startup";
  try {
    const first = broker(directory); processes.push(first);
    await first.until((text) => text.includes(`Managed Pi ${SDK_VERSION} text console.`));
    const ownerPath = join(directory, ".harness", "managed-owner.lock"); const owner = await stat(ownerPath);
    assert.ok(owner.isFile()); assert.equal(owner.mode & 0o077, 0);
    const piDirectory = join(directory, ".harness", "pi");
    assert.equal((await readdir(piDirectory)).length, 1);

    phase = "competing broker exit";
    const competing = broker(directory); processes.push(competing);
    assert.equal((await competing.exit).code, 1);
    assert.ok(!competing.output.includes(`Managed Pi ${SDK_VERSION} text console.`));
    assert.equal((await readdir(piDirectory)).length, 1, "a rejected broker must not create a partial second root");

    phase = "persist profile";
    const beforeProfile = first.output.length;
    first.child.stdin.write("/profile create Restart fixture profile\n");
    await first.until((text) => text.slice(beforeProfile).includes("Created Restart fixture profile ["));
    const created = /Created Restart fixture profile \[(custom-[^\]]+)\]/.exec(first.output.slice(beforeProfile));
    assert.ok(created, "the normal managed command must create a persistent custom profile");
    const profileId = created[1]!;
    phase = "SIGKILL exit acknowledgement";
    assert.equal(first.child.kill("SIGKILL"), true);
    assert.equal((await first.exit).signal, "SIGKILL");

    phase = "restart startup";
    const restarted = broker(directory); processes.push(restarted);
    await restarted.until((text) => text.includes(`Managed Pi ${SDK_VERSION} text console.`));
    const reopenedOwner = await stat(ownerPath);
    assert.equal(reopenedOwner.ino, owner.ino); assert.equal(reopenedOwner.dev, owner.dev);
    assert.equal((await readdir(piDirectory)).length, 2, "restart creates a new root, not an unauthorized historical replay");
    const beforeList = restarted.output.length;
    restarted.child.stdin.write("/profile list\n");
    await restarted.until((text) => text.slice(beforeList).includes(`${profileId} — Restart fixture profile`));
    assert.ok(restarted.output.slice(beforeList).includes(`${profileId} — Restart fixture profile`), "profile catalog state must be loaded through the managed command after restart");
    phase = "normal shutdown";
    restarted.child.stdin.write("/quit\n"); assert.equal((await restarted.exit).code, 0);
    assert.equal((await stat(ownerPath)).ino, owner.ino, "normal shutdown must not unlink the kernel lock inode");
    await assert.rejects(stat(join(directory, ".harness", "context-attachments", "owner.lock")), { code: "ENOENT" });
  } catch (error) { throw new Error(`Live broker smoke failed during ${phase}`, { cause: error }); }
  finally {
    t.signal.removeEventListener("abort", stop); stop();
    await Promise.allSettled(processes.map((process) => process.exit));
    await rm(directory, { recursive: true, force: true });
  }
});
