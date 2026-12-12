# Native command backend

## Normal Pi composition

Import directly from `os-backend.ts`; no custom launcher or existing entrypoint edit is part of these files:

```ts
const backend = new OsCommandBackend({
  stagingDirectory,
  permittedMounts,          // current broker-constructed, exact per-agent workspace scope
  revalidateAuthorization, // central verifier of ORIGINAL issued proof objects
  denyProtected,           // canonical protected resources from shared central policy
  // approvedHosts,        // current per-invocation exact DNS host list
  // systemReadPaths,      // optional replacement for documented OS defaults
  // toolchainRoots,       // optional deliberately approved developer toolchain roots
});
```

`OsCommandBackend` implements the existing `CommandBackend` and accepts `CommandExecutionOptions`. **A concrete `DefaultNativeSupervisor` is supplied automatically.** No external supervisor, cgroup delegation, audit-completed flag, custom launcher, elevated identity, or weak mode is required. `NativeSupervisor` remains an optional trusted injection port for platform integration/testing.

Exports:

- `os-backend.ts`: backend/options, `NativeScopeGrant`, `DEFAULT_SYSTEM_READ_PATHS`, default supervisor and supervisor interface.
- `os-supervisor.ts`: concrete unprivileged process supervision.
- `os-runtime.ts`: exact version loader, runtime configuration/types.
- `os-worker.ts`: private per-invocation subprocess entry, not a public command/tool.

Normal `pi` registration/composition is owned elsewhere. This change does not edit core/tool registration, package manifests, existing native fd helpers, workspace or journal code.

## Runtime dependency and platform checks

Install exactly **`@anthropic-ai/sandbox-runtime: "0.0.81"`**, not a range, using the project's normal installer. The default package loader verifies name/version and rejects an incompatible API. Missing installation produces an explicit pinned-dependency installation error; there is no download, install, shell fallback or weakening inside the backend. The dependency was not installed or cached locally during implementation. Versioned upstream documentation was checked through Context7; local package source/binaries could not be audited or exercised here.

Supported platforms are macOS Seatbelt and Linux Bubblewrap with the runtime's supported network/seccomp helpers. `probe()` checks supported platform, process enumeration, package version and API. Actual runtime dependency/kernel setup occurs in the private worker: `checkDependencies()` must report no errors **or warnings**, then `initialize`, `wrapWithSandbox` and the wrapped OS subprocess must succeed. Missing kernel support or a degraded runtime installation fails closed (worker exit 125), not as an unsandboxed command. Keep runtime/helper code outside every allowed write root. Unsupported Linux seccomp architectures or namespace restrictions must not be worked around using weaker configuration.

Each invocation has its own worker and runtime singleton. No sibling calls `updateConfig()` on a shared initialized singleton. The runtime itself supplies the audited Seatbelt profile/Bubblewrap namespaces and proxy mediation; these files do not hand-write a sandbox profile.

## Native paths and environment

Mounts use identical canonical absolute `hostPath` and `guestPath`; the broker must authorize the **real native staged cwd and paths**, not Docker `/workspace` aliases. The backend does not guess aliases or rewrite command strings. Ordinary mount roots must be strict descendants of the canonical staging parent. It rejects overlapping roots, symlinks, hardlinked files, special entries/control sockets, and existing paths denied by shared `isProtectedPath` or supplied `denyProtected`. Protected runtime exclusions are also applied inside permitted scopes.

`systemReadPaths` is optional. Defaults include existing `/usr`, `/bin`, `/sbin`, `/lib`, `/lib64`, `/opt/homebrew`, `/System/Library`, `/Library/Apple`, specific loader/DNS/certificate/account lookup paths and null/random devices. Existing aliases and canonical destinations are both included. Home directories, the entire project, `/etc` as a whole, and `/` are **not** default read grants. Read is denied at `/` and selectively reopened. Writes are allowed only to broker-authorized writable staged roots and explicit parent once-grants. Runtime implicit `/tmp/claude` writes (including macOS's `/private/tmp` alias) are denied.

The command environment is constructed from scratch. Default PATH is `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`. Explicit `toolchainRoots` are trusted additional read roots; request PATH entries must be absolute and within approved system/toolchain read roots. An integration using a custom toolchain can supply its corresponding PATH through the broker's authorized `request.env`. Nothing inherits the parent's PATH or provider secrets.

The environment whitelist is PATH, LANG, LC_ALL, LC_CTYPE, TZ, TERM, CI, NO_COLOR and FORCE_COLOR, with bounded string values and no NUL/newlines. HOME, shell startup variables, loader injection variables, NODE_OPTIONS, provider keys, agent sockets and inherited proxy credentials are rejected/not inherited. Worker initialization uses a fixed sanitized environment; the command receives only its validated environment plus proxy settings generated by the maintained wrapper. Stdin is unavailable. A bounded private fd 3 carries sanitized scope; Node IPC at fd 4 carries lifecycle messages. Neither descriptor reaches the command. Combined stdout/stderr retention and UTF-8 decoding expansion are bounded.

Trusted workspace callbacks must be bounded and preserve the existing fd broker's staging ownership/mutation protection through launch. A directory scan is not a replacement for stable broker-owned identities or a lock against concurrent trusted host renames. Publication remains subject to the existing workspace/journal policy.

## Network and authorization

Default networking has an empty host allowlist. Approved mode requires a separate original exact `command-network` proof and nonempty explicit DNS names from trusted composition; no wildcard, unrestricted network mode, arbitrary Unix sockets or local server binding is enabled. Direct connections remain restricted by the runtime even if the command ignores proxy environment variables.

Ordinary command proofs are single-use, identity-preserving, bound to the entire request and centrally revalidated after asynchronous dependency/scope preparation immediately before launch. No proof is serialized to the worker. Cancellation during preflight is registered with `cancelFor` as well as caller AbortSignal.

### Parent-owned scoped retry port

The escalation owner can call this **trusted runner API**, never a model-selected tool argument:

```ts
await backend.runScopedOnce(originalRequest, originalExecutionOptions, {
  readPaths: approvedReadPaths,
  writePaths: approvedWritePaths,
  hosts: approvedHosts,
  validateOnce, // ORIGINAL parent authority callback; consumes/revalidates its once grant
});
```

This permits an already attempted ordinary proof to be revalidated for the exact original request, but only through the explicit once-capability port. The grant object is single-attempt; JSON/model data without its trusted callback is rejected. Additional paths must be exact canonical absolute identities, not `/` or protected resources. Write targets receive the same tree preflight. The scope lists are snapshotted before asynchronous checks. `validateOnce()` is called immediately before launch, after ordinary proof revalidation; cancellation is checked again afterward. Additional hosts can explicitly open a previously network-off invocation only under this parent capability. They are still exact proxy allowlist entries, not unrestricted networking.

Alternatively trusted composition can supply constructor `additionalScope(request, originalAuthorization)` returning the same `NativeScopeGrant` shape for a fresh invocation. Its `validateOnce` must enforce original approval identity, exact request/owner/policy binding, current validity and single use. The OS backend does not replace the escalation authority or infer approval from model arguments, stdout or exit codes. No full-unsandboxed mode exists here; that authority/runner remains owned by the escalation integration.

## Default lifetime supervision and honest limits

The supervisor starts each worker in a dedicated process group with explicit env/cwd, `shell:false`, piped output/scope and private IPC. It polls `/bin/ps` for PID, parent, process group, status and start identity only—never command lines or environment. It follows observed descendants even after a session/group change, retains their identities across reparenting, and keeps the worker alive after command completion until cleanup is requested. Linux also inherits the runtime's Bubblewrap/inner PID namespaces and seccomp boundary.

On normal completion, timeout, AbortSignal or `cancelFor`, the supervisor:

1. Captures observed owned descendants and sends TERM.
2. Requests orderly worker `cleanupAfterCommand()`/`reset()` for owned proxy sockets, descriptors and other runtime resources.
3. Escalates remaining observed descendants to KILL while giving the worker time to finish reset.
4. If necessary kills the invocation group/worker, waits for tracked non-zombie processes and output pipes to disappear, and rejects when cleanup is unconfirmed or fails.

Cleanup has a roughly three-second window, with bounded process enumeration calls (500 ms) and a final best-effort group/tracked-process kill on error. Enumeration failures, explicit worker cleanup failures, missing cleanup confirmation and outstanding tracked lifetimes/output pipes are errors, not successful cancellation results. Different siblings have different groups, tracking sets and runtime/proxy lifetimes. Parent IPC loss also triggers worker group shutdown with a bounded KILL escalation.

**This is standard cancellation, not an impossible hostile-process termination guarantee.** On macOS, a process that double-forks, changes session and reparents between discovery snapshots can evade ancestry tracking; PID identity checks reduce but do not eliminate reuse/signaling races. A same-UID hostile process can also interfere with another same-UID supervisor subject to OS restrictions. Seatbelt/Bubblewrap restrictions remain inherited through `setsid`/fork; losing discoverability does not remove the sandbox. Stronger platform containment can be injected where available, but is not a prerequisite for normal use. Do not describe this supervisor as an audited cgroup-equivalent boundary or as able to reap arbitrary orphaned processes.

## Validation

Run without install/build hooks:

`node --experimental-strip-types --test tests/extensions/sandbox/os-*.test.ts`

Scope/authorization tests cover original identity, exact binding, replay, cancellation, env scrubbing/PATH restrictions, native path aliases, protected entries, symlink refusal, explicit hosts, trusted once-grant consumption and missing dependency/API behavior. Supervisor tests launch real Node subprocesses (not a mock sandbox shell), including a detached TERM-resistant descendant, sibling isolation, clean IPC reset confirmation and explicit reset failure. They skip **before launching anything** if the test runner prohibits `/bin/ps`; this agent's sandbox does so with EPERM. The real Seatbelt/Bubblewrap smoke is separately skipped because the pinned runtime is not locally installed. No approval or download is requested to bypass those limits.

Before release, run these real-process tests outside the editor agent sandbox and the actual pinned-runtime escape/smoke suite on both supported operating systems: outside read/write, protected resources, environment, proxy/direct socket behavior, sibling isolation and background-command timeout/cancellation.
