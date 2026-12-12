# Foundation contracts (API version 1)

`SPEC.md` remains authoritative. The managed integration is implemented across `core/`, `bin/`, `native/`, and the managed extensions; this document describes shared interfaces and their concrete owners, not a claim that every SPEC acceptance scenario is complete. The CLI requires all configured descriptors to report ready and compile; it fails closed before exposing a partial host.

## Registration and dependency direction

`defineManagedExtension(id, register)` creates a Pi extension factory that rejects ordinary unmanaged loading before registration. The managed launcher injects one runtime through trusted registration closures. Core does not import features; features do not import siblings. Third-party extensions are outside the in-process trusted-extension boundary.

`launchManaged`/`composeManaged` and `bin/pi-harness.ts` validate the installed Pi SDK version (exactly reviewed 1.4.0 or 1.6.0; matching exported and manifest versions), feature readiness, configuration and startup policy. The host uses an inline-only resource loader, disables native tools rather than merely hiding them, blocks unmanaged discovery and shell fallbacks, and treats load errors as fatal. Native safety protocol 7 is mandatory: build or protocol failure aborts startup; there is no pathname-only, unlocked, plain-rename, or host-shell fallback. These controls do not make ordinary Pi or untrusted in-process extensions safe.

## Shared interfaces and implementations

| Import / area | Surface and current owner |
| --- | --- |
| `core/types.ts` | Stable string IDs, workspace/root/path identities, model/session/blob references, inclusive one-based line ranges and budgets. Relative paths are broker-validated. |
| `core/workspace/` | Working copies, scoped reads/listings, snapshots/proposals/hunks, staged writes, publication journal/recovery, and Git/plain-directory adapters. Git is now a built-in supported adapter; live Git mutation behavior remains unverified. |
| `core/policy/` | Central revisioned policy, evaluation, authorization and approval binding/consumption; tool-profiles owns profile UX and validation, not a second policy engine. |
| `core/sessions/` | Durable root/child ownership, runs, approvals, drafts, outcomes/delivery receipts and transcript-index interface. |
| `core/attachments/` | Authorized attachment capture/preparation, generated references and shared durable draft queue; context-attachments owns composer and send integration. |
| `core/tools/` | Policy-backed registry and operation capabilities; sandbox supplies registered dispatch and isolated command backend. |
| `core/runtime/` | Managed runtime composition, service/event interfaces and lifecycle. Concrete backends are wired by the launcher. |
| `core/pi/` | Pi 1.4 SDK boundary: host, TUI, runner, RPC, input and historical-context adapters. SDK-specific coupling is version-pinned. |
| `native/` | Required protocol 7 filesystem safety primitives and startup probes. Unsupported platform/filesystem capabilities fail closed. |
| `core/events.ts`, `core/locks.ts`, `core/runtime/scopes.ts` | Typed live event channel, FIFO process-local keyed lock, and lexical/config scope checks; these helpers alone are not filesystem or capability enforcement. |
| `core/store/` | Private transactional stores, native locking and mutation/recovery primitives used by concrete backends. |

## CLI and recovery behavior

The combined subagents extension provides `/agents` without a sidebar. `--console` explicitly selects the line-oriented fallback. New roots require an explicit provider/model; `--resume ROOT_ID` resumes a saved tree and `--resume latest` selects the most recently updated root. `--list-sessions` lists saved roots and requires exclusive broker ownership. Resume preserves the root/tree and does not rerun active work; interrupted work requires explicit follow-up/resume.

Incomplete publication transactions are surfaced for explicit operator review; startup does not blindly replay them. `/review recovery` requires an explicit transaction and confirmation when the recovery port is wired. Multi-file publication is not atomic. Historical transcript replay requires per-entry provenance/authority receipts; unsupported or older sessions without those receipts, unsupported history forms, narrowed authority, or missing source evidence fail closed. Historical attachments are withheld; users must reattach them. Attachment bodies are not exposed through transcript history.

## Workspace, policy and command boundaries

Workspace operations re-check scope, protected paths and canonical identities. Publication uses target locking, preflight, durable journal progress, and explicit recovery; children merge into parent staging rather than publishing directly. Git and plain-directory copies are implemented, but live Git mutation is not verified. Command execution is denied by default; explicitly configured Docker-compatible execution requires a prebuilt local image and real runtime. Networking is off by default. Partial-root command mount permissions currently fail closed; no broader partial-mount support is claimed.

All direct and indirect tool routes, reads, listings, attachments, restored context and publication pass through central policy. Approval grants are bound to request, agent, operation, arguments, target fingerprint and policy revision, re-evaluated on approval and consumed as durable single-use grants. The pure binding helpers alone do not provide authorization or replay protection.

## Sessions, attachments and events

The native Pi runner uses distinct input IDs, native steer/follow-up queues and `agent_settled` completion. Interruption persists returned unsent inputs by ID and cancels approvals/commands before recording acknowledged interruption. Managed JSONL workers launch the same executable/configuration and broker capabilities; this is not unrestricted stock RPC. Pi append and metadata acknowledgement are reconciled, not atomic exactly-once delivery.

The transcript projection exposes only authorized completed visible user/assistant text. Tool material, thinking, attachment bodies and unmarked user entries are excluded. Historical provenance that cannot be verified is rejected explicitly; withheld attachment bodies are never reconstructed from history and require reattachment. Attachment preparation reauthorizes sources and destination and applies aggregate budgets; native `@path` reading is disabled before any host read.

Events are live/non-replaying; durable state is reloaded through service queries. Publishers emit after durable updates. Runtime cleanup is idempotent and attempts all registered cleanup actions.

## Optional parsing and verified limits

Repository-map's Tree-sitter native packages are optional peers, lazily loaded only when parsing a supported source. Missing optional packages produce path-only maps; real parser/source tests skip when packages are absent. An installed but incompatible or broken package is reported rather than silently treated as verified parsing.

Offline tests and SDK fakes do not establish live Docker/provider behavior, live Git mutation behavior, Linux syscall behavior, physical-terminal/model acceptance, or every end-to-end SPEC scenario. Do not infer those guarantees from unit or adapter tests. See [tests/README.md](../tests/README.md) for scoped test evidence and [native/README.md](../native/README.md) for native platform constraints.
