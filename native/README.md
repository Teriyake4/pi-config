# Required filesystem safety backend

Build offline with `node native/build.mjs` before starting managed services or running backend
tests. The script uses local `cc` and Node N-API headers (`PI_NODE_INCLUDE` may select the
header directory), performs no downloads, and writes only `native/.build/<platform>-<arch>/`.
No package install scripts or Git metadata writes are needed. The binary uses N-API 8.

`native/index.ts` requires native safety protocol 7 or throws `NativeSafetyUnavailableError`; there is no
pathname-only read, mutation or lock-file fallback. `native/probe.ts` additionally tests exchange
and no-replace rename on the actual private-store filesystem before opening a broker lock.
Host composition must let that constructor failure abort startup; it must not substitute a
host-shell, plain-rename, or unlocked backend.

The C boundary is deliberately small:
- `openat` walks with `O_DIRECTORY | O_NOFOLLOW` pin root/parent/retention directories.
- macOS uses `renameatx_np(RENAME_SWAP/RENAME_EXCL)`; Linux uses
  `renameat2(RENAME_EXCHANGE/RENAME_NOREPLACE)`. Other systems, unsupported kernels/filesystems,
  and cross-device exchanges fail closed.
- Reads/listings and namespace mutations use pinned descriptors plus validated leaf names.
  On macOS, exact lookups check the filesystem-reported entry spelling and identity, component by
  component, without listing siblings. Case and Unicode aliases cannot supply path authority.
  Exact creation requires APFS or portable ASCII names on HFS+; unverifiable names fail closed.
  Non-exact workspace deny/prompt prefixes can only restrict. Existing names are compared by
  filesystem lookup; for two absent names, equivalents (or uncertainty outside portable ASCII on
  APFS/HFS+) are denied. Distinct portable ASCII spellings on case-sensitive volumes stay distinct.
  Linux retains its existing byte-exact pathname model.
  Darwin rename has no atomic check for exact spelling: the native check immediately precedes
  rename; the kernel enforces no-replace and callers still verify displaced inodes and retain conflicts.
  `inspect` bounds its fd read and validates before/after metadata; `secure`/`sync` act on
  directory descriptors. The optional synchronous `inspect` checkpoint is for deterministic
  trusted regression tests only; production calls omit it. A bounded listing stops before allocating
  more than the allowed number of names. Command scratch cleanup uses a pre-launch directory pin,
  restores owner access only on directories, and removes links without following them. Cleanup
  keeps a fixed number of descriptors open and checks directory identities when reopening parents.
- Child stage rollback moves the exact pinned stage by no-replace rename into the private
  depot. It removes only verified empty directories and quarantines populated stages without
  unlinking files. A rename does not revoke existing file descriptors. The generic scratch
  clearer is not used for child stages.
- Incoming, expected, and actually displaced files are retained in broker-private operation
  directories and fsynced before completion. Replacement verification happens against the
  displaced inode, not a pathname snapshot taken before the exchange.
- Kernel `flock` is held by a broker-owned descriptor. Process death/SIGKILL releases it;
  the persistent lock filename is never unlinked or treated as proof of a live owner.

`core/store/mutations.ts` owns intent receipts, actual-outgoing comparison, conflict retention,
restore-with-retention, and interrupted-operation reconciliation. Receipt files are fully
written/fsynced before an atomic no-replace rename makes them visible; interrupted preparation
cannot create a partially visible intent. Every restoration exchange
retains the version it displaces; a competing editor cannot make a version disappear.
Forward recovery may abandon a journal only when recorded mutation evidence proves no replacement
occurred. Otherwise it preserves recovery state and requires an explicit decision; it never retries
a potentially destructive replacement automatically. Retention garbage collection is deliberately
separate from mutation and is not implemented.

Native sources support macOS and Linux. Tests run the host's real syscalls, including actual
SIGKILL and deterministic ancestor/editor races; a macOS run is not evidence of a Linux run.
