import { createEventChannel } from "../../../core/events.ts";
import { createKeyedLock } from "../../../core/locks.ts";
import type { HarnessRuntime } from "../../../core/runtime/index.ts";
import type { AgentRecord, AgentRunner, InputMessage, InputReceipt, QueuedInput, RunnerEvents, SessionSupervisor } from "../../../core/sessions/index.ts";
import { testAgent, testRuntime } from "../../helpers/runtime.ts";

export function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

export class ScriptedRunner implements AgentRunner {
  readonly agentId: string;
  readonly kind = "rpc";
  readonly channel = createEventChannel<RunnerEvents>();
  readonly events = this.channel.source;
  readonly submitted: InputMessage[] = [];
  readonly queue: QueuedInput[] = [];
  readonly completedToolResults = ["completed result"];
  readonly stagedChanges = ["staged edit"];
  busy = false;
  onSubmit?: (input: InputMessage) => Promise<InputReceipt>;
  readonly step: (stage: string, agentId: string) => Promise<void>;

  constructor(agentId: string, step: ScriptedRunner["step"]) {
    this.agentId = agentId;
    this.step = step;
  }

  async submit(input: InputMessage): Promise<InputReceipt> {
    await this.step("submit", this.agentId);
    this.submitted.push(input);
    if (this.onSubmit) return this.onSubmit(input);
    if (this.busy) {
      this.queue.push({ ...input, queuedAt: "2026-01-01T00:00:00Z" });
      this.emit(input.id, "queued");
      return { id: input.id, agentId: this.agentId, disposition: "queued" };
    }
    this.busy = true;
    return { id: input.id, agentId: this.agentId, disposition: "started" };
  }

  async promptUntilSettled(): Promise<never> { throw new Error("Steering must not await promptUntilSettled"); }

  async clearQueuedInput(): Promise<readonly QueuedInput[]> {
    await this.step("clear-queues", this.agentId);
    const unsent = this.queue.splice(0);
    for (const input of unsent) this.emit(input.id, "cancelled");
    return unsent;
  }

  async abortAndWait(): Promise<void> {
    await this.step("abort", this.agentId);
    this.busy = false;
  }

  async setVisibleTools(): Promise<never> { throw new Error("Steering must not mutate tools"); }
  async close(): Promise<never> { throw new Error("Steering must not close the runner"); }

  emit(inputId: string, state: RunnerEvents["input"]["state"]): void {
    const errors = this.channel.publish("input", { agentId: this.agentId, inputId, state });
    if (errors.length > 0) throw new AggregateError(errors);
  }

  deliver(inputId: string): void {
    const index = this.queue.findIndex((input) => input.id === inputId);
    if (index >= 0) this.queue.splice(index, 1);
    this.emit(inputId, "delivered");
  }
}

export function steeringFixture(actorId = "root") {
  const base = testRuntime();
  const root = { ...testAgent(), session: { id: "pi-root", file: "private/root.jsonl" } };
  const agents = new Map<string, AgentRecord>([
    ["root", root],
    ["a", { ...root, id: "a", parentId: "root", level: 2, session: { id: "pi-a", file: "private/a.jsonl" } }],
    ["b", { ...root, id: "b", parentId: "root", level: 2, session: { id: "pi-b", file: "private/b.jsonl" } }],
    ["grandchild", { ...root, id: "grandchild", parentId: "a", level: 3 }],
    ["other-root", { ...root, id: "other-root" }],
  ]);
  const drafts = new Map<string, readonly QueuedInput[]>();
  const failures = new Set<string>();
  const hooks = new Map<string, () => Promise<void>>();
  const trace: string[] = [];
  const activeLocks = new Set<string>();
  const lock = createKeyedLock();
  async function step(stage: string, agentId: string): Promise<void> {
    if (!activeLocks.has(agentId)) throw new Error(`${stage} ran outside input lock`);
    const key = `${stage}:${agentId}`;
    trace.push(key);
    await hooks.get(key)?.();
    if (failures.has(key)) throw new Error(`Failed ${key}`);
  }
  const runners = new Map([...agents.keys()].map((id) => [id, new ScriptedRunner(id, step)]));
  const sessions = configured<SessionSupervisor>({
    async requireAgent(id) {
      const agent = agents.get(id);
      if (!agent) throw new Error(`Unknown agent ${id}`);
      return agent;
    },
    async withInputLock(id, action) {
      return lock.withLock(id, async () => {
        activeLocks.add(id);
        try { return await action(); }
        finally { activeLocks.delete(id); }
      });
    },
    async readDraft(id) { await step("read-draft", id); return drafts.get(id) ?? []; },
    async mergeDraft(id, inputs) {
      await step("merge-draft", id);
      const prior = drafts.get(id) ?? [];
      drafts.set(id, [...prior, ...inputs.filter(input => !prior.some(item => item.id === input.id))]);
    },
    async saveDraft(id, inputs) { await step("save-draft", id); drafts.set(id, [...inputs]); },
    async recordInterruption(id) {
      await step("record-interruption", id);
      agents.set(id, { ...agents.get(id)!, status: "interrupted" });
    },
  });
  const scope = actorId === "root" ? base.runtime.scope : { ...base.runtime.scope, agentId: actorId, parentId: "root" };
  const runtime: HarnessRuntime = {
    ...base.runtime, scope, sessions,
    runners: {
      for(id) {
        if (failures.has(`runner:${id}`)) throw new Error(`Failed runner:${id}`);
        const runner = runners.get(id);
        if (!runner) throw new Error(`Unknown runner ${id}`);
        return runner;
      },
      async startChild() { throw new Error("Steering must not launch workers"); },
      async openExistingSession() { throw new Error("Steering must not reopen sessions"); },
      async closeAll() { throw new Error("Steering must not stop all workers"); },
    },
    approvals: configured<HarnessRuntime["approvals"]>({
      cancelPendingFor: (id) => step("cancel-approvals", id),
    }),
    commands: configured<HarnessRuntime["commands"]>({
      cancelFor: (id) => step("cancel-commands", id),
    }),
  };
  return { runtime, channel: base.channel, agents, drafts, failures, hooks, trace, activeLocks, runners, runner: (id: string) => runners.get(id)! };
}

function configured<T extends object>(methods: Partial<T>): T {
  return new Proxy(methods as T, {
    get(target, key, receiver) {
      if (!Reflect.has(target, key)) throw new Error(`Unconfigured steering fixture method: ${String(key)}`);
      return Reflect.get(target, key, receiver);
    },
  });
}
