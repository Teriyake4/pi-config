import { join } from "node:path";
import { openAtomicJsonStore } from "../../core/store/index.ts";
import { createWorkspaceServices } from "../../core/workspace/service.ts";
import { policy, staged, wholePlan } from "./workspace-fixtures.ts";

const [mode, project] = process.argv.slice(2);
if (!mode || !project || !process.send) throw new Error("Controlled SIGKILL fixture requires mode, project and IPC.");
process.on("message", () => {});
const pause = async (journalId?: string): Promise<never> => {
  process.send!({ kind: "ready", ...(journalId ? { journalId } : {}) });
  return new Promise<never>(() => {});
};
if (mode === "metadata" || mode === "metadata-gap") {
  const store = await openAtomicJsonStore({ projectDirectory: project, directory: join(project, "kill-metadata"), initialValue: { count: 0 }, ...(mode === "metadata-gap" ? { afterMutation: () => pause() } : {}) });
  await store.transaction(async (draft) => { draft.count = mode === "metadata" ? 99 : 1; if (mode === "metadata") await pause(); });
} else {
  const services = await createWorkspaceServices({ projectDirectory: project, privateDirectory: join(project, ".private"), policyResolver: async (id) => policy(id), revalidateAuthorization: async () => {},
    async fault(context) {
      const point = mode === "live-before" ? "before-publish-write" : mode === "live-prepared" ? "after-publish-preflight" : mode.endsWith("-gap") ? "after-publish-exchange" : "after-progress";
      if (context.point === point && context.index === 0) await pause(context.journalId);
    },
  });
  await services.workspace.createRootCopy("root", [{ id: "main", workspaceId: "workspace", publishDirectory: join(project, "source"), publishTargetId: "user-files" }], policy(), mode.startsWith("live-") ? "live" : undefined);
  await staged(services, "a.txt", "A\n");
  await staged(services, "b.txt", "B\n");
  await services.publish(await wholePlan(services));
}
throw new Error("SIGKILL fixture unexpectedly completed.");
