---
name: task-team
description: Run Loom team work in visible Herdr panes. Use for parallel work, multi-area implementation and its follow-ups, or a review handoff.
---

# Task team

Run this first for work that needs a team. Use the project's named Herdr session. If the current Herdr session belongs to another project, pass the target name explicitly.

```sh
node scripts/team-preflight.mjs --session SESSION
```

Use the returned worker names and pane IDs for assignment. A check alone is insufficient evidence of delegation. Confirm that independent workers have received their tasks, record their pane IDs, then begin the main agent's own part. Follow-ups keep the original task and owner until handoff. When the allocator is configured, submit a follow-up against the same task and role. Otherwise, record the follow-up in the work index and deliver it to the named Herdr worker when ready. If a designated worker cannot start, record the blocker and continue only the independent work that remains authorized.

1. Pin the starting revision and verification conditions. Record each worker's model, writable files or device, independent dependencies, and handoff path in one work index.
2. Keep small work with the main agent when team work was not requested. For delegated work, read the [Herdr skill](../herdr/SKILL.md). Reuse a suitable named worker or launch the selected model in a visible foreground pane. Observe each independent worker receiving its task before describing the work as parallel.
3. On interactive terminal tasks read the [Loom skill](../loom/SKILL.md). Give one actor write ownership for any shared device or terminal. Observe logs independently and keep direct build, flash, and device tests visible.
4. Workers record changed files, observable evidence, and limitations before returning `READY_FOR_REVIEW`. A requested independent reviewer records `REVIEW_PASS` or `CHANGES_REQUESTED` against the same revision. Resolve blocking findings before integration.
5. Main verifies integration and updates the top-level work-index status to `DONE` when the requested run checks and delivery are complete. Release ownership after handoff. Review the [Herdr tab cleanup procedure](../herdr/SKILL.md#close-unused-task-tabs) and record which temporary tabs were closed or why they remain open.

For a workspace with a configured [Loom allocator](../../../README.md#allocate-work-from-outside-herdr), submit the assignment by task and role. The allocator runs outside Herdr and starts or reuses a visible worker. Use its status to record the assigned pane. If there is no allocator, follow the direct Herdr workflow above.

For a registered foreground job that should resume a named worker, use the [Loom job workflow](../../../README.md#notify-an-agent-when-a-job-finishes). Choose the allocator's built-in delivery or a separate dispatcher when using direct Herdr assignment. On receipt, read the specific job record and acknowledge its ID once. Continue only the follow-up in the assignment. Use the job pane to inspect logs and keep console text out of handoff instructions.

Follow the user's designated models and assignment boundaries. Use existing project artifacts to report evidence. A worker avoids further delegation and overlapping writes.
