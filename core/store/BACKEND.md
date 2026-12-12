# Private store backend

Build the required native layer first, offline:

```sh
node native/build.mjs
```

It uses local `cc` and Node N-API headers (`PI_NODE_INCLUDE` may select their directory).
See `native/README.md`. Constructors reject missing/incompatible native builds or unsupported
filesystem capabilities. Host startup must propagate that failure; there is no insecure fallback.

## Constructors

```ts
import { openAtomicJsonStore, openBlobStore } from "./core/store/index.ts";
```

`openAtomicJsonStore<T extends JsonValue>({ projectDirectory, directory, initialValue,
name?, validate?, lockTimeoutMs?, fault?, afterMutation? }): Promise<AtomicJsonStore<T>>`
returns `TransactionalStore<T> & { directory, path }`:

- `name`: safe `.json` filename; default `metadata.json`.
- `validate(value)`: optional synchronous payload validator that throws on failure.
- `lockTimeoutMs`: default 5000, bounding acquisition of a kernel lock.
- `fault(before-rename | after-rename)` and `afterMutation()` are controlled crash-test hooks.
- `read()` returns detached `{ schemaVersion: 1, revision, value }` snapshots.
- `transaction(update)` commits a mutated detached draft and returns `{ result, snapshot }`.
- `close()` rejects new calls and drains existing calls; idempotent.

`openBlobStore({ projectDirectory, directory, maxBytes? }): Promise<BlobStore>` returns:

```ts
put(bytes: Uint8Array | string): Promise<BlobReference>
get(reference: BlobReference): Promise<Uint8Array>
```

The default limit is 128 MiB. IDs are `sha256:<hex>`; reads verify digest, length, reference
shape and private permissions. There is no deletion/garbage-collection API yet.

## Safety and recovery mechanism

Directories are 0700; metadata/blobs are 0600. Paths stay inside the configured canonical
project boundary. Native `openat` walks pin directories with `O_DIRECTORY | O_NOFOLLOW`;
reads, enumeration, directory setup/chmod/fsync and mutations use descriptor-relative
operations, not re-resolved pathname checks. Open stores pin their directory identity and
reject a replacement inode. Blob reads retain a pinned shard through the read and check
private permissions/ownership on the actual opened directory/file, along with digest/length.
Native reads compare before/after fd metadata, including nanosecond times, inode, owner,
mode, size and link count. Changed reads retry at most four times against the same pinned
parent; neither an atomic-save retry nor a restored ancestor can redirect to a symlink.

Replacement uses atomic exchange (`renameatx_np` on macOS, `renameat2` on Linux) and compares
the **actually displaced outgoing file** with the expected bytes/mode. Expected, incoming,
and displaced versions remain in private retention directories. A mismatch reports
`AtomicMutationConflictError` and attempts retention-preserving restoration; every version
displaced by restoration is retained too. Creation uses atomic no-replace rename. Deletion
is a move into private quarantine, not pathname `unlink`.

Intent/verification receipts are written and fsynced under temporary names, then made visible
by atomic no-replace rename. A crash cannot leave a partially written visible manifest.
Interrupted preparation is resumable; metadata constructors reconcile unverified exchanges
under the file's OS lock before accepting the current JSON document.

Locks use broker-owned `flock` descriptors. SIGKILL/process exit releases them automatically;
lock filenames persist and are never unlinked or interpreted as live-owner evidence. No
manual stale-lock removal or PID guessing is required. Unsupported kernel/filesystem operations
and cross-filesystem exchanges fail closed.

Unknown schemas, corrupt data, changed content and genuine conflicts remain errors. An error
at an explicitly injected post-commit checkpoint raises `CommitUncertainError`; reopen and
reconcile rather than blindly repeating a non-idempotent transaction. Multi-file workspace
publication still uses its durable journal; a JSON transaction does not make it atomic.

Private retention must remain unavailable to worker processes. Retention garbage collection,
schema migration and conflict-resolution UI remain separate follow-ups.
