import { join } from "node:path";
import { createWorkspaceServices } from "../../core/workspace/service.ts";
import { policy, staged } from "./workspace-fixtures.ts";

const [project, path] = process.argv.slice(2);
if (!project || !path || !process.send) throw new Error("Missing-parent crash fixture requires a project, a target and IPC.");
process.on("message", () => {});
const services = await createWorkspaceServices({ projectDirectory: project, privateDirectory: join(project, ".private"),
  policyResolver: async id => policy(id), revalidateAuthorization: async () => {},
  async fault({ point, index, journalId }) {
    if (point === "after-directory-install" && index === 0) {
      process.send!(journalId);
      await new Promise<never>(() => {});
    }
  },
});
await staged(services, path, "agent\n");
throw new Error("Missing-parent crash fixture unexpectedly completed.");
