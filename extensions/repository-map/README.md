# Repository map (§8)

`index.ts` is a `defineManagedExtension("repository-map", managedRegister, nativeRegister)` descriptor with `implementation: "ready"`. Normal installed Pi discovery synchronously registers a native `/repo-map` command and binds its shared map service during native readiness; controlled managed startup retains its existing registration path. Both paths use core workspace/policy and attachment contracts, never a sibling extension, shell, Git, or direct source filesystem reads. Optional parser dependencies use ordinary Node package resolution from this feature, not workspace grammar discovery.

## Command and behavior

- `/repo-map [token-budget]` runs **on demand**, for `currentWorkingCopy(agentId)`.
  The default budget is 2048. It enumerates `listReadableFiles`, not Git HEAD, so
  permitted staged edits and untracked files supplied by the workspace broker
  participate. Plain-directory copies work through the same contract.
- A confirmation dialog shows the complete map, token count, estimation mode,
  included/omitted counts, and attach choice **before** storage/insertion. Cancel,
  no preview-capable UI, and budgets that cannot fit a file never attach anything.
- File labels include JSON-escaped `[workspace, root, relative path]`; spaces,
  Unicode and multiple roots retain their identities. Broker host paths are not
  displayed. Unsupported languages, missing/failing parsers, and large/truncated
  sources remain path-only. Missing/unpinned/broken native dependencies and
  parser/query failures have safe, language-specific diagnostics in the preview.
  The default source-read cap is 1 MiB per file.
- Ranking is deterministic: attached files, ordered recent edits, nearby symbol
  names, directory proximity, direct-import hints, then full identity. This is
  deliberately **not** a dependency graph. Only readable candidates are ranked.
  No attached/recent hints authorize or introduce a new file.
- The default hints read attached file drafts from the shared service and mark
  files in the current staged proposal as edited. Proposal DTOs contain no
  timestamps: these are identity-ordered edits, **not measured chronological
  recency**. Inject `hints` for genuine recency, nearby symbols/files or
  already-resolved direct imports.
- Packing counts the entire candidate map every time (header, separators, full
  paths and signatures), adding **whole file entries** or skipping them. A large
  entry does not prevent a later small entry from fitting. No header means no
  entries. Counts must be nonnegative safe integers.
- Without a supplied selected-model tokenizer, UTF-8 byte length is used as a
  conservative estimate, not `characters / 4`. The map and preview explicitly
  label it an estimate; it is not a guarantee for arbitrary tokenizer schemes.
  `selectedTokenizer(context)` must match `context.model`. The shared attachment
  service remains responsible for aggregate send-time budgeting.

## Constructors

- `createRepositoryMapExtension(options?)` configures both the native command and managed command. Native invocations resolve the current runtime on each invocation and are invalidated with their lifecycle signal; preview/store/queue continuations stop after replacement. `selectedAgent(context, runtime)` defaults to `runtime.scope.agentId`; a host
  with a separate agents-view selection must supply that selection explicitly.
  `indexer`, `hints`, `selectedTokenizer`, `defaultTokenBudget` and
  `maxSourceBytes` are injectable. Registration does not read/index files.
- `new RepositoryMapService({ workspace, policy, indexer, cache?, maxSourceBytes? })`
  exposes `generate(agentId, tokenBudget, hints?, counter?)` and
  `reauthorize(map)`. Preview maps and symbol records are immutable.
- `new RepositoryIndexCache()` keeps one current entry per
  **working-copy ID + workspace ID + root ID + relative path**, bound to its
  fingerprint. Every generation re-lists readable files. Only changed/new
  supported files are read/indexed; removed/denied/fingerprint-changed entries
  are pruned within that copy. Pruning one sibling never prunes another.
  The cache is in-memory, not persistent, and cleared on session shutdown.
- `new TreeSitterSymbolIndexer(bindings?, onUnavailable?, loadModule?)` implements
  the core language-neutral `SymbolIndexer`. **Omitted bindings automatically use
  the pinned native loader**. Explicit bindings retain full control (including
  WASM/custom adapters); explicit `{}` disables native loading and stays
  path-only. The optional third argument injects normal module exports for
  trusted tests/composition, never a user-supplied grammar path. `languageFor`
  recognizes TS/TSX, JS/JSX, their module variants, and Python/stubs.

## Tree-sitter integration (optional, auto-loaded by default)

The default extension needs no injected indexer when the declared optional peers
are installed. `native-loader.ts` lazily resolves only `tree-sitter`,
`tree-sitter-javascript`, `tree-sitter-typescript`, `tree-sitter-python` and their
`package.json` manifests. Construction/import does not load optional packages.
Each manifest must match the exact declared baseline before that package's code
is loaded. Missing packages, incompatible versions, invalid exports, missing
native binaries and parser/query failures safely produce path-only output.
A failing grammar does not disable other languages; TS/TSX use their distinct
exports from the same grammar package. Unsupported languages do not load packages.

Package resolution/failures and bindings are cached per indexer instance; restart
the session after installing or replacing optional dependencies. Dependencies
are trusted code from the deployment, not grammar assets discovered in the source
workspace. There are no arbitrary package names, filesystem grammar paths,
downloads, subprocesses or regular-expression extraction fallbacks.

Queries are in `tree-sitter.ts`. They capture declaration names/definitions and
callable variable values. Signatures are derived from syntax-node text before
its grammar `body` field; function bodies are not signatures. TS adds interface,
method-signature, type-alias and enum queries; Python queries functions/classes.
No regex discovers declarations. Whitespace normalization only formats captures.

`TreeSitterBinding` still accepts an opaque grammar plus `createParser()` and
`createQuery(querySource)` factories for explicit customization. It works with a
native parser or a preinitialized WASM parser/grammar of the corresponding ABI.
For example, a trusted composition root can explicitly supply native bindings
instead of using the default auto-loader:

```ts
import Parser from "tree-sitter";
import js from "tree-sitter-javascript";
import ts from "tree-sitter-typescript";
import py from "tree-sitter-python";
import { createRepositoryMapExtension, TreeSitterSymbolIndexer } from "./index.ts";

const bind = (grammar) => ({
  language: grammar,
  createParser: () => new Parser(),
  createQuery: (query) => new Parser.Query(grammar, query),
});
const indexer = new TreeSitterSymbolIndexer({
  javascript: bind(js), typescript: bind(ts.typescript),
  tsx: bind(ts.tsx), python: bind(py),
});
const extension = createRepositoryMapExtension({ indexer });
```

For `web-tree-sitter`, initialize the runtime and load trusted grammar WASMs in
host composition first; construct each query using the installed version's
`new Query(language, source)` or `language.query(source)` API. Supply these as the
same factories. This feature does not search arbitrary grammar paths, initialize
an unrelated WASM, install anything or download grammars. Parser/tree/query
resources are released when their binding provides `delete()`; unsupported or
failed bindings return `{ supported: false, symbols: [] }`. Use `onUnavailable`
to surface ABI/query errors to trusted diagnostics without exposing source text.

`package.json` now declares this exact native compatibility baseline as optional
peers (`peerDependencies` plus `peerDependenciesMeta.optional`):

| Package | Exact version |
| --- | --- |
| `tree-sitter` | `0.21.1` |
| `tree-sitter-javascript` | `0.21.4` |
| `tree-sitter-typescript` | `0.21.2` |
| `tree-sitter-python` | `0.21.0` |

These are the previously documented 0.21-family compatibility baseline, now
explicitly declared rather than a pending central package change. Actual ABI and
query compatibility are **not locally verified** without these packages. The real
fixtures automatically test default loading/extraction when they are available;
installed but broken/incompatible packages fail those tests rather than being
silently skipped. Installing the optional peers activates the default indexer,
without custom bindings. No dependencies were installed or fetched during this
task. Only the two peer-dependency fields were changed in `package.json`; scripts,
other package fields and lockfiles were not modified.

Local investigation found no resolvable native/web Tree-sitter or TS/JS/Python
packages in this project's dependencies or the Pi 1.4.0 installation. The Zed
extension cache contains unrelated grammar WASMs, not a usable parser plus these
three grammars. Default maps are therefore path-only in this environment, with
missing-dependency diagnostics; installed pinned packages automatically enable
symbols in other deployments.

## Attachment integration and authorization

A generated map is a snapshot of the **rendered entries only**, not a request to
read every source's current contents. The map producer reauthorizes after
preview and again after asynchronous storage, checking the selected copy,
revision, all rendered fingerprints and a fresh scoped listing, including
unsupported path-only entries. Policy/copy changes during validation fail closed.
A new policy that still allows all sources may pass; a removed/denied/changed
source requires a new preview. Any copy revision change also requires a new map.

Before showing the preview, the command looks up a draft editor through the
cooperative public event-bus bridge `core/pi/attachment-draft.ts`
(`findGeneratedDraftEditor(pi, runtime, context)`, channel
`pi-config:generated-draft-editor:v1`). The context-attachments feature answers
only for the exact bound runtime and requesting session, and fences the current
draft text/input epoch at lookup. With no (or an ambiguous) editor — e.g.
repository-map opted in without context-attachments — the preview is explicitly
preview-only and nothing is stored. After explicit Attach, reauthorization,
`runtime.attachments.storeGenerated` and the lifecycle checks, the captured
editor synchronously inserts a readable `@[generated:Repository map]` token
using the service-issued ID verbatim. Deleting the token removes the map; there
is no hidden queue and no separate remove command. If the draft, input epoch or
session changed, insertion is refused (warning) rather than misrouted. The old
durable `queueDraftReference` queue is never used by this feature; legacy queued
entries are removed automatically, once, at context-attachments session start.
`draftReferences` still supplies attached-file ranking hints.

`repositoryMapAttachment(map)` stores a deeply immutable **producer-specific
source manifest**: `producer: "repository-map"`, `manifestVersion: 1`, copy ID,
revision and `files: [{ file: { workspaceId, rootId, path }, copyId, fingerprint }]`.
Only rendered files appear, including unsupported paths. This is metadata, not
extra model-visible text. The specialized source type is structurally compatible
with the core `GeneratedAttachment` DTO. The context service persists the whole
source object; alternate backends must preserve its producer-specific fields.
If a backend strips them, the authorizer rejects the attachment rather than
silently treating its text as authorized. No in-memory cache or callback registry
is needed to validate a restored map.

**Required orchestrator wiring, outside this feature's allowed paths:** the
context service requires `requireGeneratedReadable`. Route repository-map
attachments to the exported authorizer, using the same full workspace/policy
services as the runtime. For a composition root supporting only this producer,
its `createAttachmentService` options must include exactly:

```ts
// Import at the composition root, NOT inside another feature.
import { authorizeRepositoryMapAttachment } from "./extensions/repository-map/index.ts";

// In the existing createAttachmentService({ ... }) options:
requireGeneratedReadable: (receivingId, attachment) =>
  authorizeRepositoryMapAttachment({ workspace, policy }, receivingId, attachment),
```

For multiple generated producers, dispatch on `attachment.source.producer`, use
this authorizer for `"repository-map"`, and reject unknown producers. Never use an
allow-all callback. The hook re-lists policy-readable files and checks every
identity/fingerprint before sending or restoring generated text. The concrete
context service additionally checks destination ownership, policy revision and
copy/revision and invokes this hook for queueing and `prepareForSend`. Both
source checks and aggregate send budgets remain the service's responsibility.
This feature exports the implementation but does not mutate an already-created
service to install it; the composition root must supply the required hook.

The core DTO currently declares only the common source fields. A central optional
type refinement can describe `manifestVersion?: 1` and
`files?: readonly { file: FileIdentity; copyId: WorkingCopyId; fingerprint: string }[]`
without changing the wire representation. It is not required for this specialized
producer's structural assignment, persistence, or runtime validation. Core files
were not changed.

## Validation and honest limits

```sh
node --experimental-strip-types --test tests/extensions/repository-map/*.test.ts
```

Tests cover ranking/ties/hints, complete-entry budgets and headers/paths,
UTF-8 estimation, dirty/untracked sources via the broker fixture, root/copy
cache separation, changed/deleted entries, unsupported paths, permission and
fingerprint/copy races, managed command preview/confirmation/cancellation and
injected shared-service queue contracts and persisted-source authorizers. Native
registration uses the native coordinator and current-runtime lifecycle contract; feature-native command tests and full normal-Pi integration remain subject to the surrounding native service-preparer integration. Tests use native `node:test` and **type-only** Pi SDK imports.

The `REAL Tree-sitter … query/source fixture` tests use optional local native
packages and genuine queries when installed; absent packages produce explicit
skips. They use the default auto-loader, not manually injected bindings. Loader
module mocks test lazy/version-checked dispatch, native constructor/query wiring,
missing/broken-grammar isolation and permitted-source boundaries; they deliberately
produce no syntax trees or counterfeit extraction results. Injected adapter tests
exercise capture handling/resource cleanup, not parser correctness. Command tests exercise the default descriptor against a
shared-service contract fixture, not a sibling import or live Pi composer.
Serialized-manifest tests validate restart-independent authorization, not the
context service's disk persistence or delivery ledger. WASM packaging, a live Pi
session, end-to-end attachment restoration, and orientation-task comparisons
with/without a map have not been validated here. The broker is trusted to enforce canonical identities, symlinks,
protected paths, copy ownership and current read policy in every listing/read.
No sandboxing or exactly-once delivery claim is made by these unit tests.
