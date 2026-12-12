# Tool profiles — SPEC §3

Native Pi 1.4.0 extension with the existing managed callback retained for controlled children
and tests. The default factory joins the native coordinator (six default features plus opt-in
repository-map). Standalone means `pi -ne -e extensions/tool-profiles/index.ts`, not `npm start`; `/profile` is
registered synchronously through `defineManagedExtension`'s third `NativeRegistration` callback.
No sibling feature imports, second policy engine, alternate root session or sidebar.

## Wiring and public API

The default export needs **no injected ports**. It binds:

- `runtime.workspace.policyFor(agentId)` — profile-independent workspace creation ceiling.
- `runtime.sessions.setProfile(agentId, profileId, policyRevision)` — durable session metadata
  referencing the already installed central policy.

Native Pi can load `tool-profiles` alone. The coordinator uses the shared `nativeServicesFactory`
from `core/runtime/native-composition.ts`; this feature does not create another service factory.
Pi retains authentication, model
selection, settings, history, native session identity and UI ownership.

Composition restores the durable selection before `onLifecycle.ready(runtime, host)` binds a
controller with `signal: host.signal`. In a persistent session, `/profile`
calls `native.requireRuntime(ctx)` and checks its controller belongs to that runtime. Cleanup
unsubscribes and clears status on new/resume/fork/reload; retired commands and late asynchronous
activation results cannot update a replacement runtime. Registration never resets a saved
selection to Write. A genuinely new native session receives the broker's initial profile.

Trusted bootstrap constructor: `createNativeCompositionFactory({ workspaceFactory?,
profileStoreFactory?, os?, commandBackend? })`. `profileStoreFactory` takes the exported
`ProfileStoreOptions` and returns a `ProfileStore`; the default is the same durable store used
by this feature. No authentication/model/provider constructor port is needed here.

Exports from `extensions/tool-profiles/index.ts`:

- `new ToolProfilesController({ runtime, ports?, store?, signal? })`: `list()`, `create(draft)`,
  `duplicate(profileId, name)`, `activate(profileId)`, `reopen()`, `describe()`, `command(args)`.
- `new ProfileStore({ projectDirectory, privateStoreDirectory })`: `list(context)`,
  `create(draft, context)`, `duplicate(source, name, context)`, `upsert(profile, context)`.
- `builtinProfiles(context, workspacePolicy)`, `validateProfile(value, context)`,
  `validateCustomProfiles(value, context)`, `ProfileValidationError`, `BUILTIN_IDS`.
- `createToolProfilesExtension({ portsFor? })`, `requireBackendPorts(runtime)`.
- `registerNativeProfiles(pi, native, { portsFor? })`: the synchronous native callback;
  `native` is the shared `NativeFeatureAccess`, not a second runtime.

### Third-party tools in persistent Pi TUI sessions

Use **`/profile` → Edit** to select tools from loaded extensions. Eligible tools are listed by name
and source and start off in every profile, including Write. Duplicating a profile does not copy
third-party selections. Edits to the active profile apply at the next safe boundary; switching profiles
keeps the chat.

This covers Pi file-loaded extension tools with `direct` or `model-only` exposure. A selection is for
top-level model calls only, not nested calls, managed children, or memory-only sessions. It gives no
broker permissions or sandboxing: the selected tool runs with its extension's normal host access.
Broker names and MCP/Code Mode keep their existing routes; `agent`, `steer_subagent`,
`get_subagent_result`, and `list_models` can be third-party selections only when pi-config's subagents
feature is not loaded. This never enables the harness subagent capability.

Selections are tied to Pi's loader path, source, scope and origin plus the exact tool name. An
uninstalled tool is shown as unavailable and can be removed. Reinstalling with the same loader
identity restores a saved selection; a different source or path does not inherit it. This identifies
an installation, not the code version at that location. Use the picker rather than adding IDs by hand.

Off means no active model declaration and no execution through Pi's dispatch route. It does not hide
registered metadata from Pi, tool discovery, or extensions, or remove earlier chat content. Pi may run
an extension's `prepareArguments` before the dispatch guard. This is selection for trusted code, not
interception of extension callbacks or host operations.

### Pi MCP tools

Stock `builtin:mcp` tools are not selectable in `/profile`. With the package installed, start Pi
with `-e /absolute/path/to/pi-config/core/pi/mcp-extension.ts` and no other `/mcp` adapter. Then
use **`/profile` → Edit** to select tools by server. They are off in default profiles. See the
[setup and disable instructions](../../README.md#mcp-tools-in-profile).

### Memory-only sessions (`pi --no-session`)

Every new or reloaded memory session starts in **Minimal** (no model tools). `/profile` uses the
shared picker and project catalog, including **Write**, custom profiles, catalog editing and reload.
Text profile commands also work with RPC UI, but not in print or JSON mode. A switch preserves chat;
if a run is busy, the selection is queued until it settles, after its continuations.

Only native broker-backed file tools are available to the model. Subagents, attachments, model
shell, MCP, Code Mode and other extension tools stay disabled. Manual `!`/`!!` in the TUI keep
their separate sandbox route. Chat and selection are not saved. The catalog and workspace broker
use `.harness`, including before/after file images for review or recovery. In the TUI with edit-review
loaded, use `/review` to review edits. Reopen the same checkout in memory mode and confirm
`/review recovery` to reconcile a pending transaction. This uses the journal’s original permissions
only for the recorded transaction, without activating or restoring a profile. Current workspace
restrictions or content conflicts can still block recovery.

### Native ACP gateway bridge

The SDK-hosted ACP gateway can use the shared Pi `pi.events` bus (no module identity lookup) with
`NATIVE_PROFILES_REQUEST = "pi-config:tool-profiles:v1:request"` and
`NATIVE_PROFILES_CHANGED = "pi-config:tool-profiles:v1:changed"`, exported from this extension.
Requests are objects with callback replies; every active feature listener may observe the broadcast,
but only the listener bound to the current live native session handles it. Wire shapes:

```ts
interface Choice { id: string; name: string; description: string; selected: boolean }
type Request =
  | { type: "list"; reply: (result: { choices: Choice[]; selectedId: string; queuedId?: string; blocked?: string } | { error: string }) => void }
  | { type: "set"; id: string; reply: (result: { selectedId: string; name: string; queuedId?: string; queuedName?: string } | { error: string }) => void }
  | { type: "subscribe"; changed: (notice: { reason: "changed" }) => void;
      reply: (unsubscribe: () => void) => void };

pi.events.emit(NATIVE_PROFILES_REQUEST, request);
pi.events.on(NATIVE_PROFILES_CHANGED, (notice: { reason: "changed" }) => {
  // Re-request list; this is an invalidation signal, not authoritative state.
});
```

`set` and `/profile switch` share the same serialized selection path and central policy authorization.
While busy, `set` returns the current `selectedId`/`name` and the separate `queuedId`/`queuedName`.
`list` returns the active ID, optional queued ID, and a reason when admission is blocked. Consumers
should resync with `list` on a `changed` notice. No model-provided text is accepted as a request source.

`context` is `{ registry: ToolRegistry, rootIds: readonly string[] }`. Optional
`ToolProfilesPorts` has exactly `workspacePolicyFor(agentId)` and
`setProfile(agentId, profileId, policyRevision)`; it exists for explicit adapters/tests,
not as a prerequisite for normal startup. All constructors/types are exported.

**Broker catalog:** the native factory uses `builtinProfiles(context, workspaceCeiling)` plus
`ProfileStore.list(context)` for root restoration and child preparation, including custom IDs.
The protected project metadata (`.harness/session-policy.json`) stores the last explicit root choice
and any pending selection per chat. A persistent native Pi session file is required; no synthetic
transcript path is created.

**Stock Pi 1.4.0 boundary:** Pi drains its native follow-up queue inside the current agent run. Those
messages, steering, and tool continuations retain the old policy. A queued profile can take effect at
awaited `agent_settled` or before a fresh prompt is admitted; this includes extension-owned follow-ups
submitted as fresh prompts. An invalid queued profile blocks fresh user input until repaired. No
private queue manipulation or steering extension is required.

**Late tools:** after registering a policy-backed tool during `ready`, its owner should await
`refreshNativeProfile(runtime)` from `core/runtime/native-composition.ts` before returning.
This refreshes the same durable selected ID, including registry indirect policy and native
active tools; it does not select Write or widen Ask/Minimal/custom profiles. Ready hooks run
sequentially before commands become available, so do not launch this refresh in the background
or race it with user-triggered profile activation. If Pi or another extension activates a tool outside the
profile later, the request guard removes it from the active set and the outgoing declarations. The
execution policy still checks each call independently.

**Context and caching:** Switching profiles keeps the chat, including earlier tool results and
attachments. The switch changes tool availability, not conversation history. Pi records tool and
system prompt changes as deltas. A model that supports those deltas can reuse the unchanged prompt
prefix; on other providers, a changed tool list or system prompt can reduce cache hits. Changing only
permission rules without changing the declared tools does not itself require a prompt change.

## Commands and format

Built-ins appear in the order Write, Ask, Minimal, followed by custom profiles. These names describe built-in defaults, not immutable tool lists: **Edit** stores project-local selections in the existing catalog's optional `builtinTools` mapping, keyed by built-in ID. Unconfigured built-ins keep their defaults. Tool edits do not change a profile's fixed command setting or bypass workspace and parent limits. Built-ins cannot be renamed, have permissions edited, or be deleted. Saving an edit does not select a different profile or change a running turn; active-profile edits apply at a safe boundary. The tool editor lists built-in Pi tools first, then callable extension and MCP tools by source and name. Indirect broker-only routes are not callable entries. Other Pi host tools appear as disabled rows with a “not managed by profiles” reason. A saved but currently unavailable selection is preserved unless explicitly disabled. Code Mode (`codemode`) and discovered MCP tools are opt-in, not enabled by discovery.

- `/profile`: terminal picker with active/queued markers and catalog management. Outside the TUI, displays profile details as text.
- `/profile show`: selected name/ID and effective revision/capabilities, without opening the picker.
- `/profile list` or `/profile ls`: built-ins and custom IDs; marks the active selection.
- `/profile <id or exact display name>`: activate by stable ID or exact display name, case-insensitively. Management commands take precedence; use the ID to disambiguate a matching display name.
- `/profile switch <id>`: legacy alias to activate by stable ID.
- `/profile create <name>`: save a conservative Minimal-derived draft; does not activate it.
- `/profile create <JSON draft>`: save explicit rules; omit `id` and `schemaVersion`.
- `/profile duplicate <id> <new name>`: copy rules with a fresh `custom-<UUID>` ID.
- `/profile reload`: revalidate and apply at the safe boundary if a run is active.

Saving a picker draft does not select it. Editing the active profile leaves a running response's
permissions unchanged. Deleting the active or queued profile blocks the next fresh run unless a
valid replacement is explicitly selected. Deleting the remembered profile keeps its ID as the
project preference, so a new chat uses Ask with a notice rather than defaulting to Write.

Settings are stored at `runtime.scope.configuration.privateStoreDirectory/tool-profiles.json`. MCP and Code Mode come from Pi's own built-in `mcp`, `codemode`, and `tool-search` extensions (configured with Pi's `mcp.json` and `/mcp`); profiles only decide which of their tools are on. The profile ID of a built-in MCP tool is Pi's registered tool name, `mcp__<server>__<tool>` (plus `list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource`, `tool_search`, and `codemode`). Names are stable while the server and its tool set are stable, but Pi may append hash suffixes for collisions or overlong names, so a saved selection can become unavailable after server changes; re-select it in the picker. Only tools registered by Pi's Code Mode/tool-search built-ins and by pi-config's profiled loader of Pi's MCP extension (trusted by its exact file path) are managed this way: an ordinary extension tool that happens to be named `mcp__…` is not toggleable and is denied. All of these are OFF by default in every built-in profile, including Write. Pi's MCP resource tools (`list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource`) are global, not per-server: selecting one reaches resources on every enabled, resource-capable server, including servers whose other tools are unselected. Legacy `mcp_<48 hex>` IDs from the previous pi-config MCP bridge are kept in files but inert. Zed-forwarded MCP servers are not supported.

For example, custom profile tools may contain an MCP tool:

```json
"tools": ["read", "mcp__github__search_issues"]
```

The example name is illustrative; use the exact name shown by the picker. Edit the catalog atomically and use `/profile reload` to revalidate it.

```json
{
  "schemaVersion": 1,
  "profiles": [{
    "schemaVersion": 1,
    "id": "custom-example",
    "name": "Read source",
    "tools": ["read", "list", "search"],
    "read": [{ "rootId": "project", "relativePrefix": "src", "effect": "allow" }],
    "write": [],
    "command": "deny",
    "commandNetwork": "off"
  }]
}
```

Use real registered tool IDs and workspace root IDs. Approval rules are root-rule `effect`
and `command` (`allow | prompt | deny`); networking is `off | approved`. Empty root-rule
arrays deny scope. IDs are independent of names; built-in IDs cannot be replaced. Loaded
files are untrusted: unknown fields/schema, missing tools, malformed/conflicting root rules,
invalid approvals, duplicate IDs, and oversized/invalid UTF-8 JSON reject the entire catalog.
No automatic reset or migration occurs. Edit files atomically, then reload.

**Network ceiling.** `commandNetwork: "off"` gives bash no network. `"approved"` does not mean
"any host": native bash reaches only the domains in `sandbox.json` `network.allowedDomains`
(global ∪ trusted project, plus hosts you allowed at a prompt), never `deniedDomains`. Other hosts
prompt (once/session/project/everywhere) when a UI exists, else are denied. See
`extensions/sandbox/README.md` § Bash network domains.

pi-config no longer keeps its own MCP approval store; any old `pi-config-mcp/approvals.json` is ignored.

## Enforcement, persistence and limits

Write defaults to registered policy-backed tools, including native aliases and other policy-backed capabilities; picker selections remain subject to workspace and parent limits. Native SDK argument schemas stay with host overrides. Ask defaults to its original registered read/list/search tools, including read-only `grep`, `find`, and `ls` aliases, but those defaults can be edited under the read/list/search restriction. Minimal defaults to no callable tools, commands, writes, or networking; it can be edited to add read/list/search tools, while retaining workspace read rules for explicit user attachments. Attachment authorization remains the workspace/attachment owner's responsibility.

Pi's built-in MCP reads user `mcp.json` and, per Pi's project-trust rules, project `.pi/mcp.json`. Discovery does not enable tools: select them in the profile first. Unselected or late-registered MCP tools are hidden from the model, from Code Mode's description and script discovery (`ALL_TOOLS`/`searchTools`) and from `tool_search`: pi-config loads Pi's MCP extension through an in-memory exposure overlay that registers them as `hidden` (fail-closed until the root profile is applied). `mcp.json` (global or project) is never modified by profiles; `/mcp` exposure editing is unchanged. A profile switch re-registers the affected tools with their configured or hidden exposure without reconnecting servers; a call already running when its tool becomes hidden is not cancelled, only later calls are denied. A server with any unselected tool loses its configured description and `initialize` instructions in Code Mode's `describeNamespace()` and the `mcp_servers` system-prompt section; a server with no selected tool is omitted from that section. Their calls are also denied by the route check. Code Mode is opt-in; its inner tool calls go through the same profile route check, so it cannot reach tools the profile does not include.

Activation serializes under the agent input lock, installs a deny-all transition, resolves
through central policy against the workspace and parent ceiling, installs the fresh revision,
updates registry indirect policy and runner visibility, rechecks approvals, then persists the
selected ID/revision. Visibility uses `directToolsAllowedBy(effective)`, not selected tools;
`AgentRunner.setVisibleTools` is the host's Pi `setActiveTools` adapter. Dispatch and each nested
call must independently reauthorize through the shared registry. Pending resolutions do not
activate prospective permissions. Reopening reads durable selection before transition install
hooks can synchronize temporary metadata.

`PolicyService.install` is the authority commit point; policy, Pi visibility and session
metadata are **not one atomic transaction**. Failures attempt a fresh deny-all installation,
never restore an older broader policy, and report a failed fence as an aggregate error requiring
runner shutdown. Policy/approval backends own stale-grant rejection. Parent-wide live revocation,
resource discovery, native attachments/shell interception and broker IPC remain host/backend
responsibilities. Native root visibility goes through its public `pi.setActiveTools` adapter;
registry authorization remains mandatory for actual direct and indirect execution. Native
profile errors never shut down Pi or fall back to a managed root.

Storage uses private directories/files (0700/0600 on creation), bounded validated reads,
private temporary writes, file fsync, rename and directory fsync. Transactions use shared
`core/store/files.ts` native OS flock with a five-second acquisition timeout. Native protocol 7
is required; there is no fallback. The OS releases ownership on close or SIGKILL;
`tool-profiles.lock` remains on disk and must not be unlinked. Legacy private lock-file contents
do not imply ownership or require cleanup. Symlinks, multiply linked files and nonprivate modes
reject. One trusted broker owns mutation. A directory-fsync failure after rename is an uncertain
commit: reload before retrying. Portable path checks do not claim protection against a hostile same-UID
process racing ancestor replacement. The host must keep the private store out of workspaces,
mounts, suggestions and model context.

## Hard deny list

Profiles cannot grant access to deny-listed paths (defaults `.env`, `.env.*`, `*.pem`, `*.key`, plus `~/.pi/agent/pi-config/sandbox.json` and trusted `<project>/.harness/sandbox.json` additions). That includes `write`-everything profiles and approvals. See `extensions/sandbox/README.md` for format and precedence; enforcement lives in core policy, so it holds when this extension is loaded alone.

## Validation

```sh
node --experimental-strip-types --test tests/extensions/tool-profiles/*.test.ts
```

Tests retain managed callback coverage and use the real `nativeServicesFactory`, native SDK
schemas/session manager, workspace/policy/session services and public-API UI fixtures. They
cover disabled host-only tool names, selectable policy-backed extension tools, framed toggle UI,
new/resume/fork/reload restoration, late-tool refresh, cancelled activation,
Ask/Minimal direct/indirect denial, custom catalogs, validation, inherited ceilings and SIGKILL
flock recovery. All filesystem fixtures stay in `tests/extensions/tool-profiles/`; provider,
authentication and model operations are never invoked. These are not a physical-terminal,
all-feature (six default plus opt-in repository-map) or live provider acceptance test.
