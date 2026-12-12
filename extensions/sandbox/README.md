# Sandbox (§2)

Pi **1.4.0** extension with separate native and managed registration paths. Native Pi owns the root session, authentication, providers, history and terminal UI. This is a command/tool boundary inside trusted Pi, not whole-process isolation or protection against malicious in-process extensions.

## Composition API

All exports below come from `extensions/sandbox/index.ts`:

- `new PolicyToolRegistry({ policy, workspace, requestId? })`: concrete `ToolRegistry`; starts empty.
- `createSandboxToolRegistry({ policy, workspace, commands, putBlob, requestId? })`: registry with **read, list, search, write, edit, bash** registered. With an ordinary managed backend this remains exactly six routes; controlled native children using the shared retry backend also inherit its private approval authority through `bash`.
- `createSandboxTools(options)` / `registerSandboxTools(registry, options)`: separate registration for service composition.
- `new ContainerCommandBackend(options)`: concrete `CommandBackend`, with `probe()`, `run(request, executionOptions?)`, `cancelFor(agentId)`. Exported `CommandExecutionOptions` extends cancellation with original `authorization` and optional `networkAuthorization` proofs; these are trusted **out-of-band objects**, not JSON command/model arguments. Sandbox tools supply them automatically.
- `bindPolicyToolToPi(pi, runtime, { name, label, description, parameters }, lifetimeSignal?)`: SDK wrapper for an already-registered policy-backed capability. Subagents can register `delegate` later; it is not predeclared here.
- Default extension: `defineManagedExtension("sandbox", registerSandboxExtension, registerNativeSandbox)`. Managed startup still requires the six legacy routes before registration. Ordinary discovery synchronously registers native commands/hooks and joins the coordinator; runtime access is checked on every action.
- `createNativeSandboxToolRegistry(options)`: native **read, write, edit, bash, powershell, grep, find, ls**, and legacy **search/list**. Use this factory for native composition, not the legacy registry factory. Native profiles must allow the exact native names; allowing `search` does not authorize `grep`.
- `EscalationAuthority`, `createNativeRetryBackend`, `NativeSandboxRestriction`, `UnsandboxedOnceExecutor`: trusted parent-only retry integration (details below).

Supply the returned registry/backend as `runtime.tools` / `runtime.commands`. Pass the **same** workspace blob store:

```ts
const tools = createSandboxToolRegistry({
  workspace,
  policy,
  commands,
  putBlob: (bytes) => workspaceBackend.blobs.put(bytes),
});
```

`createWorkspaceServices(...)` returns `workspace`, `journal`, `blobs`. Do not substitute feature-private blob IDs: `writeStaged` consumes the injected store's exact references. Host construction must also inject `revalidateAuthorization: (auth) => policy.revalidate(auth)` into **both** workspace and container options. Workspace's optional `authorizeOperation: (request, cancellation) => policy.authorize(request, cancellation)` supports non-tool direct reads; it must not be used to replace sandbox's already-issued proof. See `core/workspace/BACKEND.md`.

### Container constructor

Required `ContainerCommandBackendOptions`:

- `runtimePath`: absolute, trusted Docker/compatible CLI executable.
- `image`: trusted **prebuilt local** image containing `/usr/bin/env`, `/bin/sh` and required development tools. Probe inspects and pins its immutable image ID; no build/pull fallback. Images with implicit `VOLUME` mounts are rejected.
- `projectDirectory`, `stagingDirectory`: canonical project and dedicated staged-copy parent inside it (normally `<privateStore>/workspace/copies`, not the publish/project root).
- `permittedMounts(request)`: trusted callback recomputing the current workspace/policy mount scope. Validate agent/copy ownership; never echo the request's mounts.
- `revalidateAuthorization(auth)`: the concrete central `policy.revalidate` verifier, checking original issuance and current policy/target. The type permits omission for unavailable-backend composition, but `probe()` reports unavailable and `run()` rejects when omitted. A permissive callback checking only current tool/mount visibility is not sufficient.

Optional: `allowedEnvironment`, `approvedNetwork: "bridge"`, `uid`, `gid`, `memoryBytes`, `cpus`, `pidsLimit`, `runtimeTimeoutMs`, `spawn`. Defaults: non-root UID/GID 65534, 512 MiB, 1 CPU, 128 PIDs, 5-second administrative CLI limit. `spawn` is a trusted test/composition seam, not model input.

Only exact permitted staged mounts are accepted; read-only modes cannot be upgraded. Overlaps, escapes, noncanonical sources, symlinks, hard links, special files/control sockets and protected entries fail closed. Protection uses `core/policy/protected.ts::isProtectedPath` over resource-relative paths, including location-specific Docker/Azure/cloud credentials and key backups; verified private staging ancestors are not mistaken for resource identities. Mount scope is recomputed after probing. The backend also checks the exact command DTO against its original command/network proofs and invokes the central verifier immediately before container **create** and again before **start**. Same-mount policy revision changes, forged/cloned proofs and execution-proof replay are rejected. The workspace's current partial-root command-mount support intentionally **fails closed**; this extension does not broaden it.

CLI execution uses `spawn(executable, argv, { shell: false })` with a minimal host environment. The shell runs **inside** the container, after clearing image/host environment. Request environment accepts only selected locale/terminal/CI keys and a fixed image-only `PATH`; `HOME`, provider credentials, proxies, shell startup hooks and control-socket variables are rejected. Host composition strips workspace's `HOME` entry; backend supplies container-only `HOME=/tmp`.

Container flags enforce no network by default, read-only rootfs, dropped capabilities, no-new-privileges, non-root user, bounded tmpfs, memory/CPU/PID/file-descriptor limits and no persistent container logs. Both streams share an output budget. Timeout/cancellation kills the CLI process group and explicitly kills/removes the named container; cleanup errors surface rather than reporting success. No host-shell fallback exists.

## Tools and routing

Files use `{ rootId?, path }`, never model-supplied host paths. `rootId` is required for ambiguous multi-root file operations. Reads support `startLine`, `endLine`, `maxBytes`; list/search support root/directory prefixes, `limit`, `maxBytes`; search requires a **literal** `query`. Write requires `content`; edit requires nonempty `oldText` matching exactly once and `newText`. Edit separately authorizes reading and writing, rejects truncated/changed input, and preserves mode. Writes affect staging only.

Bash accepts `command`, `timeoutMs` (or Pi-compatible `timeout` seconds), `maxOutputBytes`, and `network: "off" | "approved"`. Default limits are 60 seconds/1 MiB; maxima are 300 seconds/1 MiB. Cwd/mounts/env come exclusively from `workspace.commandScope`.

- All dispatches bind every original argument, plus derived command scope/limits/network, into the policy request. Unknown/disabled tools are denied before execution.
- `PolicyService.authorize` owns prompting, durable single-use consumption and originating-agent approval routing. Registry re-resolves/re-evaluates before execution and rejects stale revision/target/proof mismatches; it preserves broker proof identity.
- Reads pass that exact object as `readAllowedFile(..., { authorization })`; listings pass it as `listReadableFiles(..., { authorization })`. Workspace consumes each proof once. Post-operation central revalidation does not replay workspace execution.
- A search root proof authorizes metadata only. Each content read gets its own exact per-file `search` proof with its actual remaining `maxBytes`. Edit separately issues and retains a `read` proof binding its actual read budget; its original `write` proof still binds the resulting bytes and preserved mode. Listing children does not request redundant approvals. Keep all proofs process-local; adapters must not clone/serialize them or discard out-of-band options.
- Networking requires a **separate `command-network` authorization**, current network permission and backend opt-in. Host model connectivity is unrelated.
- SDK direct wrappers and real nested `ctx.executeTool` calls reach the same registry. `tool_call` checks both paths; execution rechecks arguments because Pi permits later hooks to mutate them without schema revalidation.
- `dispatchIndirect(...)` additionally requires `setIndirectPolicy(agentId, currentSnapshot)`; changed revisions invalidate that installation. The extension refreshes it on policy events. Direct visibility is not authorization.
- `user_bash` always returns custom `operations`, never `undefined` (which selects Pi's local shell). It ignores native host cwd/env, dispatches sandbox bash, and propagates cancellation. Both `!` and `!!` use this route.
- Shutdown aborts extension operations and cancels this agent's commands/approvals. Policy-refresh failures abort the extension's execution routes rather than producing an unhandled asynchronous listener rejection.

## Native registration, cwd and explicit escalation

`native-registration.ts` installs `configureNativeServices` once during the sandbox's synchronous native callback. It passes the exact imported `nativeServicesFactory` export from `core/runtime/native-composition.ts` (owned by integration). Commands/hooks are registered immediately; `ready` only binds current runtime state, policy subscriptions and root UI, with lifetime cleanup. Built-in overrides remain solely in `core/pi/native-tools.ts`; no competing overrides are installed here. Both `!` and `!!` always receive replacement operations from that central module, check readiness, ignore host cwd/environment and dispatch through policy-backed bash. There is never a local-shell fallback.

The native composition factory must stage the **actual `host.context.cwd` source explicitly** through WorkspaceService before publishing readiness. SDK definition factories are used only for schemas, never their local executors. Native paths are staged root-relative POSIX paths; absolute/home paths fail with guidance rather than accessing host files. Native read uses `offset`/`limit`; native edit uses `edits[]` matched against original content, rejecting overlaps before one staged write. Grep supports regex/literal, case, glob and context over policy-readable staged files; arbitrary regex runs in a bounded worker with cancellation, not on the main event loop. Find filters the readable inventory with glob matching; ls returns immediate staged entries. Inventory results follow workspace policy, not native host `.gitignore` discovery. PowerShell is explicitly unsupported and fails closed.

### File-loader/module isolation boundary

The native root binds its genuine UI through `runtime.native.sandbox.bindRoot`. Direct and nested guards use `assertRouteAllowed`. Both root and controlled children submit the same `bash` arguments to their policy registry; its trusted implementation reaches the authority shared with the parent command backend. Neither loader callbacks nor children resolve approvals themselves. Independent loader graphs need no shared JavaScript class or module identity. No optional approval port is needed; the older native `retry` port is unused and fails closed without the registry's exact-context verifier.

### One-time bash approval

Only a trusted backend's structured `NativeSandboxRestriction` for an originally authorized `bash` call may return a blocked invocation id. Stdout/stderr, exit status, unknown exceptions, missing dependencies, setup failures, policy denials, cancellation and timeouts never establish verified evidence. There is no `/sandbox` command or standalone approval/status tool. A failed invocation never triggers an automatic retry.

Repeat the exact `bash` command and options with `sandboxApproval: { blockedInvocationId, reason }`. Optional `paths: [{ path, access: "read" | "write" }]` and `hosts: ["api.example.test"]` are proposals, not permissions. Omit both to use the backend suggestion; supplying either replaces the proposed scope (the other defaults to empty). The existing scope checks reject aliases, protected/broad/special paths, wildcards and non-exact DNS names. Directory grants include descendants.

The registry matches the command, staged target and cwd, mounts, environment, limits, network mode, requester and policy revision. The authority revalidates the original issued proof and uses a short-lived, single-request reference. It rechecks ownership, command context, proof and path identity before launch and consumes the grant once. Pending concurrent requests are denied, not queued. Root disconnect, cancellation, expiration, missing UI/backend, denial or changed state never widens access or falls back to the host.

The UX design takes inspiration from [carderne/pi-sandbox#114](https://github.com/carderne/pi-sandbox/issues/114), without copying code or adopting persistent grants or a toggle. Pi 1.6's **fullscreen** terminal can show a passive review widget above the editor. It does not replace, focus, or modify the editor. The widget proceeds only while the same exact SDK `CustomEditor` is focused and the public overlay checks report no overlay entries. In fullscreen, Pi's public `getScreenLines()` also has to show the entire current review frame; a clipped page, an unrendered selection, or a regular terminal without that API cannot authorize anything.

Use Alt+N to review each displayed page, Alt+A to arm on the final page, then Alt+Y after the armed frame appears. Alt+D declines; Enter is never an approval key. Geometry changes invalidate review. Overlay or focus changes detected at render or input, disposal, abort, and timeout prevent approval. Proposed scope is **additional access**; `write` means **read + write**. Baseline and network policy are unchanged. Generic RPC and headless `ui.select`/`ui.confirm` are not authorization; headless approval requires an explicit trusted ACP integration. **Full unsandboxed execution is unavailable** in every mode. The widget and its guards are tested with fixtures, not a real PTY.

Verified blocked results carry `details.sandboxBlocked` from the trusted backend wrapper. Pi preserves this metadata on an error result; command output cannot populate it. The model still receives a text hint because machine-readable details are not model input. The hint is not authority: only the live holder and exact-context checks can make its reference usable. Completed approval attempts carry their exact binding in execution details; this is not a durable audit ledger.

**Live evidence gap:** the pinned `@anthropic-ai/sandbox-runtime` 0.0.81 package is not installed in the validation checkout. The local adapter ignores the callback arguments and the worker always returns `false`. The upstream 0.0.81 callback is reported to expose host and port but no command ID; host and port alone cannot prove attribution to the wrapped command rather than proxy setup, another client, or multiple requests. That runtime and its behavior could not be verified locally. No detection was added and no network policy changed. Before exposing a stock OS reference, verify the pinned callback semantics and requester attribution on both platforms, carry evidence only on worker-private IPC, and suppress references on unsupported/ambiguous/multiple-host, timeout and cancelled attempts. Never infer restriction evidence from stdout, stderr or an exit code. The current route is exercised with a trusted fixture; real Pi PTY focus, ACP/Zed and OS enforcement acceptance remain separate.

Trusted native Pi, provider/auth traffic, resource/history loading before extension dispatch, and arbitrary trusted-plugin Node/`pi.exec` calls remain **outside this command sandbox**. This feature cannot constrain malicious in-process JavaScript. Native metadata/history authorization and attachment interception remain their owners' responsibility.

## Managed host obligations and integration findings

The host owner must enforce explicit policy-readable resources, no automatic discovery/context injection, no native tools/file attachments or startup `@path` reads, authorized restored context, fatal extension-load errors, and the same restrictions in root/child launches. Keep home, model credentials, shared Git metadata and runtime control sockets out of staged copies. Only broker-managed metadata or staged-copy-only Git metadata may be exposed. Do not allow another extension to replace a registered SDK tool's execution body. Raw `AgentSession.executeBash` without the hook remains a forbidden host API.

**Host handoff:** Pi returns the **first** `user_bash` result. The host's earlier unconditional denial was reported; current `core/pi/host.ts` routes it through `policyBashOperations`, and managed input rejects a missing operations/result hook rather than taking a local fallback. `pi-adapter.test.ts` retains the preceding-denial ordering regression. The new container verifier option still needs explicit host wiring; construction without it is unavailable, not a weaker compatibility mode.

Earlier workspace root/directory target rejection, protected `.harness` canonical staging rejection, and divergent ancestor-deny vs most-specific rule semantics were reported to owners. Current workspace delegates to central `ruleEffect`; real-service sandbox tests now cover `.harness` root/directory listing/search and protected/symlink rejection. No extension-side canonical-path stripping or alternate evaluator was added.

Background snapshots intentionally omit prompt-only files. The current `FileRead` contract has no mode metadata: a prompt-only existing file with a non-0644 mode cannot always be reconstructed from an allowed snapshot. Workspace rejects a mismatching mode instead of silently changing it; full support needs a broker-authorized metadata port, not a host-path `stat` workaround.

Checks across policy/workspace/runtime are not one atomic transaction. Trusted composition must serialize workspace ownership appropriately and explicitly cancel running commands when revocation must stop an already-started process. A crashed host/runtime can require operator cleanup; no durable container-recovery ledger is claimed. Literal search is bounded and may be incomplete. Review/YOLO publication belongs to workspace/edit-review; sandbox never publishes.

## Hard deny list, setup diagnostics and SSH agent

Implemented in core (`core/policy/deny-list.ts`, `core/execution/setup-diagnostics.ts`), so it applies whichever extensions are loaded.

**Deny list.** Default patterns `.env`, `.env.*`, `*.pem`, `*.key`. A pattern without `/` matches a basename at any depth; a pattern with `/` (e.g. `secrets/**`) matches that relative path at any depth (`*` = one component, `**` = any). Matches use ASCII-only case folding (A–Z/a–z), applied identically in-process and in generated bash globs as `[xX]` sets, because sandbox-runtime's glob regexes are case-sensitive. Patterns may contain only printable ASCII literals, `*`, `**` and `/`, with non-empty segments other than `.` and `..`. One leading `./` and one trailing `/` are stripped before matching. A configured pattern that breaks these rules, or an unreadable, malformed or wrongly shaped global or trusted-project `sandbox.json`, **fails closed**: the runtime refuses to start, so no file or bash access is granted. The error, shown as a TUI notification, names the file and the bad pattern and asks you to fix it and restart. Unsupported characters are rejected because Unicode case folding and NFC/NFD normalization would differ from the OS globs, and the runtime's `?` matches one UTF-16 code unit (so NFC `é` but not NFD `é`). `*` and `**` match non-ASCII names in any normalization. Matches feed `isProtectedPath`, so they apply to read/write/edit, grep/find/ls/list/search (entries are not listed or completed), the context-attachments `@` picker and attachments, child copies and native bash staging. No profile, approval, grant or bash retry overrides them. Errors name the rule ("protected (blocked by deny list: .env)") and never include file contents.

Config (JSON, both optional):

```json
// global: <getAgentDir()>/pi-config/sandbox.json  (honors PI_CODING_AGENT_DIR; default ~/.pi/agent)
{ "denyList": { "patterns": ["*.p12", "secrets/**"] }, "allowSSHAgentSocket": false }
// project: <project>/.harness/sandbox.json   (read only when Pi trusts the project; .harness is protected, the agent cannot write it)
{ "denyList": { "patterns": ["local.secret"] } }
```

The effective list is the built-in defaults, plus the global patterns, plus the patterns from a trusted project. The defaults are always on and cannot be disabled. Project files can only add patterns. A project's `allowSSHAgentSocket` is ignored, with a one-time warning. Settings are loaded once per native runtime and passed to that runtime's policy, workspace and OS backend, so two sessions in one process never share project rules. Code that calls without settings gets the built-in defaults, never fewer.

**Managed mode** (`composeManaged`, including the container backend) has no Pi project-trust decision, so it loads the **global** `sandbox.json` plus the defaults only; a project `.harness/sandbox.json` is ignored there.

**Nested approved roots.** Path patterns are evaluated against the project-relative path, not just the mount-relative one. Each staged root records a `logicalPrefix` (its path from the project root, inherited by child copies), and the workspace, OS backend and container backend check `<prefix>/<path>`. If a path pattern covers the prefix itself (e.g. `secrets/**` with an approved root at `<project>/secrets`), every file in the root is protected and whole-root command mounts fail closed; bash deny globs for such a mount include the mount itself. Older stored root mappings without a prefix are derived from their publish directory when it is in the project; legacy child mappings (published from a staged copy) cannot be derived and fail closed.

**Bash.** Deny globs are generated for every root bash can read, including the system-read roots (such as `/etc/ssl`) and their canonical paths: `<root>/**/<pattern>` for name patterns, and `<root>/<path>` plus `<root>/**/<path>` for path patterns. They go into both sandbox-runtime `filesystem.denyRead` and `denyWrite`. Staging also refuses to mount deny-listed files at all.

What is guaranteed depends on the platform (sandbox-runtime 0.0.81):
- **macOS (Seatbelt):** bash can never read or write a matching file, whether it existed before the command or not.
- **Linux (bubblewrap), narrower:** the runtime applies `denyRead` globs only to files that exist when the command starts, and it ignores glob `denyWrite`. So bash cannot read existing deny-listed files. But during one command, bash CAN create a new deny-listed file inside its writable private copy and use it, e.g. `echo x > .env; cat .env`.

Such a new file never leaves the sandbox:
- file tools and listings don't show it;
- it is left out of proposals, so it is never published;
- in live review, bash runs in a private command view, and collecting that view fails the command with "Protected live command output" if a deny-listed file appears.

Tests cover both the proposal and the live-view case.

**Managed container backend.** The container backend (`ContainerCommandBackend`) has the same create-then-read exception. It refuses to mount a tree that already contains a deny-listed file (checking both mount-relative and logical-prefixed paths), but a command can create a new deny-listed file in its writable private copy and read it in the same run. The same caveat and the same containment apply: such files are never shown to file tools, proposed or published.

**Setup errors.** Native bash probes prerequisites before any command runs. Commands stay fail-closed: they are denied and never run unsandboxed. Each distinct message appears once per session through `ctx.ui.notify`:
- missing `rg` (ripgrep), with install hints and a note that GUI launchers (Zed, VS Code, Dock) often pass Pi a minimal PATH;
- on Linux, missing `bwrap` (bubblewrap) or `socat`;
- `EPERM` while spawning or inspecting processes, which means Pi is running inside another sandbox (an editor or agent terminal, a container, or an existing Seatbelt profile). macOS cannot nest Seatbelt (`sandbox_apply: Operation not permitted`). It does not mean the runtime is missing.

The pinned-runtime install hint now appears only for real runtime load or version errors.

**SSH agent (opt-in, global only).** `allowSSHAgentSocket: true` resolves `SSH_AUTH_SOCK` with realpath each time the sandbox is built (macOS `/var` becomes `/private/var`). It adds that one path to `network.allowUnixSockets` only if the path exists and is a socket. `allowAllUnixSockets` stays false. sandbox-runtime applies per-path unix sockets on macOS only; on Linux, seccomp cannot filter by path, so the setting has no effect there.

## Bash network domains and scoped prompts

Implemented in core (`core/policy/network.ts`; wiring in `core/execution/os-backend.ts`, `os-worker.ts`, `core/runtime/native-composition.ts`, ACP `core/acp/network-prompt.ts`). Native (OS sandbox) bash only.

```json
// global <agentDir>/pi-config/sandbox.json and/or trusted <project>/.harness/sandbox.json
{ "network": { "allowedDomains": ["registry.npmjs.org", "*.github.com"], "deniedDomains": ["evil.example.com"] },
  "permissionPromptTimeoutSeconds": 600 }
```

- **Entries:** ASCII hostnames with at least two labels, optional single leading `*.` (strict subdomains only; `*.com` is rejected). Case-insensitive; one trailing dot on the *requested* host is ignored. Rejected (fail closed, runtime refuses to start like a bad deny pattern): schemes, paths, ports, `user@`, IP literals, non-ASCII (write IDNs in punycode `xn--…`), inner/multiple wildcards, trailing dots in config, unknown `network.*` keys. `"*"` in `allowedDomains` is accepted with a warning: every non-denied hostname is allowed without asking.
- **Precedence:** lists are the union of global and trusted project (untrusted project files are never read; managed mode reads global only). A trusted project may add allowed domains, but `deniedDomains` always win and a project cannot remove a global deny. Denies are passed to sandbox-runtime's proxy (checked first) and are never promptable.
- **Profiles:** `commandNetwork: "off"` = no network at all (the lists are ignored). `commandNetwork: "approved"` still needs the per-command `command-network` approval; bash then goes through sandbox-runtime's proxy restricted to `allowedDomains` + session grants, minus `deniedDomains`.
- **Prompts:** an unlisted host reaches sandbox-runtime's ask callback in the worker, which forwards it over the private supervisor IPC channel to the runtime's `NetworkPermissions` (never tool-reachable). Choices: **Abort** (default; Escape/cancel/timeout), **Allow once** (this command only), **Allow for this session** (in memory for this runtime, never written), **Allow for this project** (only offered when the project is trusted; appended to `<project>/.harness/sandbox.json`), **Allow everywhere** (appended to the global file). Saves are atomic (temp + rename), preserve other keys, refuse to touch a malformed file (the grant then falls back to session-only with an error notice), and also update the current runtime. Timeout: `permissionPromptTimeoutSeconds` (default 600, `0` = wait; global wins over project). No UI (rpc, no presenter) = deny without asking.
- **Hosts:** TUI uses `ui.select`; ACP uses `session/request_permission` with `allow_once` (once), `allow_always` (session/project/everywhere, separate named options) and `reject_once` (abort).
- **Scope of scoped approvals:** only network domains. Existing path/operation approvals keep their once-only Yes/No prompt; no new path authority was added.
- **Private networks / DNS rebinding:** every native bash config passes `deniedResolvedAddresses` (`PRIVATE_RESOLVED_ADDRESSES` in `os-runtime.ts`: RFC1918, CGNAT 100.64/10, benchmarking 198.18/15, 192.0.0/24, loopback, link-local incl. 169.254.169.254, multicast, reserved 240/4, IPv6 ULA fc00::/7, fe80::/10, fec0::/10, ff00::/8, ::1, NAT64 prefixes) on top of sandbox-runtime's built-in set (loopback, unspecified, link-local, multicast, broadcast, cloud metadata, this host's addresses). An allowed hostname resolving there is refused. Global-only opt-out: `"network": { "allowPrivateNetworks": true }` (ignored with a warning in a project file).
- **Prompt lifecycle:** prompts are serialized per runtime (one dialog at a time); at most 5 prompts per command, after which further unlisted hosts are denied without asking and one notice is shown. "Allow once" lasts for the whole command (repeat connections don't re-prompt) and is cleared when it ends. Pending prompts are aborted before the command is disposed (exit, timeout, cancel); a late answer grants and saves nothing. The worker denies any pending ask on stop or parent disconnect.
- **Saves** first walk from the trusted anchor (agent dir / project) to the config directory and its private `.sandbox-json-lock/` subdirectory with no-follow pinned opens (creating missing components 0700); a symlinked component (e.g. `pi-config` → elsewhere) is rejected before anything is created, and the grant falls back to session-only with a notice. They then take a cross-process OS lock (`withFileLock`) on the pinned lock directory, re-read and merge inside it, and write with the store's identity-checked no-follow atomic writer (mode 0600).
- **Prompt context:** prompts show the requesting agent ("main agent" / "subagent <id>") and a structural summary of the command: control/format characters stripped, whitespace collapsed; it keeps the program basename and flag names, replaces every flag value and `NAME=value` assignment value with `…`, and shows positionals only when they are plain hostnames or http(s) URLs (cut to `scheme://host[:port]`, dropping userinfo, path, query and fragment); everything else becomes `…`. Summarizing stops at the first line break, unquoted `#` comment, unquoted redirection (`>`, `>>`, `<`, `<>`, `>|`, `2>`, `&>`, `N>&M`), heredoc/herestring (`<<`, `<<-`, `<<<`) or substitution (`$(`, backtick, `<(`, `>(`), and the rest is shown as a single `…`. Cut to 120 characters. Redaction is best-effort, not a guarantee.
- **Save fallback:** if saving a project/everywhere grant fails (e.g. a symlinked `pi-config` directory), the host is allowed for this session only and a warning notice says `Saved permission failed; allowed for this session only: <host>` (TUI notification; in ACP the prompt card's final update shows the same text).

## Validation

```sh
node --experimental-strip-types --test tests/extensions/sandbox/*.test.ts
node node_modules/typescript/bin/tsc --project tests/extensions/sandbox/tsconfig.json
npm run typecheck
```

Tests use the installed Pi SDK and real workspace/blob/policy/approval services, plus an injected container CLI protocol. An actual local subprocess-group cancellation test is included. **No real Docker daemon/image isolation smoke test has been run**; runtime compatibility, container descendant cleanup and platform isolation still need independent real-container review. Tests perform no network/model requests and create fixtures only under `tests/extensions/sandbox/`.
