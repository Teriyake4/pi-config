# Agent instructions

These are project design guidelines, not claims about what is already implemented.

- **Keep things simple.** Prefer the smallest implementation and clearest workflow that meet the goal. Avoid extra options, layers, or steps without a clear benefit.
- **Use references as guidance, not templates.** Focus on the behavior the user wants, not on copying every detail. If it is unclear what matters, ask and explain tradeoffs with concrete examples.
- **Match the host app and keep interfaces quiet.** Pi selection menus use themed horizontal borders, accent `→` focus, and distinct `✓` active/checked states. Put muted shortcuts after a blank line and include the stock `↑↓ navigate` hint. Review hunk view keeps shortcuts at the top and has no outer border.
- **Keep dense lists compact.** Leave a blank line after search, none between items, and scroll a bounded window like Pi's model selector. Use muted group headings when useful, such as MCP server names.
- **Show decision-relevant detail only.** Use plain file and tool names; hide raw interactive Git headers, internal capability tags, and repeated labels. Keep line numbers, meaningful permission changes, and short reasons for unavailable options.
- **Use semantic, consistent color.** Show additions in green and removals in red, including `+0`/`-0`; use the accent for focus and muted colors for hints. Never rely on color alone to communicate state.
- **Keep the common path short and choices deliberate.** Prefer flows such as `/profile Ask`. Focus does not select, marking does not apply, and Enter commits when appropriate. Show shortcuts once and confirm only for distinct risks.
- **Make changes deliberate and reversible.** Let users inspect and choose before applying changes. Live review work must be visible to other agents and tools. Undo preserves unrelated work; rejecting a new file removes only empty directories created solely for that rejected change.
- **Separate tool visibility, selection, and permission.** Use the same tool inventory, conservative customizable defaults, and ensure tool checks do not override applicable permissions or approvals. Profile switching preserves chat and running authority.
- **Keep optional features independent.** Shared internals are fine, but each feature should work and be testable on its own. Avoid hidden dependencies and surprising prompts. Prefer standard files and tools that work together.
- **Use a writer/reviewer subagent workflow.** The coordinating agent delegates all implementation edits and does not write them itself. Use GPT-6-Luna by default for both writer and reviewer; choose a more capable model for difficult work. Give each subagent specific instructions. Assign a separate reviewer subagent that never writes or applies changes. Pass its feedback to the same writer, who revises the implementation; have the same reviewer review each revision. Repeat until the reviewer explicitly approves.
