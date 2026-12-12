# Steering in native Pi

On verified stock Pi **1.6.0**, Enter during generation adds a follow-up to the
**Steering** widget above the root composer. Press **Alt+J** (Option+J with Meta
configured), or click the widget in a mouse-enabled Pi terminal, to select an item:

- **Edit text** opens a separate editor and keeps the item's images. **Cancel item**
  removes only that unsent item. Neither changes the root draft.
- **Steer at next boundary** hands the selected item to Pi with `deliverAs: "steer"`.
  An active run is required. Pi determines when its next safe boundary occurs.
- **Interrupt and send** waits for the root runner to acknowledge stopping and
  checks idle status and Pi's public pending-message indicator. The root adapter
  checks again immediately before invoking Pi abort, after async cancellation.
  That guard also requires the same observed active root turn: it refuses during
  compaction or after turn end, even when Pi's pending count excludes TUI-buffered
  text. After any observed compaction or tree navigation attempt, selected abort stays disabled for the
  rest of the session: a failed flush can leave hidden text queued even during
  a later run. If the guard permits and Pi confirms stop, steering hands off
  only the selected item. The remaining items stay editable and resume FIFO
  draining after the replacement settles. If already idle, no abort is necessary.
  If Pi reports pending messages, use Pi's controls first.

A successful handoff says **delivery unconfirmed**: `sendUserMessage` does not return
an input ID, preflight result, or delivery receipt. Explicit steer hands the item off immediately. A start-only request keeps a local
draft until its run start is observed. Editing or cancelling that draft does not
retract the attempted request. This queue is session-local and in memory.

`/steer <text>`, `/follow-up <text>` and `/interrupt` work on the current runtime's
agent. They are direct actions, not operations on the widget. They do not accept agent
selectors. Esc remains Pi's native interrupt key. An aborted run does not automatically
send more extension follow-ups; they remain in the widget. Select an item to send it
explicitly, or let the next non-aborted run settle. Previously applied edits are not
rewound.

## Ownership and integration

- Only the verified interactive busy Enter path is intercepted: SDK input source
  `interactive` with `streamingBehavior: "steer"`. Idle input, Alt+Enter, RPC and
  extension-originated input, slash commands/templates, shell syntax and prepared
  attachment markers are not rerouted. Pi retains its own queues and compaction
  handling. This extension does not read or clear private Pi queues.
- Load steering before context attachments so eligible inputs are captured *before*
  preparation. Replays run through the normal input hooks with source `extension`
  and template expansion disabled; attachment authorization and expansion remain
  with the attachment extension. Nothing renders or stores attachment bodies in this
  queue. Draft references managed globally by the attachment composer are resolved on
  actual dispatch, not reserved for an item at capture time.
- The idle handoff (automatic follow-up or selected replacement) omits `deliverAs`.
  Pi 1.6.0 then rejects if another run is streaming at its post-input-hook check,
  rather than attaching the replacement to that run. `isIdle()` is not a start
  reservation. The public send returns no definitive success or failure, so the
  queue removes the requested version only after observing `agent_start` in its
  dispatch scope and drains only on that scope's `agent_settled`, not `agent_end`.
  If a hook rejects or defers the request outside that scope, selected and retained
  drafts stay editable, and the queue will not retry or advance on unrelated
  settlement. While idle with no reported native pending messages, open Alt+J and
  choose **Resume untouched follow-ups…**. Confirming resumes only other items. Any
  local copy of the ambiguous request stays editable or removable but is excluded
  from all queue sends. Recovery does not determine whether Pi accepted the request
  and cannot retract it.
- Focused child chat must bind its own composer to the exact authorized runner and
  keep that child's queue separate from the root and siblings. Reuse the existing
  `SteeringActions`/`createSteeringController` for ownership, per-agent locking,
  cancellation and receipts, or the equivalent shared runner ports. Do not wrap
  those actions in a second input lock. Only report exact delivery where the runner
  emits ID-bearing events. The controller's legacy interrupt clears and saves the
  target runner's unsent inputs; a focused child implementing *selected* replacement
  should hold other items **before** runner dispatch. The root widget is not a child
  focus adapter. No ACP or Zed queue capabilities are advertised here.

See `tests/extensions/steering/README.md` for the offline SDK and stock-terminal checks.
