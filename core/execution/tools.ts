import { blockedBashDetails } from "./native-command-backend.ts";
import { createHash, randomUUID } from "node:crypto";
import { matchesGlob } from "node:path";
import { nativeMatchingLines } from "./native-search.ts";
import { ContractError } from "../errors.ts";
import { fingerprintJson } from "../policy/bindings.ts";
import type { AuthorizedOperation, OperationKind, OperationRequest, PolicyService } from "../policy/index.ts";
import type { HarnessToolResult, PolicyBackedTool, ToolCapability, ToolRegistry } from "../tools/index.ts";
import type { AgentId, BlobReference, Cancellation, FileIdentity, JsonObject } from "../types.ts";
import type { CommandBackend, FileImage, WorkingCopy, WorkspaceService } from "../workspace/index.ts";
import type { CommandExecutionOptions } from "./command-options.ts";
import { revalidateAuthorization } from "./registry.ts";
import { assertCommandText, boundedUtf8, DEFAULT_COMMAND_TIMEOUT_MS, MAX_COMMAND_TIMEOUT_MS } from "./limits.ts";
import { applyExactReplacements } from "../workspace/diff.ts";

export interface SandboxToolsOptions {
  readonly workspace: WorkspaceService;
  readonly policy: PolicyService;
  readonly commands: CommandBackend;
  /** The SAME blob store used by WorkspaceService.writeStaged. No feature-private references. */
  readonly putBlob: (bytes: Uint8Array) => Promise<BlobReference>;
}

export const SANDBOX_TOOL_IDS = ["read", "list", "search", "write", "edit", "bash"] as const;
const MAX_BYTES = 1024 * 1024;
const MAX_FILES = 10000;
const MAX_SEARCH_FILE_BYTES = 1024 * 1024;
const MAX_SEARCH_SOURCE_BYTES = 8 * 1024 * 1024;

function stringArg(args: JsonObject, key: string, fallback?: string): string {
  const value = args[key] ?? fallback;
  if (typeof value !== "string" || value.includes("\0")) throw new ContractError(`Invalid ${key}.`);
  return value;
}
function editPairs(args: JsonObject): readonly { oldText: string; newText: string }[] {
  if (args.edits === undefined) return [{ oldText: stringArg(args, "oldText"), newText: stringArg(args, "newText") }];
  if (!Array.isArray(args.edits) || !args.edits.length || args.edits.length > 1000) throw new ContractError("Invalid edits array.");
  return args.edits.map(edit => {
    if (!edit || typeof edit !== "object" || Array.isArray(edit)) throw new ContractError("Invalid edit.");
    const oldText = stringArg(edit, "oldText"), newText = stringArg(edit, "newText");
    if (!oldText) throw new ContractError("oldText cannot be empty.");
    return { oldText, newText };
  });
}
function integerArg(args: JsonObject, key: string, fallback: number, maximum: number): number {
  const value = args[key] ?? fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > maximum) throw new ContractError(`Invalid ${key}.`);
  return value;
}
function pathArg(args: JsonObject): string {
  const path = stringArg(args, "path", "");
  if (path.startsWith("/") || path.includes("\\") || path.split("/").some((part) => part === "." || part === ".." || (part === "" && path !== ""))) {
    throw new ContractError("Expected a root-relative POSIX path without traversal.");
  }
  return path;
}
type CopyMetadata = Omit<WorkingCopy, "revision">;

function fileFor(copy: CopyMetadata, args: JsonObject): FileIdentity {
  const rootId = stringArg(args, "rootId", copy.roots.length === 1 ? copy.roots[0]?.id : undefined);
  if (!copy.roots.some((root) => root.id === rootId)) throw new ContractError("Unknown or ambiguous workspace root.");
  return { workspaceId: copy.workspaceId, rootId, path: pathArg(args) };
}
function capability(id: string, kind: ToolCapability["kind"], operations: readonly OperationKind[]): ToolCapability {
  return { id, kind, operations, execution: "policy-backed", exposure: "both" };
}
function request(agentId: AgentId, toolId: string, operation: OperationKind, copy: CopyMetadata, file: FileIdentity, parameters: JsonObject): OperationRequest {
  return { id: randomUUID(), agentId, toolId, operation, target: { kind: "file", file, copyId: copy.id, area: "staged" }, parameters };
}
async function authorize(options: SandboxToolsOptions, operation: OperationRequest, cancellation: Cancellation): Promise<AuthorizedOperation> {
  const authorization = await options.policy.authorize(operation, cancellation);
  if (fingerprintJson(authorization.request) !== fingerprintJson(operation)) throw new ContractError("Policy authorized a different operation.");
  await revalidateAuthorization(options.policy, options.workspace, authorization, cancellation);
  return authorization;
}

export function createSandboxTools(options: SandboxToolsOptions): readonly PolicyBackedTool[] {
  const { workspace, policy, commands } = options;
  const metadata = (id: AgentId) => workspace.currentWorkingCopyMetadata?.(id) ?? workspace.currentWorkingCopy(id);
  const copyId = (id: AgentId) => workspace.currentWorkingCopyId?.(id) ?? metadata(id).then((copy) => copy.id);
  const fileTool = (id: "read" | "list" | "search" | "write" | "edit"): PolicyBackedTool => ({
    capability: capability(id, id === "edit" ? "write" : id, id === "edit" ? ["write", "read"] : [id]),
    async describeOperation(agentId, args) {
      const copy = await metadata(agentId);
      const file = fileFor(copy, args);
      if ((id === "read" || id === "write" || id === "edit") && !file.path) throw new ContractError("A file path is required.");
      integerArg(args, "maxBytes", MAX_BYTES, MAX_BYTES);
      if (id === "read") {
        if (args.startLine !== undefined) integerArg(args, "startLine", 1, Number.MAX_SAFE_INTEGER);
        if (args.endLine !== undefined && (args.startLine === undefined || integerArg(args, "endLine", 1, Number.MAX_SAFE_INTEGER) < Number(args.startLine))) throw new ContractError("Invalid line range.");
      }
      if (id === "list" || id === "search") integerArg(args, "limit", 200, 1000);
      if (id === "search" && !stringArg(args, "query")) throw new ContractError("Search query cannot be empty.");
      if (id === "write" && Buffer.byteLength(stringArg(args, "content")) > MAX_BYTES) throw new ContractError("Write exceeds byte budget.");
      if (id === "edit") {
        for (const edit of editPairs(args)) if (!edit.oldText) throw new ContractError("oldText cannot be empty.");
      }
      return request(agentId, id, id === "edit" ? "write" : id, copy, file, { ...args });
    },
    async execute(authorization, args, cancellation = {}) {
      const target = authorization.request.target;
      if (target.kind !== "file" || target.area !== "staged") throw new ContractError("Expected a staged file target.");
      const { agentId } = authorization.request;
      const maxBytes = integerArg(args, "maxBytes", MAX_BYTES, MAX_BYTES);
      if (await copyId(agentId) !== target.copyId) throw new ContractError("Working copy changed.");
      if (id === "read") {
        const range = args.startLine === undefined ? {} : { range: { startLine: Number(args.startLine), ...(args.endLine === undefined ? {} : { endLine: Number(args.endLine) }) } };
        const read = await workspace.readAllowedFile(agentId, target.file, { ...cancellation, copyId: target.copyId, maxBytes, ...range, authorization });
        await revalidateAuthorization(policy, workspace, authorization, cancellation);
        return { text: read.text, details: { fingerprint: read.fingerprint, truncated: read.truncated, copyId: read.copyId } };
      }
      if (id === "list" || id === "search") {
        const limit = integerArg(args, "limit", 200, 1000);
        const files = await workspace.listReadableFiles(agentId, target.copyId, { ...cancellation, authorization });
        const rows: string[] = [];
        let listedBytes = 0;
        let sourceBytes = 0;
        let examined = 0;
        let truncated = false;
        for (const file of files) {
          cancellation.signal?.throwIfAborted();
          if (file.file.rootId !== target.file.rootId || (target.file.path && file.file.path !== target.file.path && !file.file.path.startsWith(`${target.file.path}/`))) continue;
          if (++examined > MAX_FILES) { truncated = true; break; }
          const relative = file.file.path === target.file.path ? file.file.path.split("/").at(-1)! : target.file.path ? file.file.path.slice(target.file.path.length + 1) : file.file.path;
          if (typeof args.fileGlob === "string" && !matchesGlob(relative, args.fileGlob)) continue;
          if (typeof args.glob === "string" && !matchesGlob(relative, args.glob) && !matchesGlob(file.file.path.split("/").at(-1)!, args.glob)) continue;
          if (id === "list") {
            const line = args.directoryEntries ? relative.split("/")[0]! + (relative.includes("/") ? "/" : "") : file.file.path;
            if (rows.includes(line)) continue;
            if (listedBytes + Buffer.byteLength(line) + 1 > maxBytes) { truncated = true; break; }
            rows.push(line); listedBytes += Buffer.byteLength(line) + 1;
          } else {
            if (file.sizeBytes === 0) continue;
            if (file.sizeBytes > MAX_SEARCH_FILE_BYTES) { truncated = true; continue; }
            const remainingSourceBytes = MAX_SEARCH_SOURCE_BYTES - sourceBytes;
            if (file.sizeBytes > remainingSourceBytes) { truncated = true; break; }
            const sourceLimit = Math.min(MAX_SEARCH_FILE_BYTES, remainingSourceBytes);
            const readAuthorization = await authorize(options, {
              ...authorization.request, id: randomUUID(),
              target: { kind: "file", file: file.file, copyId: target.copyId, area: "staged" },
              parameters: { maxBytes: sourceLimit, maxSourceBytes: sourceLimit, query: stringArg(args, "query"), parentRequestId: authorization.request.id },
            }, cancellation);
            // The consumed root proof covered metadata only, never child file contents.
            let read;
            try {
              read = await workspace.readAllowedFile(agentId, file.file, { ...cancellation, copyId: target.copyId, maxBytes: sourceLimit, maxSourceBytes: sourceLimit, authorization: readAuthorization });
            } catch (error) {
              if (typeof error === "object" && error !== null && "code" in error && error.code === "EFBIG") { truncated = true; break; }
              throw error;
            }
            sourceBytes += read.sizeBytes;
            truncated ||= read.truncated;
            const lines = read.text.split("\n");
            const hits = args.nativeGrep ? await nativeMatchingLines(read.text, args, cancellation.signal) : lines.flatMap((line, index) => line.includes(stringArg(args, "query")) ? [index] : []);
            const context = args.context === undefined ? 0 : Number(args.context);
            if (!Number.isSafeInteger(context) || context < 0 || context > 1000) throw new ContractError("Invalid search context.");
            const emitted = new Set<number>();
            for (const hit of hits) {
              for (let index = Math.max(0, hit - context); index <= Math.min(lines.length - 1, hit + context); index++) {
                if (emitted.has(index)) continue;
                emitted.add(index);
                rows.push(`${file.file.path}:${index + 1}:${lines[index]}`);
                if (rows.length >= limit) break;
              }
              if (rows.length >= limit) break;
            }
          }
          if (rows.length >= limit) { truncated = true; break; }
        }
        await revalidateAuthorization(policy, workspace, authorization, cancellation);
        // File names and line prefixes also count toward the output budget.
        const output = boundedUtf8(Buffer.from(rows.join("\n")), maxBytes);
        return { text: output.text, details: { truncated: truncated || output.truncated } };
      }
      const before = workspace.writeBeforeImage ? await workspace.writeBeforeImage(authorization, cancellation) : await (async () => {
        // Compatibility for older injected workspace adapters only.
        const snapshot = await workspace.snapshotPermittedState(agentId);
        if (snapshot.copyId !== target.copyId) throw new ContractError("Working copy changed.");
        return snapshot.files.find((image) => fingerprintJson(image.file) === fingerprintJson(target.file))?.version;
      })();
      if (before?.kind === "symlink") throw new ContractError("Refusing to replace a symlink.");
      let text: string;
      if (id === "edit") {
        const readAuthorization = await authorize(options, {
          ...authorization.request, id: randomUUID(), operation: "read",
          parameters: { maxBytes, parentRequestId: authorization.request.id },
        }, cancellation);
        const read = await workspace.readAllowedFile(agentId, target.file, { ...cancellation, copyId: target.copyId, maxBytes, authorization: readAuthorization });
        if (read.truncated || (before && (before.kind !== "file" || before.sha256 !== createHash("sha256").update(read.text).digest("hex")))) throw new ContractError("Cannot edit a truncated or changed file.");
        text = applyExactReplacements(read.text, editPairs(args));
      } else text = stringArg(args, "content");
      const bytes = Buffer.from(text);
      if (bytes.length > MAX_BYTES) throw new ContractError("Write exceeds byte budget.");
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const content = await options.putBlob(bytes);
      if (!content.id || content.sha256 !== sha256 || content.sizeBytes !== bytes.length) throw new ContractError("Blob store returned an invalid content reference.");
      const image: FileImage = {
        file: target.file, content,
        version: { kind: "file", mode: before?.kind === "file" ? before.mode : 0o644, sha256, sizeBytes: bytes.length },
      };
      await revalidateAuthorization(policy, workspace, authorization, cancellation);
      await workspace.writeStaged(authorization, image, cancellation);
      return { text: `${id === "edit" ? "Edited" : "Wrote"} ${target.file.path}`, details: { sha256, sizeBytes: bytes.length } };
    },
  });
  const bash: PolicyBackedTool = {
    capability: capability("bash", "command", ["command", "command-network"]),
    async describeOperation(agentId, args) {
      const command = stringArg(args, "command");
      assertCommandText(command);
      const network = args.network ?? "off";
      if (network !== "off" && network !== "approved") throw new ContractError("Invalid command network mode.");
      const timeoutMs = args.timeout === undefined ? integerArg(args, "timeoutMs", DEFAULT_COMMAND_TIMEOUT_MS, MAX_COMMAND_TIMEOUT_MS)
        : integerArg(args, "timeout", DEFAULT_COMMAND_TIMEOUT_MS / 1000, MAX_COMMAND_TIMEOUT_MS / 1000) * 1000;
      if (args.timeout !== undefined && args.timeoutMs !== undefined) throw new ContractError("Specify timeout OR timeoutMs.");
      const maxOutputBytes = integerArg(args, "maxOutputBytes", MAX_BYTES, MAX_BYTES);
      const copy = await metadata(agentId);
      const snapshot = await policy.effective(agentId);
      const scope = await workspace.commandScope(agentId, snapshot);
      return {
        id: randomUUID(), agentId, toolId: "bash", operation: "command",
        target: { kind: "command", copyId: copy.id, cwd: fileFor(copy, { rootId: args.rootId ?? copy.roots[0]?.id ?? "", path: "" }) },
        parameters: { command, network, timeoutMs, maxOutputBytes, scope: { cwd: scope.cwd, mounts: scope.mounts.map((mount) => ({ ...mount })), env: { ...scope.env } } },
      };
    },
    async execute(authorization, _args, cancellation = {}): Promise<HarnessToolResult> {
      const { request: operation } = authorization;
      const target = operation.target;
      if (target.kind !== "command") throw new ContractError("Expected a command target.");
      const params = operation.parameters;
      const network = params.network === "approved" ? "approved" : "off";
      let networkAuthorization: AuthorizedOperation | undefined;
      if (network === "approved") networkAuthorization = await authorize(options, { ...operation, id: randomUUID(), operation: "command-network" }, cancellation);
      const snapshot = await revalidateAuthorization(policy, workspace, authorization, cancellation);
      if (networkAuthorization) await revalidateAuthorization(policy, workspace, networkAuthorization, cancellation);
      if (network === "approved" && snapshot.commandNetwork !== "approved") throw new ContractError("Command networking is not enabled by current policy.");
      if (await copyId(operation.agentId) !== target.copyId) throw new ContractError("Working copy changed.");
      const scope = await workspace.commandScope(operation.agentId, snapshot);
      if (fingerprintJson(scope) !== fingerprintJson(params.scope)) throw new ContractError("Command scope changed since authorization.");
      await revalidateAuthorization(policy, workspace, authorization, cancellation);
      if (networkAuthorization) await revalidateAuthorization(policy, workspace, networkAuthorization, cancellation);
      const execution: CommandExecutionOptions = { ...cancellation, authorization, ...(networkAuthorization ? { networkAuthorization } : {}) };
      const result = await commands.run({
        id: operation.id, agentId: operation.agentId, copyId: target.copyId,
        command: String(params.command), ...scope, network,
        timeoutMs: Number(params.timeoutMs), maxOutputBytes: Number(params.maxOutputBytes),
      }, execution);
      const sandboxBlocked = blockedBashDetails(result);
      return {
        text: result.stdout + result.stderr,
        details: { exitCode: result.exitCode, termination: result.termination, truncated: result.truncated, ...(sandboxBlocked ? { sandboxBlocked } : {}) },
        isError: result.termination !== "exited" || result.exitCode !== 0,
      };
    },
  };
  return [...(["read", "list", "search", "write", "edit"] as const).map(fileTool), bash];
}

export function registerSandboxTools(registry: ToolRegistry, options: SandboxToolsOptions): void {
  for (const tool of createSandboxTools(options)) registry.register(tool);
}
