# Native Pi live hunk review

**Scope:** Edit-review in ordinary Pi's terminal UI, including standalone `edit-review`. This is a follow-up to [the native Pi/ACP spec](pi-native-acp-spec.md) and supersedes its older review behavior for this scope only. This is a target spec, not a claim about current implementation. Existing staged sessions and ACP keep their current behavior. No changes to the Git index, a shared cross-session review queue, a new sandbox runtime, or stock Zed's UI are part of this spec.

## Live edits are the default

The real project is the source of truth. Review records how to undo agent changes; it does not hold them back. A program, editor, or agent that reads the real project sees completed changes without waiting for Keep. File tools update the real file before returning. Bash may use a private working view during one invocation; its eligible changes reach the real project before Pi returns the command result. In-progress Bash changes need not be visible outside the command. Track changes by their actual owner and scope, never by attributing a whole-project diff to an agent. User edits that the agent did not make do not become proposals.

## Menus and diff view

- Bare `/review`: **Review Changes** first and focused by default, then **Keep All**, **Reject All**, and one row per changed path. Show plain project-relative paths and green `+N` / red `-N` counts. Only show extra root or source information when needed to tell entries apart.
- Selecting a file (or `/review <path>`): **Review** first and focused by default, followed by **Keep** and **Reject**. Back and Escape navigate without changing the project. Opening a menu or diff never changes a decision.
- **Review Changes** opens a full-screen, unified diff grouped by file. **Review** opens the same view scoped to that file. Show all pending hunks in the scrollable diff. Put each hunk's green addition count and red removal count above its snippet, separate successive hunks within a file with a divider, and show one plain **Keep / Reject / Edit / Enter** legend in the header. Use a text gutter and a few unchanged context lines; there is no need to show whole files or Git plumbing IDs.
- For live diff lines in Pi, use terminal green for additions and terminal red for removals, regardless of the Pi theme. Leave controls and checkboxes plain. Within paired changed lines, emphasize changed words or spans without changing their sign color, where the comparison is reliable. Use full-line colors when pairing would be misleading or too costly. Keep the diff legible without color. Context is not part of the selected replacement.
- The diff is read-only in Pi. Each live row has one checkbox: `[ ]` undecided, `[K]` Keep, or `[R]` Reject. `y`/`d` sets the focused mark; repeating the same key clears it. Mark multiple rows and press Enter to apply them all to the displayed snapshot. Enter with no marks is a no-op. Closing, refreshing, a stale snapshot, and opening the snippet editor discard marks. A file heading targets the whole change: a whole-file mark replaces hunk marks and a hunk mark replaces any whole-file mark. After a decision, refresh the view and advance to the next pending live hunk if one remains. Binary, rename, and other non-text changes remain whole-change decisions without a snippet editor. A text addition or deletion may be represented by one whole-file hunk.

## Keep, Reject, and Undo

| Action | Live file | Review state |
| --- | --- | --- |
| Keep | Leave the current bytes in place. | Mark the selected change decided. |
| Reject | Restore the selected change's pre-agent content. Preserve disjoint later edits. | Mark the selected change decided. |
| Undo Keep | Do not write the file. | Make the same change pending again. |
| Undo Reject | Restore the rejected proposed content, including an edit made in Vim. | Make the restored change pending again. |

- Enter applies all marked live hunks and whole changes, including mixed Keep/Reject, in one decision with **no secondary confirmation**. File-menu and bulk Keep/Reject remain explicit decisions when chosen. Existing explicit command aliases, including `/review accept`, use the same semantics. Keep All and Reject All cover all eligible changes within the displayed scope, never unrelated files. Give a short completion or conflict message rather than opening another selector.
- `/review undo` reverses the most recent review decision, not the most recent agent write. An Enter batch, **Keep All**, or **Reject All** is one undo step. Separate decisions are undone in reverse order. Pending edits not covered by the decision remain pending.
- Decisions and undo must revalidate the displayed scope, ownership, checkout, and expected content before acting. If a later save overlaps or a change cannot be safely mapped, refuse that operation and explain why; do not overwrite the save or silently act on a different hunk. Preflight a batch before starting it. Journal mutations and retain explicit recovery for interruptions or partial failures; do not promise that distinct filesystem exchanges happen atomically. Recovery is separate from ordinary review actions.

## Edit a hunk in Vim

**Edit** opens only the hunk's proposed replacement text in a writable temporary Vim buffer. It does not open a whole live file, include patch markers, or make surrounding context editable. An entirely removed snippet starts with an empty replacement. A normal save and exit (such as `:wq`) applies the saved snippet through the journaled file writer, refreshes the diff, and leaves it pending. Quitting without saving makes no change. An unchanged saved snippet is a no-op. Explain how to exit without saving before opening the editor.

Preserve bytes outside the selected replacement, the file's mode, other pending changes, and the original rejected baseline. For example, if the original was `timeout = 10`, the agent wrote `20`, and the Vim edit made it `30`, Reject restores `10` and Undo Reject restores `30`. Revalidate against live contents after Vim exits; if stale, do not apply the snippet and do not lose the user's edited text. Do not launch Vim on the real checkout or load modelines, workspace configuration, or plugins from the file being reviewed.

## File and directory ownership

File tools can create missing parent directories. Bash changes may include new directories. Track each directory actually created by the agent, including nested parents. On Reject, remove those directories from the inside out only if they are still the owned identities, empty, and not needed by another kept or pending file. Leave existing directories, directories replaced by another process, and directories with user or other-agent content alone. Journal directory creation and cleanup alongside file changes. Undo Reject recreates a removed parent as needed to restore the file, after verifying it can do so safely. Reject never recursively deletes a directory to make room for a rollback.

## Bash in edit-review-only sessions

- Ordinary commands run without a user approval popup when the optional `sandbox` extension is absent. This is not a grant to escape the sandbox. Retain policy checks, OS isolation, protected paths, network off for this scope, and fail-closed behavior if the backend cannot start or cannot establish safe completion. Do not change the optional extension's approval UI or broaden authority in ACP or staged sessions.
- Give Bash a writable private view of current permitted project files while it runs. Project-relative commands such as `mkdir -p foo`, builds, and tests should work normally inside that view without rewriting them to target `TMPDIR`. Do not give the shell direct write access to the real checkout. The private view is for execution, not a draft waiting for review.
- Capture the command's own delta, recheck policy and the real destinations, then journal and apply eligible changes before returning the result. The rest of the project, including user edits made during the run, is not part of that delta. A detected overlap fails safely rather than becoming last-write-wins. Use a verified completed invocation, not just an exit message, as the boundary.
- A normally completed command can produce eligible changes even with a nonzero exit status. Return that status while making the changes live and reviewable. If the command is canceled, times out, fails to start, or cannot be confirmed to have stopped, do not promote its private output. Unsupported or unsafe project changes must fail explicitly rather than be passed through.
- Exclude new Git-ignored artifacts from the live transfer and from `/review`; ordinary changes to already-tracked source files remain eligible. In a non-Git folder, do not guess which outputs are generated. Keep protected files and Git metadata out of transfer. This spec does not require private ignored build output to persist across invocations, or add network access, persistent grants, or an unsandboxed fallback.

## Acceptance checks

1. In stock Pi with only `edit-review` loaded, write a file and run a Bash command that creates a source file under a new directory. A separate reader of the real project can see both files before any review decision. Bash needs no approval popup. A normally completed failing test still leaves its eligible source edit pending; a canceled command and a Git-ignored cache do not reach the live checkout.
2. Drive the review menus by keyboard in a real terminal. Default actions are the preview choices, paths stay relative, colors apply to the actual hunk lines, and one action legend serves the whole view while dividers separate adjacent hunks within each file. Test that marking and bare Enter do not change proposals, closing discards marks, Enter applies only marked rows together, and undo reverses the entire batch.
3. Edit a hunk in real Vim. Save changes only to the snippet, confirm they are live and pending, then Reject back to original text and Undo back to the edited text. Quit without saving and test an overlapping save while Vim is open.
4. Reject the sole file in an agent-created directory, and verify cleanup and Undo, including nested parents. Repeat with an existing directory, another kept file, and a later external file; none of those directories may be removed.
5. Exercise concurrent user saves, stale views, interrupted journals, and unsupported command output against the real broker. Verify unrelated files, protected inputs, Git's index, and staged/ACP behavior are unchanged. Distinguish offline command-backend fixtures from verification with a real OS sandbox.
