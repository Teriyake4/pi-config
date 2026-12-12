# Native Pi foundation (reviewed Pi 1.4.0 / 1.6.0)

## Authority and current stage

Run the normal installed `pi` command. Native Pi owns the root session, terminal UI,
login/authentication, providers, model selection, settings, history and session picker.
No root launcher, alias, second `AgentSession`, alternate TUI or auth discovery.
`SPEC.md` identifies native Pi as canonical and retains the former managed-root design
as historical context; the native migration requirements supersede those parts. Delegation and `/agents` share the subagents entry; **there is no sidebar**.

Each feature entry can be loaded alone with `pi -ne -e <entry>`. The coordinator lazily imports
core's default composition unless a trusted loader supplied a factory. Unavailable services
block tool execution and interactive shell commands rather than falling back to Pi/host tools.
The six default entries and the opt-in repository map use the same startup path.

## Native startup and live edit review

Sparse startup behavior is qualified to a newly created macOS native live TUI root with
`extensions/edit-review` enabled, the built-in verified supervisor, and no SSH socket opt-in.
It does not apply to existing dense records, profile-only/non-live sessions, ACP, legacy paths, or
Linux. This statement concerns pi-config's activation path only, not other Pi startup discovery.
For this path, startup installs the initial profile but does not scan the checkout or import Git
objects. On the first and subsequent turns, pi-config skips the per-turn file-authority receipt rather
than scanning the checkout. Native-root history attachments remain unavailable while the root is
sparse, including attachments from earlier native roots. Stock Pi chat and permitted managed-child
history are unaffected. Current files are read on demand, with edit-review journal preimages; broad commands and ordinary sparse-child work use bounded
snapshots on demand. A sparse root does not set up or import a private Git view. Only an explicit
child with `isolation: "worktree"` from a sparse root sets up a private detached worktree; setup
failure fails closed. Strict worktree mode is explicit and is the mode that imports Git state. Exact-file writes authorize each missing directory, validate its
absence and ancestor chain, and journal the directory intent before installation. Reject parks only
matching attributed empty directories; Undo restores them only to safe destinations. Editor
replacements are preserved; this is not blanket mkdir permission. Memory-profile and chat semantics
are preserved.

The default native feature set loads `extensions/edit-review` alongside the shared core. Its native
TUI root uses live editing for authorized `write` and `edit` calls: project files change immediately
and are recorded for review. Review is the default; session-local `/review skip` is off by default
and affects only eligible future successful tasks. Existing staged sessions, child sessions, and
ACP's default read-only review remain staged. The live menu puts **Review Changes** first, then
**Keep All** and **Reject All**, followed by per-file choices; each file menu offers Review, Keep,
Reject, then Back. Live Keep and Reject are explicit, immediate decisions: Keep updates review metadata without rewriting bytes;
Reject rolls back owned bytes only if current content still matches, otherwise preserving later saves.
A grouped live decision is one undoable journal group: `/review undo` attempts only the latest
still-undoable group, including its selected files/hunks, and fails closed on conflicts. Text
modification hunks are supported; binary, rename, and changes without eligible text hunks are
whole-change-only. In the live panel, `y`/`d` mark the focused live file or hunk Keep/Reject (repeat
to clear) and Enter applies all marks as one undoable decision; Space/`x`/`a`/`n` selection keys apply
only to the staged-descendant panel. See `extensions/edit-review/README.md` for the authoritative key
list and menu behavior.

Ordinary Bash and interactive `!` commands in a newly created built-in default live TUI session do
not prompt when the optional `sandbox` feature is absent: the initial command policy is `allow`.
Commands still route through the native sandbox backend, and networking remains off. Loading the
optional `sandbox` feature preserves its existing approval behavior. Resuming an older session keeps
its saved policy; an existing prompt-only command policy is not migrated.

A writable command view is available only when the workspace broker and supervisor provide live-view,
completion, and verified-exit guarantees. A qualifying Linux supervisor seeds a private writable view
from permitted current project files and promotes eligible deltas only after verified normal
termination and cleanup; it does not copy the view wholesale. Cancellation before durable promotion
admission transfers no output; after admission, late cancellation cannot interrupt the batch. This
writable path is distinct from read-only execution. Sparse macOS roots use fresh bounded read-only
per-command views; dense read-only fallback uses its saved mirror. Sparse views are always fresh. A stale dense mirror
blocks launch only while permitted files differ; if the mismatch persists, resolve pending edits, then
start `/new` to capture the current project. Neither route may fall back to a host shell when
unavailable or stale. The built-in supervisor advertises writable-view support
on Linux only. Direct live writes and eligible writable-command output support files under existing
parent directories. A Bash command that
creates only empty directories, with no eligible file output, is unsupported. Git administrative
metadata (including `.git`) is excluded. New paths classified as Git-ignored under the sealed
pre-command ignore rules are not transferred; edits to an already included file are still treated
as file deltas, regardless of an ignore pattern.

Project writes from either read-only route are not transferred;
temporary output stays private. These paths fail closed when unavailable or stale. No real Seatbelt or Bubblewrap enforcement testing is claimed.
Native review does not write Git's index, but external commands may; there is no index-preservation
or Git-atomicity guarantee. The active checkout binding checks actual `HEAD`, ref, and resolved
commit before and after exchanges—not index timestamps—and blocks detected branch/checkout changes.
Auto-keep applies only to eligible new changes and does not sweep earlier changes. Offline writable-
view fixtures validate broker seeding and delta promotion, but the command-runner fixture reads the
invocation protocol without executing the requested command in a real supervised process. Real
Linux sandbox enforcement remains unverified; this is not real process or OS-enforcement verification. Descendants remain staged and currently cannot
publish changes to the live root. See [edit review](../../extensions/edit-review/README.md) and
current behavior notes in [SPEC.md](../../SPEC.md).

A standalone extension entry from the current checkout may need the native safety binding built
first: run `npm run build:native` from the checkout when the binding is missing or stale. The
loader requires native protocol 7 and fails closed on a mismatch; `npm start` builds it as a
prerequisite.

## Verified SDK behavior

The locally linked package currently exports and declares version **1.6.0**, under
`/opt/homebrew/Cellar/pi-coding-agent/1.4.0/libexec/lib/node_modules/@earendil-works/pi-coding-agent`.
The directory name is not the installed version. The guard accepts only matching export/manifest
pairs for exactly 1.4.0 or 1.6.0; the package manifest declares the host SDK only as a `*`
peer dependency, while this runtime allowlist remains the compatibility gate. Existing 1.4.0
support is retained, not independently rerun here. Inspected 1.6.0's factory loader/tool refresh,
`AgentSession` base-tool override/runner reference/history projection and runtime lifecycle hooks;
file-loaded native composition, actual child execution/reopen/nested ownership, root-mediated
approval/retry and runtime replacement tests run offline without adapter changes.
This is bounded compatibility evidence, not a claim that the full suite or live providers pass.

Verified hook contracts:

- `dist/core/extensions/types.d.ts`: `ExtensionFactory` may return `void | Promise<void>`.
  `registerTool()` is a public API, including after initial load. `loader.js` stores the
  definition and calls `runtime.refreshTools()`; that refresh is a no-op before binding.
  Thus runtime registration is supported, not forbidden. We register guards/overrides
  during loading anyway, before any asynchronous service preparation.
- `SessionStartEvent.reason`: `startup | reload | new | resume | fork`.
  `SessionShutdownEvent.reason`: `quit | reload | new | resume | fork`.
  There is no invented `session_switch`/`session_new` event.
- Shutdown precedes extension-runtime teardown on replacement/reload. In `agent-session.js`,
  reload awaits shutdown, invalidates old runtime, reloads resources/builds runtime, then
  emits start with reason `reload`. Old Pi/command contexts must not be reused afterward.
- Each extension API has its own `events` wrapper. `loader.js` forwards it to the shared
  bus. `event-bus.js` invokes handler bodies synchronously before awaiting their results.
  Coordinator discovery uses a synchronous request/callback on that public bus, **not**
  a WeakMap keyed by the per-extension API/wrapper, process singleton or private SDK field.
- Pi catches extension lifecycle errors. Throwing from `session_start` is not an execution
  barrier. Every native override checks readiness at execution; a `tool_call` guard returns
  an explicit block for all tools while unavailable, including nested calls using Pi's
  documented tool dispatch. This does not constrain arbitrary trusted plugin JavaScript.

## Feature registration contract

Imports from `core/pi/index.ts`:

```ts
import { defineManagedExtension } from "../../core/pi/index.ts";

export default defineManagedExtension("feature-id", registerManaged, (pi, native) => {
  // This callback runs synchronously during ordinary Pi extension discovery.
  // native.mode === "native"; managed callback has no native access object.
  native.onLifecycle({
    async ready(runtime, host) {
      // Bind controllers/subscriptions using existing HarnessRuntime contracts.
      // host.reason, host.binding, host.context, host.history and host.signal are current.
      return async () => { /* unsubscribe/stop feature-owned resources */ };
    },
  });
  pi.registerCommand("example", {
    description: "Example control",
    async handler(_args, ctx) {
      const runtime = native.requireRuntime(ctx);
      // Resolve runtime on EACH invocation. Do not retain it across session replacement.
      void runtime;
    },
  });
});
```

Use the actual feature ID, not the illustrative `feature-id` above. Third callback type:
`NativeRegistration`. Access type: `NativeFeatureAccess`; lifecycle type: `NativeLifecycle`.
The callback registers commands, tools and Pi event hooks **now**, not from `ready`.
`ready` binds services and returns optional async cleanup. It runs after the selected module
registrations and service preparation, in module registration order. Cleanup runs in reverse.
`requireRuntime(ctx)` intentionally rejects while `ready` hooks are still being installed;
use their explicit runtime argument inside those hooks.

A missing native callback marks bootstrap unavailable; it never invokes the old managed
registration implicitly. That avoids silently installing legacy sidebar/private-host code.
`forManagedStartup(runtime)` remains unchanged for controlled legacy child workers and tests.
`implementation: "ready"` continues to describe the managed implementation, not native readiness.

## Coordinator and lifecycle

`core/pi/native-coordinator.ts` exports:

- `getNativeCoordinator(pi): NativeCoordinator` — one coordinator per shared extension bus
  generation. First caller installs native overrides and lifecycle handlers; later modules join it.
- `configureNativeServices(pi, factory)` — install one trusted service factory during loading;
  conflicting installations fail rather than selecting an arbitrary winner.
- `nativeSessionBinding(ctx)` — native ID/file/cwd plus deterministic SHA-256-derived root
  agent ID. Resume/reload preserves the identity; new/fork native IDs produce different roots.
  An absent native session file stays `undefined`; no fabricated transcript pathname.
- `NativeCoordinator.state/error` — bootstrap diagnostics, not execution authorization.

One start snapshots the actual registered IDs, prepares one runtime and binds only their hooks.
Concurrent duplicate starts coalesce; a duplicate start for an already-ready binding is a no-op.
Replacement synchronously invalidates readiness/aborts the old lifetime, then serializes cleanup
and preparation. `endSession()` releases only the session lifetime and enters `suspended`, retaining
the trusted factory (if configured) and the loaded feature registrations. Shutdown reasons `new`, `resume`, and `fork`
use this path: public SDK hosts can reuse a `DefaultResourceLoader` and its already-loaded callbacks,
so their next `session_start` must rearm that coordinator, not encounter a terminal disposal.
Shutdown reasons `reload` and `quit` call terminal `dispose()`; disposed coordinators cannot restart.

Every shutdown removes bus discovery, even when callbacks are retained. Thus a host that reloads
factories on the same bus creates a fresh coordinator rather than joining the old registration set
and producing duplicate feature IDs. A reused loaded callback retains its own coordinator closure;
it does not rediscover/re-register features. SDK invalidation also removes tracked bus listeners.
This separation does not revive old SDK contexts or override SDK invalidation of old API wrappers;
services must use the current lifecycle context, and hosts needing fresh SDK action wrappers must
reload factories. `tests/core/native-session-lifecycle.test.ts` exercises actual SDK runtime
new/resume/fork replacement with the same loaded extension objects, then actual reload and quit,
checking bootstrap, old-context denial, stable resumed IDs, cleanup counts and new-generation loading.
Late preparation results are disposed, never published as ready. Ready hooks/cleanup must honor
`host.signal`; an uncooperative preparer cannot be forcibly terminated by this in-process layer.

## Service/adapter contract (no parallel runtime API)

`core/runtime/native-services.ts` exports:

- `NativeServiceFactory(host): Promise<NativeServiceLifetime>`; lifetime contains the existing
  `HarnessRuntime` and idempotent `dispose()`. Install it with `configureNativeServices`.
- `createNativeServiceFactory(prepare)` wraps a host-independent preparer with root-binding,
  cancelled-preparation checks and idempotent disposal. It does not call `composeManaged`,
  select models, open credentials or construct a root session. The preparer owns rollback
  if it fails before returning a lifetime.
- `assembleNativeRuntime(host, inputs)` constructs the existing `HarnessRuntime` from existing
  `HarnessServices` (except runners/transcripts), scope, events and adapters. It builds the
  existing `TranscriptIndex` using the supplied authorization predicate and `TranscriptSource`.
  Its `RunnerRegistry` routes root lookup to the native root runner; children to the supplied
  child registry. `closeAll()` closes children, **not native Pi**. The child registry remains
  responsible for descendant ownership/policy checks.
- `NativeServiceAdapters`: existing `AgentRunner` for root, existing `RunnerRegistry` for children,
  existing `TranscriptSource` for history. Do not invent another supervisor/runner/transcript API.
- `NativeHostPorts`: actual SDK `pi`/`context`, native binding, start reason, cancellation signal,
  and `NativeHistoryPort`. History exposes native read-only `sessionManager` and guarded
  `appendMetadata()` using public `pi.appendEntry`. History projections must be policy-aware;
  possession of this trusted port is not a source/destination read authorization.
- `NativeRootApprovalPort`, `NativeRestrictionRetry`, `NativeRetryDecision`: backend-independent
  handoff types for sandbox retry UI. **Types, not an implemented grant authority/backend.**

The concrete preparer must compose current workspace/policy/approval/store/profile/attachment
services with those adapters and register/recover the root using the native session reference.
Do not copy legacy host assumptions into a new parallel service graph. Coordinate any necessary
backwards-compatible changes to shared interfaces. `ManagedScope` remains the shared compatibility
contract for now; its legacy configuration fields are not permission to launch a native root.
The root adapter must use public native message/control APIs. Where public extension APIs do not
provide full `AgentRunner` semantics (queue extraction/settle acknowledgement in particular),
coordinate an explicit capability/interface addition rather than reaching into private Pi fields,
pretending a queue cleared, or creating another root session.

## Feature membership and saved children

The controlled child host installs its policy-backed builtins independently of sandbox feature
registration. It loads feature adapters only when needed, in canonical order from the registered
set; repository-map remains a root-only opt-in. The configuration identity pins the current child adapter list
for launch, not the persisted agent or transcript. Saved sessions still require exact session and
working-copy bindings, current parent authority, and reauthorized history. Dropping subagents
can narrow saved descendant policy at startup, but cannot widen it or replace its selected profile.
The combined `/agents` view can resume a saved descendant through the supervised input controller independently of model tool visibility. Saved profiles may name the known optional `subagents`
ID. Startup and profile activation resolve only registered capabilities without changing the saved
selection or profile file. Re-enabling a feature still respects the workspace and inherited ceilings.
Repository-map previews are attachable only when native context-attachments registered its input
consumer and the draft queue is available.

## Native execution boundary

`core/pi/native-tools.ts` exports `NATIVE_TOOL_NAMES` and `registerNativeToolOverrides`.
Overrides cover `read`, `write`, `edit`, `bash`, `powershell`, `grep`, `find`, `ls`.
They reuse actual SDK schemas but not local execution or specialized result renderers.
Every execution delegates to existing `runtime.tools.dispatch(rootAgentId, nativeName, args,
{ signal })`. Sandbox/tool-registry implementers must support those exact names and native
argument schemas, adapting them inside the policy-backed registry. An unsupported route rejects;
there is no fallback to an original built-in. Registry errors become tool failures.
Do not register competing root overrides in feature callbacks.

Code Mode and tool search use Pi's built-ins. Profile-managed MCP uses Pi's own `createMcpExtension`
(version-checked) through `core/pi/mcp-extension.ts`, instead of the `builtin:mcp` entry. In plain Pi,
load this file with `-e` before the installed features. Its `/mcp` registration replaces `builtin:mcp`
after Pi resolves project trust. Pi only omits replaceable extensions, so a second file extension
with `/mcp` would retain its hooks; do not load both. The wrapper is not in the default manifest.
It proxies `registerTool`: MCP and MCP
resource tools the root's installed policy does not allow are registered with `exposure: "hidden"`,
which Pi excludes from declared tools, `_getCallableTools` (Code Mode description, `ALL_TOOLS`,
`searchTools`, `ctx.executeTool`) and `tool_search`. There is no public control channel: the
wrapper itself pulls policy. At `session_start` it finds the native coordinator over the bus handshake,
with a frozen request (`accept` captured in a closure, so an earlier listener on Pi's shared bus cannot replace it — `getNativeCoordinator` uses the same frozen request and refuses more than one distinct answer), but trusts it only if exactly one responder answers AND Pi's loader provenance shows a tool registered by a pi-config feature entry file; this witness is independent of which extension won the `read` name. It then registers a coordinator observer
(`NativeCoordinator.observe`, not a feature) that reads the root's installed policy on every bootstrap
and subscribes to root `policy.changed`. It is fail-closed (everything hidden) before that, after
cleanup/shutdown, when loaded without any feature, or when the handshake is ambiguous. Each change
re-registers known tools with their original or hidden exposure — no reconnect, no `mcp.json`
writes; a tool hidden by `mcp.json` stays hidden even if selected. A call already running when its
tool becomes hidden is not cancelled; later calls are denied. Server text is stripped fail-closed: a
server with any hidden tool (hidden by the profile or by `mcp.json` itself) keeps only `namespace.{name,aliases}` (no `description`/`instructions`,
so `describeNamespace()` cannot leak them), and the wrapper post-processes the `mcp_servers` section
that Pi's MCP `before_agent_start` handler writes into `event.systemPromptOptions.sections`: fully
hidden servers are dropped, partially hidden ones lose their summary, unparseable lines are dropped,
and an empty section is deleted. The MCP resource tools are global (they reach every enabled resource-capable server), so selecting them is not scoped to one server. `piManagedTools(pi)` admits a tool only if Pi reports
`sourceInfo.source === "builtin"` from `builtin:codemode`/`builtin:tool-search`, or
`source` `cli`/`local` with the exact path of the standalone or controlled profiled MCP entry (MCP
names only; hidden ones too, so the picker can list them), and its name is `codemode`,
`tool_search`, an MCP resource tool, or `mcp__<server>__<tool>`.
Those names are the profile IDs (default OFF everywhere). `assertRouteAllowed` lets a managed call
through only for the root, when the name is in the profile, currently live as a managed tool, the
signal is not aborted, and it is not `codemode` nested inside Code Mode. Code Mode's inner calls go
through Pi's nested `tool_call` hook, so they get the same route check (nested=true). Visible tools
are re-applied on `before_agent_start`/`context` only when Pi's active set differs from the policy
set, so late-registered MCP tools stay hidden. `--no-extensions` drops built-ins, so `npm start`
passes them back as `--extension builtin:<name>` plus its controlled profiled MCP entry, which
attests its coordinator without relying on visible feature tools. ACP loads the regular wrapper with
Pi's built-in Code Mode/tool-search factories (`core/pi/builtins.ts`). In plain Pi, `--no-mcp` and
`-builtin:mcp` disable only the builtin; omit the wrapper to disable the opt-in. Zed-forwarded MCP
is ignored; legacy `mcp_<hex>` IDs are inert.

An active `--no-session` root bootstraps the shared native composition only when tool-profiles is
loaded. Its Pi manager has no transcript path; policy, session metadata and selection use an
in-memory store. The profile catalog is shared, but selection starts in Minimal and is never restored.
Transcript reads, attachments and children are disabled for this memory root. Only owned
broker-backed file tools are admitted; not model shell, MCP, Code Mode or other extension tools. If
workspace bootstrap fails, tool-free chat, generic rendering and the separately authorized manual
shell route remain.

The memory-only workspace uses a project-local owner under the existing broker lock, distinct from
persistent and child owners. Only the Pi TUI with both `tool-profiles` and `edit-review` loaded in
the same checkout enables memory-owner receipt recovery. `.harness` may hold workspace snapshots,
file images and policy receipts; `/review recheck` lists pending journals and `/review recovery`
requires explicit TUI confirmation. Recovery uses original receipt permissions only inside that
selected transaction, never in installed policy or another tool route. Current ceilings, root
identity, hard-denies, equivalent fingerprints, revision chain, image evidence and conflict checks
still apply. Persistent-owner recovery remains separate and requires equivalent installed
permissions. No recovery opens or restores chat.

The coordinator and memory lifecycle event bridge check the exact manager, session ID, cwd,
absent file and live binding signal. The native outbound projection replaces historical declarations
for native names with the exact currently owned definitions, or removes them when ownership is
shadowed; unrelated declarations and profile-controlled presence are preserved without changing the
branch. This projection does not control later trusted `context_with_system` hooks, and the SDK's
Code Mode discovery inventory is not filtered for a shadowed foreign native-name tool. The hook checks
live ownership at `tool_call` and native execution checks it again, but neither attests to the SDK's
per-turn tool snapshot. Pi prepares tool arguments (including a tool's `prepareArguments`) before
`tool_call`, so this public guard cannot prevent that preparation from running. Pi awaits
`message_end` before argument preparation in the memory-only path: the coordinator aborts the whole
batch unless every call was declared for the current request and is still permitted. Tool-call and
execute checks remain independent, and nested calls are denied. Pi's public renderer
hook skips stock and downstream renderers in memory mode so streamed calls use generic rows, not
stock file previews. Outside memory mode it delegates unchanged. Earlier trusted resolvers can
supply their own renderers; this is not plugin isolation.

Only an active `--no-session` root in Pi's TUI gets the single-use `user_bash` authorization for
manual `!`/`!!`, separate from model tools, profiles and harness storage. Persistent sessions use the
existing policy-backed `bash` dispatch. The memory manual command runs against a private read-only
project copy with an invocation-private writable `TMPDIR`; network, SSH-agent access, grants and
retries are denied. It requires the pinned sandbox runtime's startup marker and verified numeric
exit; unavailable or stale routes fail closed and never reach Pi's local shell. Pi owns cancellation
and normal `!`/`!!` context behavior; unconfirmed process teardown leaves scratch untouched.
Tool visibility is not authorization; profiles and indirect calls still need registry enforcement.
Trusted Pi, trusted native plugins, provider/auth activity, native resource/history loading and
arbitrary plugin `pi.exec`/Node code are **outside the command sandbox boundary**. This is not
whole-process isolation and does not promise to sanitize everything Pi loaded before extensions.
Third-party in-process extensions must be trusted. Tool wrappers cannot constrain malicious plugins.
No allowed memory model tool makes nested calls. Trusted extension code is not sandboxed from the
SDK; public guards do not interdict extension code, later context-hook mutations, or argument
preparation that occurs before `tool_call`.

Core owns the shared registry, tool schemas, command backend and worker in `core/execution/`.
Ordinary native startup does not require files under `extensions/sandbox/`; retry UI is bound
only when that feature is explicitly registered. The old paths re-export the same implementations.
The explicit legacy managed launcher and worker still load the sandbox feature bundle.

Execution requires the repository's pinned sandbox runtime and the platform-specific prerequisites
checked by its backend; if those prerequisites or route verification are unavailable, execution
fails closed without a host-shell fallback. This documents backend gating, not proof of Seatbelt or
Bubblewrap enforcement. Approval remains explicit, narrowly scoped, and revalidated against the
current requester and policy; unavailable approval UI denies. These controls do not make trusted
Pi or native plugin code part of the command sandbox boundary.

## Parallel work ownership and remaining work

Foundation owner: `core/pi/index.ts`, `core/pi/native-*.ts`, `core/pi/NATIVE.md`,
`core/runtime/native*.ts`, `tests/core/native*.test.ts`.
No feature directories, package manifest or legacy composition were changed in this stage.

Each feature adds its native callback and feature-specific tests in its own directory:

1. **Sandbox**: exact native routes, verified Seatbelt/Bubblewrap backend, restriction evidence,
   root-mediated one-shot approvals, cancellation/process tree cleanup, interactive shell adapter.
2. **Tool profiles**: current native active-tool visibility plus registry authorization; restore
   native-session profile metadata, block unsupported indirect routes.
3. **Edit review**: native commands/controllers, service/publisher ports and session cleanup;
   preserve existing dirty-checkout/index/undo safety.
4. **Subagents**: controlled child adapter on current native-root service graph, stable child
   references/recovery and root-mediated approvals, no root launcher.
5. **Steering**: public-native root control adapter and queue semantics; reuse child runner API.
6. **Agents view**: `/agents` full-screen public `ctx.ui.custom` overlay; `/agents status` text
   fallback. No sidebar, private terminal hooks, root chat replacement or invented UI APIs.
7. **Context attachments**: native composer input hooks, policy-aware source/destination history
   projections; no duplicate native attachment expansion.
8. **Repository map**: current workspace/index/context service integration and native command.

A coordinated integration owner must provide/install the concrete service preparer, adapt native
root/history/child ports, and test actual Pi extension discovery/replacement/reload offline using
real SDK loading. New coordinator tests include actual pinned-SDK inline factory loading to verify
independent extension APIs share one coordinator and post-load tool registration refreshes tools.
The SDK session-lifecycle regression also uses real `AgentSessionRuntime` replacement and a reused
`DefaultResourceLoader`, without prompting a model or requesting auth. Other lifecycle/dispatch
tests use SDK types/schemas with an in-memory public-API fixture. These
are not a real native TUI/model/provider smoke test. No provider/login calls here.

Existing managed-host tests remain valuable and must not be removed. Tests specifically asserting
that ordinary discovery throws now encode the intentionally replaced entrypoint behavior; migrate
those assertions to native registration/readiness checks as each feature gains its native callback,
while retaining their managed-path coverage.
