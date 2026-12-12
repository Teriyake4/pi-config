# Pi native extensions

This package provides six default local Pi extensions using Pi's ordinary native CLI. Install the package
once from this checkout, then use `pi` normally from any directory:

```sh
pi install /Users/teriyake/Documents/Coding/pi-config
pi
```

Each feature also works on its own. From your target project, pass its absolute entry path to stock Pi:

```sh
pi -ne -e /Users/teriyake/Documents/Coding/pi-config/extensions/edit-review/index.ts
```

Replace `edit-review` with any feature directory. `-ne` disables auto-discovery, so the command
loads only the selected entry. `/agents` is included in `extensions/subagents/index.ts`; configs
that previously loaded `extensions/agents-view/index.ts` should load that combined entry instead.
Extensions share workspace, policy, session and tool services in
`core/`, not sibling feature code. Authorized root `write` and `edit` operations are live and
tracked by `edit-review`; allowed writes/edits do not prompt, and they are not staged proposals.
The shipped default set includes `sandbox`, which makes eligible built-in Bash calls
approval-gated by policy. No-prompt Bash/interactive `!` is limited to a newly created qualified
persistent TUI root with `sandbox` absent and an effective selected policy that allows the command. The first review menu offers **Reject All**, **Keep All**, **Review Changes**, and per-file Review/Keep/Reject.
Keep preserves already-written bytes; Reject rolls back only if they still match the owned state.
Command execution differs by mode: newly qualified macOS sparse roots use a fresh, bounded,
read-only per-command view; dense macOS compatibility roots use their saved read-only mirror, and a
stale mirror blocks launch. Linux uses a fresh dense private writable view; sparse writable Linux is unsupported. Unavailable or stale routes fail closed rather than falling back to a host shell.
These are broker/supervisor controls, not claims of OS enforcement.
Existing staged sessions, descendants, and ACP's default review remain staged/read-only. Native
review does not write Git's index, but external commands may; no index-preservation or Git-atomicity
guarantee is made. Directory-creation behavior is mode-specific, as described below; no blanket
mkdir permission is implied. Sparse startup checks the checkout marker, rejects a locked index and
unsupported index types, and binds `HEAD`/ref/commit; it does not bind an index stamp. The active
binding checks checkout values before and after exchanges and blocks detected branch/checkout
changes. Explicit strict worktree preparation separately binds/revalidates the index stamp.
`/agents` can inspect the root and resume permitted saved descendants without
enabling the model subagent tools (`agent`, `steer_subagent`, `get_subagent_result`, `list_models`). Repository map remains deferred from default loading; opt in
to preview a map on its own. Sending it as prompt context also requires `context-attachments`.

The package manifest and `npm start` load six default entries; neither includes
`repository-map`. `npm start` delegates to the installed stock Pi CLI and forwards arguments
unchanged (for example, `npm start -- --help`). Pi owns its session, UI, authentication, model
selection, settings and history. See [the native execution boundary](core/pi/NATIVE.md).

Sparse startup behavior applies only to a newly created macOS native live TUI root with
`edit-review` enabled and the built-in verified supervisor, without SSH socket opt-in. The
qualification is limited to supported exact path/name cases; unsafe or unverifiable names fail
closed. Such a startup installs the initial profile but does not scan the checkout or import Git
objects. Linux remains on the dense writable path; sparse writable Linux support is pending. On the
first and subsequent turns, pi-config skips the per-turn file-authority receipt rather than scanning
the checkout. Native-root history attachments remain unavailable while the root is sparse, including
attachments from earlier native roots. Stock Pi chat and permitted managed-child history are unaffected.
Current files are read on demand; edit-review journals preimages. Bash views and child context are
prepared on demand from allow-only readable sources; they do not prompt to expand access. Command
views scan at most 100,000 entries and have a 128 MiB total snapshot bound; search examines at most
10,000 files, with 1 MiB per-file and 8 MiB aggregate source limits. Workspace file capture also
defaults to a 128 MiB per-file limit.
A sparse root does not set up or import a private Git view. Only an explicit child with
`isolation: "worktree"` from a sparse root sets up a private detached worktree; setup failure fails
closed. Strict worktree mode is explicit and is the mode that imports Git state. Exact-file writes authorize each missing directory, validate its absence and
ancestor chain, and journal the directory intent before installation. Reject parks only matching
attributed empty directories; Undo restores them only to safe destinations. Editor replacements are
preserved. This is not blanket mkdir permission. Existing dense records remain dense; profile-only/
non-live sessions, ACP and legacy paths, and Linux behavior are unchanged. This describes pi-config
activation, not other Pi startup discovery. On macOS, newly qualified sparse shell views are fresh and read-only per command; dense
compatibility roots use the saved mirror. The dense mirror consistency check blocks launch while
permitted files differ. If that mismatch persists, resolve pending edits, then start `/new` to
capture the current project. Memory-profile and chat semantics are preserved.

The native safety binding requires a local build at protocol 7. `npm start` runs the existing
native build prerequisite before launching Pi. When using a standalone native entry with this
checkout's current source, run `npm run build:native` first if its binding is missing, stale, or
below protocol 7.
The launcher passes `--no-extensions` before explicitly loading this
package's entries, so ambient and built-in extensions are not autodiscovered; pass additional
trusted extensions explicitly with `-e` if needed. Dependency installation does not invoke Pi or
write global Pi settings.

If plain `pi` reports a conflict from `pi-ext-workspace-context`, disable only that auto-discovered
extension in Pi's personal `pi config` scope. In `~/.pi/agent/settings.json`, remove its positive
entry `~/.pi/agent/extensions/pi-ext-workspace-context/index.ts` from the `extensions` array if
present, and add the exact negative path `-extensions/pi-ext-workspace-context/index.ts` to
`extensions`. Keep the array's other entries; the `npm start` setting does not affect ordinary `pi`
discovery.

### MCP tools in `/profile`

With the package installed, opt in from your project directory:

```sh
pi -e /Users/teriyake/Documents/Coding/pi-config/core/pi/mcp-extension.ts
```

Use **`/profile` → Edit** to select tools by server. Restart once with `-e` if the current session
uses stock `builtin:mcp`: its tools are not profile-managed. The wrapper registers `/mcp`, so Pi
skips its replaceable builtin and the wrapper connects through Pi's own MCP implementation. Pi may
report this replacement at startup. Keep only one `/mcp` extension loaded: disable any third-party
`/mcp` adapter before opting in. The six-entry package does not load the wrapper by default or take
over other adapters.

The `-e` form needs no settings change. For a persistent plain Pi opt-in, append
`"/Users/teriyake/Documents/Coding/pi-config/core/pi/mcp-extension.ts"` to the `extensions` array in
`~/.pi/agent/settings.json` (or your configured agent directory), keeping existing entries. Restart
with plain `pi`, without `-e` or another `/mcp` adapter.

To run with MCP disabled, omit `-e` or remove the persistent wrapper entry, then use `pi --no-mcp`.
Pi's `--no-mcp` flag and `-builtin:mcp` setting only disable the builtin, not an explicit replacement.
`--no-session` makes MCP rows read-only in the picker. A tool marked `hidden by mcp.json` can be
saved in a profile but stays unavailable to the model. `pi mcp` shell commands are unchanged.
For standalone `pi -ne`, pass the wrapper
before `extensions/tool-profiles/index.ts` with `-e`, and explicitly include `builtin:codemode` or
`builtin:tool-search` if needed.

`npm start` and ACP already load one profiled MCP instance; do not pass the wrapper again. The
launcher uses its controlled entry to attest the coordinator even with SDK `--tools` filtering.
The plain-Pi wrapper and ACP instead verify feature provenance and fail closed if it is missing.

MCP tools and `codemode` are off in default profiles. MCP tools the profile does not select are
hidden from the model, from Code Mode (description and script discovery) and from `tool_search`
through an in-memory exposure overlay; `mcp.json` is never modified by profiles. A profile switch
re-registers the affected MCP tools with their configured or hidden exposure without reconnecting.
A call already running when its tool becomes hidden is NOT cancelled; only later calls are denied.
A server with any unselected tool loses its `mcp.json` description and `initialize` instructions
(from Code Mode's `describeNamespace()` and the `mcp_servers` system-prompt section); a server with
no selected tool is left out of that section entirely. Pi's MCP resource tools (`list_mcp_resources`,
`list_mcp_resource_templates`, `read_mcp_resource`) are global, not per-server: selecting one reaches
resources on every enabled, resource-capable server, including servers whose other tools are
unselected. Configure servers with Pi's `mcp.json` and `/mcp`; Zed-forwarded MCP servers are not
supported. The wrapper respects Pi's project-trust decision for project MCP servers. MCP tools
remain unavailable to the model with `--no-session`.

### `--no-session` behavior

Only with `pi --no-session` does chat and active-profile selection stay in memory. With
`tool-profiles` loaded, each such session starts in **Minimal**; `/profile` opens the shared catalog.
This memory mode does not save chat or profile selection. Only in the Pi TUI with both
`tool-profiles` and `edit-review` loaded in the same checkout is explicit memory-owner receipt
recovery available via `/review recovery`. It applies only to that memory owner, not persistent
journals, and does not alter the active profile or current workspace restrictions. A memory root
has no model attachments or children. Manual `!`/`!!` has a separate scratch-only read-only project
view and private `TMPDIR` in this mode; network, grants, retries, and host-shell fallback are denied.
`!!` keeps output out of model context. These statements are specific to `--no-session` and the
relevant loaded features. See Pi's
[settings reference](https://pi.dev/docs/latest/settings) and
[MCP documentation](https://pi.dev/docs/latest/mcp).

## Legacy managed launcher and development

`npm run start:managed` retains the previous controlled launcher as an explicit legacy development opt-in; it is not the default terminal launcher and is not an ACP entry point. The following managed-host
instructions and limitations apply to that path, not to ordinary `pi` startup.

Managed TypeScript workspace, policy, session, approval and Pi adapters for the default extensions in
[SPEC.md](SPEC.md). The managed executable is **`bin/pi-harness.ts`**. The host uses the actual
installed reviewed Pi SDK (exactly 1.4.0 or 1.6.0) and never falls back to an ordinary host. This bounded integration is not a
claim that all specification acceptance scenarios are complete.

## Development and commands

Requires Node **22.23.1+**. The manifest declares Pi as a host-provided peer (`*`); the local
bootstrap links an existing SDK and extracts cached TypeScript **5.9.3** and Node typings
**22.19.19** without network access or third-party install scripts. Runtime compatibility accepts
only exact **1.4.0** or **1.6.0**, with matching exported `VERSION` and package manifest; directory
names are not version evidence. The local Homebrew path below currently contains SDK **1.6.0**
despite its `1.4.0` directory name. Version review is enforced by the runtime allowlist, not the
manifest range. Configuration revisions include the actual SDK version, so an SDK change can
invalidate saved managed configuration identities.

Local bootstrap example (this Homebrew path currently contains SDK 1.6.0, despite its `1.4.0`
directory name; the bootstrap accepts only actual SDK versions 1.4.0 and 1.6.0):

```sh
npm run bootstrap:local -- /opt/homebrew/Cellar/pi-coding-agent/1.4.0/libexec/lib/node_modules/@earendil-works/pi-coding-agent
npm run check:host
npm run typecheck:launcher
npm run test:host
npm run check
```

The bootstrap's optional second argument overrides `~/.npm`. The SDK bootstrap writes only
`node_modules/`; its npm post-hook then builds the required **native safety protocol 7** binding
under `native/.build/`. Nothing modifies the installed SDK/cache/Git metadata or downloads compiler
headers. This local bootstrap is not a portable lockfile; other installations must provide a reviewed SDK version themselves.

The native build needs macOS/Linux, local `cc`, and local Node N-API headers (`PI_NODE_INCLUDE` may
select their directory). `npm start`, `npm run check:host`, and the npm test commands build it first.
Direct Node launches/tests require an explicit prior build:

```sh
node native/build.mjs
# Equivalent: npm run build:native
```

Missing/incompatible native code or unsupported filesystem primitives abort startup; there is
**no pathname-only, unlocked, or host-shell fallback**. See [native/README.md](native/README.md).

Offline native-binding/resource-loader check, without model requests or runtime store creation
(the actual private-store filesystem is probed separately during startup):

```sh
node --experimental-strip-types bin/pi-harness.ts --check
```

Interactive launch from the approved project directory:

```sh
node --experimental-strip-types bin/pi-harness.ts --provider anthropic --model claude-opus-4-6
# Equivalent legacy command: npm run start:managed -- --provider anthropic --model claude-opus-4-6
```

The example model ID was verified in the installed SDK's local catalog. Supply your intended
provider/model explicitly for a **new** root. To select an existing tree instead:

```sh
node --experimental-strip-types bin/pi-harness.ts --list-sessions
node --experimental-strip-types bin/pi-harness.ts --resume latest
node --experimental-strip-types bin/pi-harness.ts --resume ROOT_ID
node --experimental-strip-types bin/pi-harness.ts --resume ROOT_ID --console
```

`--list-sessions` prints root IDs, saved model/profile, status, update time and tree size as JSON.
It requires exclusive broker ownership; stop the current broker first. `latest` selects the most
recently updated saved root (stable ID tie-break), not an arbitrary SDK session file. Resume
preserves that root and its entire ownership tree, model, session files, profiles and working
copies; do not supply `--provider`/`--model` overrides. Previously active runs become interrupted,
never rerun automatically. Explicit child follow-up/resume reopens its exact saved session/copy
and reapplies current workspace and ancestor ceilings before model access. Merely listing or
looking up a dormant child does not start a worker or task. Missing saved transcripts fail closed.

The SDK host reads provider API keys from the environment; it does not load ordinary Pi
`auth.json`, `models.json`, user/project settings, or credential commands.
Model requests can incur provider charges and transmit permitted prompt/context/tool results.
No model/provider network request is made by `--check` or the offline adapter tests.

Commands are **denied by default**. To enable approval-gated isolated commands, explicitly
supply an absolute compatible Docker CLI path and an already-built, local image:

```sh
npm start -- --provider anthropic --model claude-opus-4-6 \
  --container-runtime /absolute/path/to/docker --image your-prebuilt-local-image
```

The backend probes the daemon/image before opening the host. It does not pull images or run a
host-shell fallback. Networking stays off; the default bootstrap does not enable approved
container networking. Workspace command scopes currently require uniform whole-root read/write
or read-only permissions; partial permission trees fail closed. Model credentials are not copied
into command environments or mounted metadata. Container execution itself still requires an
independently configured and verified local runtime/image; the host's offline tests do not prove
that a real container is available.

`--console` explicitly selects the line-oriented fallback for non-TTY operation. It is not a
replacement claim for the TUI. `/quit` exits and `/abort` interrupts the selected root, preserving
queued input IDs/text in its durable draft. Approvals are displayed with `/approve ID` and
`/deny ID`; the console also uses `/reply ID ANSWER` for simple dialogs. Dispatch is independent
of blocking model/tool/group waits.

## Controlled Pi integration

- `core/pi/sdk.ts` implements an **inline-only `ResourceLoader`**. It never invokes the SDK's
  package/resource resolver. Skills, prompts, themes, AGENTS/context files, MCP, codemode and
  external extensions are not discovered. Dynamic resource extension/reload fails closed.
- `core/pi/host.ts` constructs the real `AgentSession` with `baseToolsOverride: {}`: native
  implementations are absent, not merely hidden. This lower-level SDK API is necessary because
  `createAgentSession({ tools: [] })` also permanently excludes managed extension tools. Only
  explicitly registered policy-backed tools can be made visible. Both `!` and `!!` explicitly
  invoke the first `user_bash` hook and run only its policy-backed operations; the SDK's local-shell
  fallback is forbidden. Extension `exec`/provider/MCP registration escape hatches are blocked.
- `core/pi/tui.ts` owns a real Pi **alternate-screen viewport** with native `HStack`, `VStack`
  and `ScrollView` components. Default all-eight TUI startup mounts a genuine **34-column right
  sidebar**, reserving the remaining left width for parent chat, widgets and editor—not an overlay.
  The editor retains focus; **Ctrl+G** explicitly toggles sidebar/editor focus. With sidebar focus,
  Enter/`e` expands the selected agent fullscreen; Escape/`q` collapses through the feature owner.
  `/agents hide` closes the view. Below 100 columns the host requests fullscreen expansion; widen
  before collapsing if the split still cannot fit. Unicode cell clipping and ANSI resets isolate
  the columns; sidebar output cannot supply terminal-control or cursor-position sequences.
- `mountManagedSidebar(ui, component, options)` uses a host-owned WeakMap capability bridge, including
  Pi 1.4's verified dialog-wrapper copy of that UI. Unknown UIs reject. Parent editor and scroll
  objects stay mounted in memory during fullscreen; logical display item/character anchors survive
  width reflow and return. The chat display retains 300 items: an evicted anchor clamps to retained
  content. This is **not** a shell scrollback-history, transcript replay or restart-resume guarantee.
- The controlled TUI **does not use stock `InteractiveMode`**, whose pre-extension clipboard/file
  operations and export/import/share commands are not secured here. There is no native filesystem
  completion, clipboard/file-paste reader, external editor, shell handler or `@path` reader. Native
  mouse selection does not auto-copy; managed attachment extensions alone resolve authorized context.
- `core/pi/runners.ts` uses native Pi prompt preflight and steering/follow-up queues. It tracks
  IDs separately from text (including repeated/transformed text). Real-session delivery is
  acknowledged only after native `message_end` persistence yields the actual Pi entry ID; that
  same ID binds the host's visible-user marker. Queue removal before an awaited `message_start`
  hook is **in-flight, not unsent**. Clearing restores only native `clearQueue()` receipts matched
  to their tracked queue slots, never those in-flight identities. Runs complete at
  **`agent_settled`, never `agent_end`**. `handled` does not wait
  for an unrelated settlement. Runner submissions treat slash text literally; explicit UI commands
  dispatch separately before preflight, avoiding self-targeted `/steer` / `/follow-up` lock recursion.
  Esc/abort merges durable drafts by input ID, preserves typed text, and independently cancels
  approvals and commands before acknowledging interruption. Partial failures retain unsent inputs.
  Queue clearing/cancellation and exit rejection are explicit. `core/pi/input-context.ts` supplies
  `withManagedInput({ id, agentId }, fn)` / `currentManagedInput()` using AsyncLocalStorage; root and
  RPC native prompt/preflight hooks receive exact host input IDs, including repeated-text inputs.
  Resource preparers can call `registerManagedInputAbandon(async (reason) => { ... })` during
  that input's async hook. On native rejection of a definitely unaccepted/unqueued input, the
  runner publishes exact-ID cancellation and awaits all registered handlers with reason
  `"rejected"` before releasing its ledger ID for immediate retry. In-flight/delivered inputs
  remain fenced against retry; failed cleanup fences all further submissions. Callbacks belong
  to one attempt, not a global InputId map. Cancellation events alone are **not** an async cleanup
  acknowledgement: preparers must reconcile actual native persistence and release only their
  captured, unpersisted attempt (including same-ID retry reservations) in the awaited hook.
- The common host lifecycle reserves and marks a run running **before model execution** for idle
  root/child inputs, including steering commands and `/agents` child-chat sends. Handled input creates no
  run; native busy queues remain within the current run. Externally started child runs capture a
  per-run staged proposal and durably notify their parent, even if the original group was blocking.
  Existing caller/extension-reserved runs retain their caller's proposal and settlement ownership:
  the host neither reserves a duplicate nor records a second, conflicting outcome.
- `core/pi/rpc.ts` / `workers.ts` implement bounded, correlated, bidirectional **managed JSONL**,
  not the unrestricted stock Pi RPC dispatcher. Children launch the same executable with the
  same configuration reference in internal worker mode, over private inherited stdin/stdout
  pipes. Startup validates persisted ownership, depth, copies, policy attenuation and session
  identity. Service methods are capability-negotiated: absent optional methods are `undefined`,
  never fabricated RPC functions. All four attachment draft queue methods are exposed with the same
  receiving-agent descendant checks. No listening endpoint or environment-boolean bypass is used.
- The root broker owns workspace/session/policy/approval stores. Worker file/command tool calls
  are dispatched through the root's real policy-backed registry; raw worker `writeStaged` and
  command-backend invocation are not exposed. Worker approval requests and responses travel
  independently of pending prompt/group requests. Input-lock leases are released on pipe exit;
  exit also cancels approvals/commands. Tightened ancestor ceilings fence worker access rather
  than silently leaving broader tool dispatch available.

The adapter intentionally imports a few **verified installed JS internals** (the inline factory
loader, Agent constructor, in-memory auth backend and keybindings/theme adapters). Pi does not
export every required constructor from its public barrel. These adapters are exact-version
couplings, not a promise of compatibility with another Pi release.

## Persistence and composition

`core/runtime/composition.ts` wires the concrete workspace/store backends, one central policy
and approval authority, supervisor, runner registries, Pi transcript projection, attachment
service and sandbox tool registry. `workspace.policyFor` supplies the independent creation
ceiling; `sessions.setProfile` and `bindChildResources` preserve installed policy/copy bindings.
Children reuse the exact broker-prepared parent snapshot instead of allocating a second copy.
One broker-owned `ProfileStore` supplies root and child controllers and child preparation; workers
proxy catalog operations to that same instance. Builtin, custom and inherited profile IDs resolve
explicitly, remain subject to parent/workspace ceilings, and never silently reset to Write.
Trusted bootstrap can inject `CompositionOptions.profileStoreFactory` for an alternate store.

Composition also injects the concrete `workspaceServices.recover` port into edit review:
`/review recovery` requires explicit transaction selection and confirmation, never startup replay.
Generated repository-map attachments use `authorizeRepositoryMapAttachment` at storage, queue and
send authorization; legacy/tampered manifests and unknown producers fail closed. Workspace and
container backends receive the same concrete `policy.revalidate` verifier; direct prompt reads
receive `policy.authorize`. Original issued proof objects stay process-local and pass unchanged
through workspace execution and container `authorization`/`networkAuthorization` options.

Private state is inside project **`.harness/`**, with private directories/files. Composition holds
`managed-owner.lock` using the core store's **kernel flock** for its entire service lifetime.
Competing brokers fail before host exposure; normal exit/SIGKILL releases the descriptor. Lock
filenames persist and must never be unlinked as ordinary cleanup. Composition injects native
attachment persistence through the feature's documented storage port, preserving its raw JSON
and hex-blob format without the default exclusive-create attachment owner marker.

Older exclusive-create owner files with PID contents, or old directory-shaped owner locks, need
one-time explicit operator migration **only after every older broker/worker is stopped**. They
are not guessed stale or deleted automatically; mixed launcher versions are unsupported. The
feature-owned profile store now also uses native kernel flock; its lock file must not be
unlinked after SIGKILL. The broker restart smoke kills after startup/attachment commit, not
during a container run. Profile transaction SIGKILL recovery has separate feature-owned tests.
Store and publish recovery limitations are documented in:

- [Workspace backend](core/workspace/BACKEND.md)
- [Store backend](core/store/BACKEND.md)
- [Policy backend](core/policy/BACKEND.md)
- [Session/approval backend](core/sessions/BACKEND.md)

Pi owns persistent JSONL transcripts under `.harness/pi/`. Harness session metadata contains
references, not copied transcripts or credential objects. The read-only projection exposes
completed visible assistant text and host-recorded **pre-attachment user text**. Tool calls,
results, thinking, unfinished/failed assistant entries, unmarked user entries and attachment
bodies are excluded. Transcript reads use the central receiving/source authorization checks.
Provider errors are not copied wholesale into worker protocol errors or private metadata.

## Sandbox config

A core hard deny list blocks `.env`, `.env.*`, `*.pem` and `*.key` on every route, including bash. Settings live in `~/.pi/agent/pi-config/sandbox.json` (via `getAgentDir()`, so `PI_CODING_AGENT_DIR` applies) and, for trusted projects, in `<project>/.harness/sandbox.json`; config files must be regular files at most 64 KiB. Project files can only add patterns, and the defaults cannot be disabled. On Linux, a bash command can create and use a new deny-listed file inside its private copy during that command, but that file is never published. This file also holds the opt-in `allowSSHAgentSocket` and bash network domain lists (`network.allowedDomains`/`deniedDomains`; denies always win) used when a profile has `commandNetwork: "approved"`; unlisted hosts prompt Abort / Allow once / for this session / for this project / everywhere. Missing `rg`/`bwrap`/`socat` and nested-sandbox `EPERM` produce one-time notices, and bash stays denied. Details: `extensions/sandbox/README.md`.

## Verified limitations / integration work

- **Historical replay is provenance-gated.** `core/pi/history.ts` supplies a trusted projection
  over the original append-only `SessionManager`; it does not fork, rewrite, or replace the Pi
  transcript. Pi 1.4.0 rebuilds `buildSessionProjection()` on every request: the adapter guards
  that method and revalidates historical authority before/after extension context transforms.
  Only completed visible user/assistant text with host-created per-entry message hashes and
  run-authority receipts is replayed. Old tool calls/results, thinking, system/loadout messages
  and historical result bodies are omitted. Historical attachments are omitted with a visible
  withheld note; file/thread source access is still rechecked to protect old visible answers.
  Narrowed read access, consumed read-grant dependence, missing provenance, unknown model custom
  messages, compaction/branch-summary/context-edit history and missing original files fail closed.
  Sessions created before these provenance receipts were added are **not silently migrated**.
  Replay budgets are 32 MiB raw transcript, 2 MiB visible text and 20,000 file identities per
  authority record. These conservative limits can reject otherwise readable sessions.
- Historical result delivery keeps stable run/delivery IDs and reconciles existing Pi receipts
  before acknowledging/retrying. Pending pre-restart result bodies remain withheld from model
  context even if delivered at a later safe boundary; their original entries remain available
  for authorized UI display. New live runs/results use the normal supervised path. Explicit
  root/tree recovery and child reopening are implemented; a general sessions browser is not.
- The default reserved-width sidebar, editor focus, fullscreen expansion/collapse, narrow resize,
  Unicode/ANSI boundaries and retained parent anchors/drafts are tested with actual Pi components
  on a fake terminal. A physical-terminal/model acceptance run and full stock-Pi parity are not
  claimed. Custom footer/header, positioned overlays, native tool/custom transcript renderers and
  richer streaming display remain integration work. The text console has no component UI.
- The worker host supplies a nonvisual RPC context. Root-driven agent controls/approval routing
  work independently of its model wait; arbitrary child-originating custom terminal dialogs are
  not forwarded as a general RPC UI protocol.
- The subagent model tools (`agent`, `steer_subagent`, `get_subagent_result`, `list_models`) are hidden on managed worker hosts (level-two agents running out of process): those hosts lack a broker-owned delegation proof, root input lock and exact-run queue port. Hosts whose policy broker issues delegation proofs keep them.
- Subagent tools are gated per tool. `agent` (spawn and `resume`) and `steer_subagent` follow the
  delegation gate: `deny` refuses the call, `prompt` waits for a single-use approval bound to the
  exact target child/run before dispatch, `allow` dispatches. `list_models` and
  `get_subagent_result` are read-only and never prompt, but still require the `subagents`
  capability and root/ancestry checks. ACP has no nested approval UI, so a child's prompted
  delegation is denied immediately (fails closed) rather than hanging.
- The managed root's worker-backed children have no exact-run queue route, so that host does not
  advertise `steer_subagent`; the RPC worker protocol is deliberately not widened to add one.
- Background subagent results are delivered in the next parent run: at its start (one message,
  one card) or, while a run is active, at its next turn boundary. They count as delivered only once
  Pi has appended that message; a run that fails or is dropped before appending leaves them pending
  for the next run. When the parent is idle, a short hidden wake-up starts that run (at most once per
  result; never after an aborted run, where results wait for your next prompt). If you send a prompt
  first, your run receives them; the wake-up run that may still follow then finds nothing and only
  sees a neutral note (Pi cannot cancel a run from `before_agent_start`). A result already read with
  `get_subagent_result` is not delivered again.
  Explicit user child-control commands remain available. Real model-driven delegation has not
  been validated by the offline adapter tests.
- Children can read/propose and invoke broker-backed file/command tools, but worker-side publication
  locks/journal mutations are not exported. Child changes must be reviewed/merged from the root.
- The default SDK hosts support environment-based API keys; child environment forwarding is explicitly
  allowlisted for Anthropic, OpenAI, Google/Gemini and OpenRouter. OAuth refresh/login and other
  credential transports are not wired. Keys are never serialized into launch metadata/JSONL.

- The built-in Git adapter is implemented alongside the plain-directory adapter, but live Git
  mutation behavior has not been verified. There is no atomic multi-file publish guarantee or
  automatic garbage collection. Native syscall/platform/private-store constraints and remaining
  recovery limitations in the backend documents still apply.
- The normal CLI remains gated by all six default feature descriptors being ready and compilable. An
  incompatible or not-ready feature causes startup failure **before** a partial host is exposed.
  Feature-owned compile/registration defects must be fixed by their owners, not bypassed in composition.

`npm run typecheck:launcher` checks the CLI/import graph explicitly (the existing project tsconfig
only includes core/extensions/tests). `npm run test:host` covers scripted native sessions, real offline
SDK loading/queues, absent native implementations, private persistent sessions, transcript filtering,
CLI root selectors, worker exit/reopen, durable broker/tree recovery and per-request history denial,
real Pi components on a fake terminal, concrete service composition, and managed JSONL
framing/correlation/exit handling. Both console and real-component TUI composition smoke tests load
**all six default** ready feature registrations with no omission. A real launcher-process test excludes
a competing broker, commits a path-only map, sends actual SIGKILL, restarts without lock deletion,
checks the retained attachment queue and exits normally; it creates a new root, not historical
replay. Targeted integration tests exercise actual SDK
self-targeted slash controls, registry-backed user bash, confirmed concrete publish recovery,
generated-map source revocation and concurrent real worker boot with custom profiles. Worker tests
also cover independent durable approvals over central broker pipes, optional-method detection,
exact async input identities, and an ordinary default-feature worker prompt that persists real Pi user
and assistant entries using an injected offline model stream. Native child-control regressions
exercise idle `/follow-up --agent`, `/agents` child-chat sends, durable running/settled state, parent result
routing, staged proposals and caller-owned reservations. Real SDK regressions hold an asynchronous
`message_start` after dequeue, then clear/abort/release: the in-flight message persists once with its
actual entry ID, and only the remaining native-queued input becomes a durable draft. Both runner
kinds and queue intents are covered. These are offline adapter and integration tests, **not** a
completed model-network/container/two-blocking-sibling acceptance run.

## Managed-only extension boundary

Extensions register through `defineManagedExtension(id, (pi, runtime) => { ... })`.
`launchManaged()` injects the runtime into trusted registration closures. Ordinary Pi discovery
calls a rejecting factory and receives no runtime. **Do not install/use these as ordinary Pi
extensions to obtain isolation:** stock Pi may continue after extension-load errors and its native
execution paths are not secured by this repository. Third-party extension loading is unsupported in
this legacy managed mode. For selection in a persistent native Pi TUI, see
[third-party tools in `/profile`](extensions/tool-profiles/README.md#third-party-tools-in-persistent-pi-tui-sessions).

See [core/CONTRACTS.md](core/CONTRACTS.md) for ownership/contracts and
[tests/README.md](tests/README.md) for broader acceptance work. `SPEC.md` is unchanged.
