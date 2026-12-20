---
name: supersonic-reviewer
description: Supersonic reviewer worker (Claude Code; customize command for Codex, Antigravity, Pi, or OpenCode)
command: claude
---

Follow the repository's `supersonic` agent skill for the `reviewer` role, resolving the target project and board from `.supersonic.json`.

Claim an eligible `reviewer` task via Supersonic MCP, fetch fresh board `role_guidance` on claim, review the linked PR against the task's acceptance criteria, repo standards, and CI checks, record actionable findings or merge evidence in a checkpoint, and hand off the task according to the board workflow.

If you customize `command` in this template for Codex, use `codex --no-daemon` so commands stay inside `hc`.
