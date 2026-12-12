import { isDeepStrictEqual } from "node:util";
import { constants } from "node:fs";
import type { Stats } from "node:fs";
import { lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { createKeyedLock } from "../locks.ts";
import { privateStoreDirectory } from "../runtime/scopes.ts";
import { withFileLock } from "../store/files.ts";
import type { PolicySnapshot, ToolProfile } from "../policy/index.ts";
import { BUILTIN_IDS, builtinProfiles, externalToolName, MAX_SETTINGS_BYTES, object, ProfileValidationError, validateBuiltinTools, validateCustomProfiles, validateExternalToolEdit, validateExternalToolSelections, validateProfile, withBuiltinTools } from "./schema.ts";
import type { BuiltinTools, ProfileDraft, ProfileValidationContext } from "./schema.ts";

export interface ProfileStoreOptions {
  readonly projectDirectory: string;
  readonly privateStoreDirectory: string;
}

interface CatalogState {
  readonly profiles: readonly ToolProfile[];
  readonly builtinTools?: BuiltinTools;
}

function fullCatalog(state: CatalogState, context: ProfileValidationContext, workspace: PolicySnapshot,
  defaultWriteTools?: readonly string[]): readonly ToolProfile[] {
  return Object.freeze([...builtinProfiles(context, workspace).map(profile => {
    const id = BUILTIN_IDS.find(id => id === profile.id)!;
    const tools = state.builtinTools?.[id] ?? (id === "write" ? defaultWriteTools : undefined);
    return tools === undefined ? profile : withBuiltinTools(profile, tools, context.registry.capabilities(), workspace.write);
  }), ...state.profiles]);
}

const policyToolIds = (tools: readonly string[]) => tools.filter(id => !externalToolName(id));

function admittedTools(tools: readonly string[], external: readonly string[] | undefined): readonly string[] {
  const admitted = new Set(external);
  return Object.freeze(tools.filter(id => !externalToolName(id) || admitted.has(id)));
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function sameProfile(left: ToolProfile, right: ToolProfile): boolean {
  return isDeepStrictEqual(left, right);
}

function privateFile(stat: Stats, path: string): void {
  if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 ||
      (process.getuid && stat.uid !== process.getuid())) {
    throw new Error(`${path}: expected a singly linked, owner-only regular file (mode 0600)`);
  }
}

/** Native flock releases on close or process death; its persistent name is never unlinked. */
export class ProfileStore {
  readonly directory: string;
  readonly file: string;
  private readonly project: string;
  private readonly lock = createKeyedLock();

  constructor(options: ProfileStoreOptions) {
    if (!isAbsolute(options.privateStoreDirectory)) throw new Error("privateStoreDirectory must be absolute");
    this.project = resolve(options.projectDirectory);
    this.directory = privateStoreDirectory(this.project, options.privateStoreDirectory);
    this.file = join(this.directory, "tool-profiles.json");
  }

  async list(context: ProfileValidationContext): Promise<readonly ToolProfile[]> {
    return this.transaction(context, state => ({ result: state.profiles }));
  }

  async catalog(context: ProfileValidationContext, workspace: PolicySnapshot, defaultWriteTools?: readonly string[]): Promise<readonly ToolProfile[]> {
    return this.transaction(context, state => ({ result: fullCatalog(state, context, workspace, defaultWriteTools) }));
  }

  async create(draft: unknown, context: ProfileValidationContext): Promise<ToolProfile> {
    const fields = object(draft, "draft", ["name", "tools", "read", "write", "command", "commandNetwork"]);
    return this.upsert({ ...fields, schemaVersion: 1, id: `custom-${randomUUID()}` }, context);
  }

  async duplicate(source: ToolProfile, name: string, context: ProfileValidationContext): Promise<ToolProfile> {
    const { name: _name, id: _id, schemaVersion: _schemaVersion, ...rules } = validateProfile({ ...source, tools: policyToolIds(source.tools) }, context);
    return this.create({ ...rules, name } satisfies ProfileDraft, context);
  }

  async upsert(value: unknown, context: ProfileValidationContext): Promise<ToolProfile> {
    const profile = validateProfile(value, context, "profile", "edit");
    if (BUILTIN_IDS.some((id) => id === profile.id)) throw new ProfileValidationError("profile.id", "built-ins cannot be replaced");
    return this.transaction(context, (state) => {
      const { profiles } = state;
      validateExternalToolEdit(profile.tools, profiles.find(entry => entry.id === profile.id)?.tools ?? [], context);
      const next = [...profiles.filter((entry) => entry.id !== profile.id), profile].sort((a, b) => a.id.localeCompare(b.id));
      return { save: { ...state, profiles: next }, result: profile };
    });
  }

  /** Compare-and-swap against the current catalog, including any built-in override. */
  async update(expected: ToolProfile, draft: ProfileDraft, context: ProfileValidationContext, workspace?: PolicySnapshot): Promise<ToolProfile> {
    const builtinId = BUILTIN_IDS.find(id => id === expected.id);
    if (builtinId && !workspace) throw new ProfileValidationError("profile.id", "built-in edits require a workspace policy");
    const fields = object(draft, "draft", ["name", "tools", "read", "write", "command", "commandNetwork"]);
    const profile = validateProfile({ ...fields, schemaVersion: 1, id: expected.id }, context, "profile", "persisted");
    const prior = validateProfile(expected, context, "expected", "persisted");
    return this.transaction(context, (state) => {
      const { profiles } = state;
      const current = (builtinId && workspace ? fullCatalog(state, context, workspace) : profiles).find(entry => entry.id === expected.id);
      if (!current) throw new ProfileValidationError("profileId", `unknown custom profile ${expected.id}`);
      if (!sameProfile(current, prior)) throw new ProfileValidationError("profileId", `profile ${expected.id} changed; reload before editing`);
      validateExternalToolEdit(profile.tools, current.tools, context);
      if (!builtinId && profile.tools.includes("thread-read") && !current.tools.includes("thread-read") &&
          !context.registry.capabilities().some(tool => tool.id === "thread-read")) {
        throw new ProfileValidationError("draft.tools", "cannot add an unregistered tool");
      }
      if (builtinId && workspace) {
        const { tools, ...fixed } = profile;
        const { tools: currentTools, ...currentFixed } = current;
        if (!isDeepStrictEqual(fixed, currentFixed)) throw new ProfileValidationError("draft", "only built-in tools can be edited");
        const registered = new Set(context.registry.capabilities().map(tool => tool.id));
        if (tools.some(id => !externalToolName(id) && !registered.has(id) && !currentTools.includes(id))) {
          throw new ProfileValidationError("draft.tools", "cannot add an unregistered tool");
        }
        const result = withBuiltinTools(current, tools, context.registry.capabilities(), workspace.write);
        return { save: { ...state, builtinTools: { ...state.builtinTools, [builtinId]: tools } }, result };
      }
      const next = [...profiles.filter((entry) => entry.id !== profile.id), profile].sort((a, b) => a.id.localeCompare(b.id));
      return { save: { ...state, profiles: next }, result: profile };
    });
  }

  /** Delete only the exact version the user confirmed; never chooses a replacement. */
  async delete(expected: ToolProfile, context: ProfileValidationContext): Promise<ToolProfile> {
    if (BUILTIN_IDS.some((id) => id === expected.id)) throw new ProfileValidationError("profile.id", "built-ins cannot be deleted");
    const prior = validateProfile(expected, context, "expected", "persisted");
    return this.transaction(context, (state) => {
      const { profiles } = state;
      const current = profiles.find((entry) => entry.id === expected.id);
      if (!current) throw new ProfileValidationError("profileId", `unknown custom profile ${expected.id}`);
      if (!sameProfile(current, prior)) throw new ProfileValidationError("profileId", `profile ${expected.id} changed; reload before deleting`);
      return { save: { ...state, profiles: profiles.filter((entry) => entry.id !== expected.id) }, result: current };
    });
  }

  private async ensureDirectory(): Promise<void> {
    if (await realpath(this.project) !== this.project) throw new Error("Profile store project path must not traverse symlinks");
    let path = this.project;
    const parts = relative(this.project, this.directory).split(sep);
    for (const [index, part] of parts.entries()) {
      path = join(path, part);
      let created = false;
      try { await mkdir(path, { mode: 0o700 }); created = true; }
      catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      }
      const stat = await lstat(path);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${path}: profile store path must be a real directory`);
      if (index === parts.length - 1 && ((stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid()))) {
        throw new Error(`${path}: private store directory must be owned by this user with mode 0700`);
      }
      if (created) {
        const parent = await open(resolve(path, ".."), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try { await parent.sync(); } finally { await parent.close(); }
      }
    }
    if (await realpath(this.directory) !== this.directory) throw new Error("Profile store path escaped through a symlink");
  }

  private async transaction<T>(context: ProfileValidationContext, action: (state: CatalogState) => { result: T; save?: CatalogState }): Promise<T> {
    return this.lock.withLock(this.file, async () => {
      await this.ensureDirectory();
      return withFileLock(this.directory, "tool-profiles.lock", async () => {
        const { result, save } = action(await this.read(context));
        if (save) {
                  const document = this.catalogDocument(save);
                  this.validateCatalog(document, context);
                  await this.save(document);
                }
        return result;
      }, { timeoutMs: 5000 });
    });
  }

  private validateCatalog(value: unknown, context: ProfileValidationContext): CatalogState {
    const { builtinTools, externalTools, ...custom } = object(value, "settings", ["schemaVersion", "profiles", "builtinTools", "externalTools"]);
    const stored = validateCustomProfiles(custom, context, "persisted");
    const overrides = builtinTools === undefined ? undefined : validateBuiltinTools(builtinTools, context);
    // A selection needs both its profile entry and its admission. Adding an ID to either alone is not a grant.
    const external = validateExternalToolSelections(externalTools === undefined ? {} : externalTools,
      [...Object.keys(overrides ?? {}), ...stored.map(profile => profile.id)]);
    const profiles = Object.freeze(stored.map(profile => Object.freeze({ ...profile, tools: admittedTools(profile.tools, external.get(profile.id)) })));
    return overrides === undefined ? { profiles } : { profiles, builtinTools: Object.freeze(Object.fromEntries(
      Object.entries(overrides).map(([id, tools]) => [id, admittedTools(tools, external.get(id))]))) };
  }

  private catalogDocument(state: CatalogState) {
    const externalTools: Record<string, readonly string[]> = {};
    const record = (id: string, tools: readonly string[]) => {
      const selected = tools.filter(tool => externalToolName(tool));
      if (selected.length) externalTools[id] = selected;
    };
    for (const profile of state.profiles) record(profile.id, profile.tools);
    for (const [id, tools] of Object.entries(state.builtinTools ?? {})) record(id, tools);
    return { schemaVersion: 1, ...state, ...(Object.keys(externalTools).length ? { externalTools } : {}) };
  }

  private async read(context: ProfileValidationContext): Promise<CatalogState> {
    let file: FileHandle;
    try { file = await open(this.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) { if (isMissing(error)) return { profiles: Object.freeze([]) }; throw error; }
    try {
      const stat = await file.stat();
      privateFile(stat, this.file);
      if (stat.size > MAX_SETTINGS_BYTES) throw new ProfileValidationError("settings", "file exceeds 1 MiB");
      const buffer = Buffer.alloc(MAX_SETTINGS_BYTES + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length > MAX_SETTINGS_BYTES) throw new ProfileValidationError("settings", "file exceeds 1 MiB");
      let value: unknown;
      try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length))); }
      catch (error) { throw new ProfileValidationError("settings", `invalid UTF-8 JSON: ${error instanceof Error ? error.message : String(error)}`); }
      return this.validateCatalog(value, context);
    } finally { await file.close(); }
  }

  private async save(document: unknown): Promise<void> {
    const contents = `${JSON.stringify(document, null, 2)}\n`;
    if (Buffer.byteLength(contents) > MAX_SETTINGS_BYTES) throw new ProfileValidationError("settings", "file exceeds 1 MiB");
    const temporary = join(this.directory, `.tool-profiles-${randomUUID()}.tmp`);
    const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    let renamed = false;
    try {
      try {
        await file.chmod(0o600);
        await file.writeFile(contents, "utf8");
        await file.sync();
      } finally { await file.close(); }
      // Do not replace a newly introduced symlink or unsafe file, even though rename itself would not follow it.
      try { privateFile(await lstat(this.file), this.file); }
      catch (error) { if (!isMissing(error)) throw error; }
      await rename(temporary, this.file);
      renamed = true;
      const directory = await open(this.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try { await directory.sync(); } finally { await directory.close(); }
    } finally {
      if (!renamed) await unlink(temporary).catch((error: unknown) => { if (!isMissing(error)) throw error; });
    }
  }
}
