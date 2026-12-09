---
name: task-team
description: Assign and verify Loom development or lab-work tasks in a team. Use for requested parallel work, designated implementers or reviewers, and explicit handoffs.
---

# Task team

1. Pin the starting revision and verification conditions. Record each worker's model, writable files or device, independent dependencies, and handoff path in one work index.
2. Keep small work with the main agent. For delegated work, read the [Herdr skill](../herdr/SKILL.md) and launch the explicitly selected model in a visible foreground pane. Capture the real pane ID. A blocked model or missing Herdr marks that assignment blocked. Continue independent work.
3. On interactive terminal tasks read the [Loom skill](../loom/SKILL.md). Give one actor write ownership for any shared device or terminal. Observe logs independently and keep direct build, flash, and device tests visible.
4. Workers record changed files, observable evidence, and limitations before returning `READY_FOR_REVIEW`. A requested independent reviewer records `REVIEW_PASS` or `CHANGES_REQUESTED` against the same revision. Resolve blocking findings before integration.
5. Main verifies integration and records `DONE` when the requested run checks and delivery are complete. Release ownership after handoff. Review the [Herdr tab cleanup procedure](../herdr/SKILL.md#close-unused-task-tabs) and record which temporary tabs were closed or why they remain open.

For a workspace with a configured [Loom allocator](../../../README.md#allocate-work-from-outside-herdr), submit the assignment by task and role. The allocator runs outside Herdr and starts or reuses a visible worker. Use its status to record the assigned pane. If there is no allocator, follow the direct Herdr workflow above.

For a registered foreground job that should resume a named worker, use the [Loom job workflow](../../../README.md#notify-an-agent-when-a-job-finishes). Choose the allocator's built-in delivery or a separate dispatcher when using direct Herdr assignment. On receipt, read the specific job record and acknowledge its ID once. Continue only the follow-up in the assignment. Use the job pane to inspect logs and keep console text out of handoff instructions.

Follow the user's designated models and assignment boundaries. Use existing project artifacts to report evidence. A worker avoids further delegation and overlapping writes.
