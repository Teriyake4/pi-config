# Test strategy and evidence

- `npm run typecheck`: strict TypeScript against the installed Pi 1.4.0 declarations.
- `npm run test:core`: core contracts and shared utilities.
- `npm test`: offline deterministic `node:test` coverage for core and extensions; optional real Tree-sitter parser/source fixtures explicitly skip when their optional native peers are absent.
- `npm run test:host`: controlled host/SDK integration tests. `npm run typecheck:launcher` checks the CLI/import graph not covered by the project tsconfig.
- `node --experimental-strip-types --test tests/extensions/<name>/*.test.ts`: focused feature suite.

Tests use real SDK declarations and selected real offline Pi components where noted. They do not prove live provider calls, Docker isolation, live Git mutation, Linux syscall behavior, a physical-terminal/model acceptance run, or all SPEC-level end-to-end scenarios. Never turn a skipped optional native-parser fixture into parser verification. See each feature README and [native/README.md](../native/README.md) for scope and platform constraints.

## Ownership and safety

Feature owners maintain `extensions/<name>/` and `tests/extensions/<name>/`; the foundation owner maintains `core/`, shared helpers, tooling and core tests. Propose shared contract changes centrally. Filesystem fixtures must stay under their feature-owned test directories or `.test-tmp/`, clean up only their own files, and must not modify the source checkout's index or shared Git metadata. No network/model request is required by the offline suites.

Backend integration tests should inject failures at publish/journal boundaries and exercise crash/restart reconciliation. A JSON rename does not make multi-file publication atomic. Container tests with injected CLI protocols do not establish real daemon/image isolation. Historical replay tests must retain explicit provenance checks; missing historical provenance fails closed and historical attachment bodies remain withheld, requiring reattachment.

## Feature test entry points

| Feature | Targeted suite / documented scope |
| --- | --- |
| edit-review | `tests/extensions/edit-review/`; proposals, selection, publication ordering and explicit recovery |
| sandbox | `tests/extensions/sandbox/`; policy-backed tools and injected container protocol; no live Docker claim |
| tool-profiles | `tests/extensions/tool-profiles/`; profile validation, policy transitions and persistence |
| subagents | `tests/extensions/subagents/`; durable ownership, runner behavior, delivery reconciliation and the combined `/agents` view |
| steering | `tests/extensions/steering/`; ID-based queued input, draft recovery and targeted interruption |

| context-attachments | `tests/extensions/context-attachments/`; authorization, budgets, persistence and send reconciliation |
| repository-map | `tests/extensions/repository-map/`; ranking, budgets, cache and lazy parser loader; real native parser fixtures skip when optional peers are absent |

## Independent reviews

Durable review evidence and scoped limitations are recorded in [REVIEWS.md](../REVIEWS.md). Its feature-specific test counts are the reported targeted review evidence, not a final broad-suite total.
