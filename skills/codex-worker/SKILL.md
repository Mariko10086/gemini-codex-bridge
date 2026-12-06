---
name: codex-worker
description: Delegate focused coding, debugging, or code-review tasks to your local official Codex CLI via the codex-worker MCP server, attach to or fork existing/newly switched Codex sessions by project cwd, inspect progress, and continue multi-turn sessions without copy-pasting.
---

# Codex CLI Worker (Antigravity ↔ Codex)

Use the `codex-worker` MCP tools to collaborate with your local official **Codex CLI** (`codex exec` / `codex exec resume` / `codex exec fork`) on the same repository without manually copying prompts or replies back and forth.

## Connecting to an Existing or Switched Codex Session

1. **Discover sessions for the current project (`codex_sessions`)**
   - Call `codex_sessions({ cwd: "<project_root>" })` to list existing Codex CLI sessions for this workspace sorted by most recently updated (`thread_id`, `title`, `updated_at`).
   - Always call `codex_sessions({ cwd })` again if the user says they switched to a new Codex session (`/new`) or resumed another session in Codex CLI.

2. **Continue an existing session (`codex_resume`)**
   - Preferred: pass the exact `thread_id` returned by `codex_sessions` (`codex_resume({ thread_id, cwd, prompt })`).
   - Shortcut when there is only one active thread in the project or after switching to a new session: pass `use_last: true` (`codex_resume({ use_last: true, cwd, prompt })`), which runs official `codex exec resume --last` and returns the resolved `thread_id` for subsequent turns.

3. **Handling active writer lock (`already has an active writer`) with `codex_fork`**
   - If the user still has that Codex session open in a terminal/Desktop window, `codex_resume` will fail with a write-lock conflict (`already has an active writer`).
   - Use **`codex_fork({ thread_id, cwd, prompt, sandbox })`** (official `codex exec fork`) to branch off the full conversation context onto a fresh `thread_id` **without closing the user's open Codex window**, or ask the user to close that Codex window first if they explicitly want writes appended to the original thread.

## Starting a Fresh Task (`codex_run`)

1. **Choose the right sandbox & isolation**
   - Code review, debugging analysis, architecture Q&A → `sandbox: "read-only"` (default).
   - Writing code, fixing bugs, running tests within the repo → `sandbox: "workspace-write"` (add `add_dirs: ["D:/extra-data"]` if Codex only needs write access to an extra directory outside `cwd`).
   - Windows tasks that must invoke `wsl.exe`, start local GPU/network services, or write across drives → explicitly pass `sandbox: "danger-full-access"` (only when the user asks for such execution and `CODEX_MCP_ALLOW_FULL_ACCESS=true` is enabled in `mcp_config.json`; never use it for ordinary read-only or repo-only edits).
   - If Antigravity and Codex will edit files in the same repo at the same time, pass `worktree: true` so Codex works in an isolated Git worktree.

2. **Handle long-running tasks without timing out**
   - Keep `wait_seconds` between `20` and `40` (max `45`).
   - If `status` is `"running"`, call `codex_wait({ job_id, timeout_seconds: 30 })` until `status` becomes `"completed"` or `"failed"`.
   - Use `codex_status({ job_id })` for a non-blocking peek at recent events.
   - Single-concurrency guardrail (`max_concurrency = 1`) is active by default: wait for or cancel (`codex_cancel`) the active job before launching a second one.

3. **Review before accepting edits**
   - After Codex completes a `workspace-write` task, inspect `last_message` and verify actual workspace changes (`git diff` / tests) before concluding or merging a worktree.

4. **Troubleshooting (`codex_doctor`)**
   - Run `codex_doctor` once if Codex fails to start; it verifies the native `codex.exe` path and version without reading any credential files.
