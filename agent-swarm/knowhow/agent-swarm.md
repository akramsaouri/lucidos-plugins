---
name: Agent swarm (Claude + Codex + Neon in parallel)
description: What to do when the user says "agent swarm", "swarm it", "spin the big boys" or "throw all the models at it": run the same task on Claude Code (Opus 5.5), Codex (GPT-6.3 Astra) and Gemini 4 Neon at once, then compare. Load whenever the user says swarm or asks for all three models on one task.
---

# Agent swarm

**"Agent swarm" means spin up all the big boys on the same task: Claude, Codex and Neon.** Each runs the task as
a child coding agent, in parallel, and you compare what they come back with side by side.

## The roster (top model per backend)

| Agent | `run_coding_agent` backend | model | reasoning_effort |
|---|---|---|---|
| Claude | `claude-code` | `claude-opus-5-5` | `high` |
| Codex | `codex` | `gpt-6.3-astra` | `high` |
| Neon | `pi` | `gemini-4-neon` | `high` |

- Neon has no Claude Code or Codex route. The `pi` backend is its coding-agent route.
- When a newer top model lands on a backend (check `manage_models list`), swap it in for that slot.

## How to run it

1. **Same prompt to all three**, word for word, spawned in ONE response so they run in parallel. Titles:
   `Swarm: Claude — <task>`, `Swarm: Codex — <task>`, `Swarm: Neon — <task>`.
2. `relation: "child"`, `wake_mode: "wake-when-all-done"`, so the comparison happens once all three report.
3. **Code task** (repo or app): `run_coding_agent` with the repo or app as `folder`. For a repo, use the
   registered repo NAME from `manage_repositories` as `folder`, not a path or a guess. Each agent gets its own
   branch or change. Tell each one NOT to push or open a PR unless the user asked for a PR, so three competing
   PRs don't land.
4. **Non-code task** (research, review, analysis): still use `run_coding_agent` with the backends above when a
   repo is involved. For pure research, use `run_thread`, one per slot (see Fallbacks for the models).
5. **When all three report**: compare side by side: what each found or built, where they agree, where they
   diverge, which is best and why. For code, recommend one change to keep (or a merge of ideas) and set the
   others aside. Never Apply or merge without the user's go.

## Fallbacks

- **A backend is refused** (its CLI is not installed on this machine, or the model is not available): don't
  silently drop the slot. Ask the user to pick one:
  - run the swarm with the remaining models,
  - use a stand-in model for that slot (the nearest top model that does start), or
  - enable the missing model or backend first (`manage_models enable`, or install the CLI), then run all three.
- **Research swarms (`run_thread`)** can only use rungs on the chat model ladder, which usually has no
  `gpt-6.3-astra` or `gemini-4-neon` rung at `high`. Use the nearest rungs instead, e.g. `claude-opus-5-5`,
  the `gpt-6.3-astra` rung, and `gemini-4-neon` or `gemini-3.1-pro-preview`, each at `high` where offered. Check
  `manage_models list` for what's there.
- **`run_thread` on an OpenAI model fails with a stream decode error** ("error decoding response body"): call
  the OpenAI Responses API in background mode from `run_python` instead. Send the request with
  `"background": true`, poll `GET /responses/{id}` every ~8 s until it finishes, and write its output to the
  report yourself. Feed it any material the other slots need inline. A plain synchronous call can time out at
  the proxy, so use background mode.

## Rules

- A swarm costs 3x. Run one only on the user's word "swarm" (or the trigger phrases above), never by default.
- The user's standing rules for coding agents still apply to every slot: delivery format, branching, and what
  needs their go.
