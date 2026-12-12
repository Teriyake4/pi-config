import { join } from "node:path";
import { createWorkspaceServices } from "../../core/workspace/service.ts";
import { policy } from "./workspace-fixtures.ts";

const [project, journalId, revision, point] = process.argv.slice(2);
if (!project || !journalId || !revision || !process.send || !["after-policy-reauthorization", "after-publish-exchange", "after-stage-exchange"].includes(point ?? "")) throw new Error("Controlled recovery SIGKILL worker requires project/journal/revision/checkpoint and IPC.");
process.on("message", () => {});
const services = await createWorkspaceServices({ projectDirectory: project, privateDirectory: join(project, ".private"),
  policyResolver: async (id) => ({ ...policy(id), revision }),
  async fault(context) {
    if (context.point === point && context.index === 0) {
      process.send!({ ready: true, journalId });
      await new Promise<never>(() => {});
    }
  },
});
await services.recover("root", journalId);
throw new Error("Controlled recovery worker unexpectedly passed the SIGKILL checkpoint.");
