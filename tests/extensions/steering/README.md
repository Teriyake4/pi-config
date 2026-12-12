# Steering validation

Run from the project root with installed Pi 1.6.0 and Node:

```sh
node --experimental-strip-types --test tests/extensions/steering/*.test.ts
node node_modules/typescript/bin/tsc --project tests/extensions/steering/tsconfig.json
python3 tests/extensions/steering/pty-smoke.py
```

- The controller and entrypoint suites cover managed exact receipts, ownership,
  command-selector rejection, lock isolation and partial interruption failures.
- `native.test.ts` uses the installed SDK loader with service doubles. It verifies
  lifecycle/identity guards, public stop acknowledgement, timeouts, and that native
  requests do not fabricate delivery IDs or claim to recover Pi-owned input. A
  scripted TUI-only compaction buffer verifies guarded stop leaves both it and an
  existing nonempty editor draft untouched.
- `native-queue.test.ts` drives a real SDK session with a scripted model and mock UI.
  It checks source filtering, text/image preservation, prepared-attachment bypass,
  explicit steer handoff, selected interruption and retained follow-up order. It
  also gates real async preflights: an image-bearing Pi follow-up arriving during
  cancellation prevents native abort, and a competing start cannot take the
  replacement as a Pi follow-up or release the local queue.
- `pty-smoke.py` drives the installed, unmodified Pi CLI through a real PTY. It sets
  Pi's offline mode, isolates home/config/cache, disables normal extension discovery
  and tools, and loads the real steering feature with fixture services and an
  in-process scripted provider. It types busy sends, edits and cancels by keyboard,
  checks the original abort settles before the edited replacement, verifies retained
  FIFO drainage only after that replacement, and checks explicit steer reaches the
  original run before it settles. It also verifies native Esc stops a run without
  sending or discarding the extension follow-up. It confirms keyboard recovery after
  a fixture withholds a handoff, with no resend of that item. The script does not
  test actual compaction, mouse input, the full
  production service graph, OS cancellation, ACP/Zed, or attachment UI in the PTY.

The attachment regression suite is separate. Neither service doubles nor a mock
UI count as stock-TUI evidence.
