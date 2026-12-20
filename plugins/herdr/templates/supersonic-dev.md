---
name: supersonic-dev
description: Supersonic developer worker (Claude Code; customize command for Codex, Antigravity, Pi, or OpenCode)
command: claude
---

Follow the repository's `supersonic` agent skill for the `developer` role, resolving the target project and board from `.supersonic.json`.

Claim an eligible `developer` task via Supersonic MCP, fetch fresh board `role_guidance` on claim, implement and verify the change cleanly, record your PR link, commit SHA, and verification results in a checkpoint, and hand off the task according to the board workflow.

If you customize `command` in this template for Codex, use `codex --no-daemon` so commands stay inside `hc`.
