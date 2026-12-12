import { writeSync } from "node:fs";
import type { PolicyBackedTool, ToolCapability, ToolRegistry } from "../../../core/tools/index.ts";
import { ProfileStore } from "../../../extensions/tool-profiles/store.ts";
import { draft, partialService } from "./fixture.ts";

const [projectDirectory, privateStoreDirectory, profileId] = process.argv.slice(2);
if (!projectDirectory || !privateStoreDirectory || !profileId) throw new Error("Missing upsert worker arguments");
const capability: ToolCapability = { id: "read", kind: "read", operations: ["read"], execution: "policy-backed", exposure: "both" };
const tool = partialService<PolicyBackedTool>("read", { capability });
let validations = 0;
const registry = partialService<ToolRegistry>("registry", {
  capabilities() {
    // The first validation is before the transaction; the second reads the existing profile under flock.
    if (++validations === 2) {
      writeSync(1, "profile-upsert-locked\n");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      throw new Error("Worker checkpoint unexpectedly resumed");
    }
    return [capability];
  },
  requirePolicyBackedTool(id) {
    if (id !== capability.id) throw new Error(`Unknown worker tool ${id}`);
    return tool;
  },
});
const store = new ProfileStore({ projectDirectory, privateStoreDirectory });
await store.upsert({ ...draft, schemaVersion: 1, id: profileId, name: "Uncommitted child change" }, { registry, rootIds: ["files"] });
throw new Error("Upsert worker did not reach the lock checkpoint");
