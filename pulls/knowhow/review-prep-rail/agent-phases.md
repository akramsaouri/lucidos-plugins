---
name: Review Prep Rail — deep review in Agent phases
description: How the deep-review child runs the multi-agent review with plain Agent subagents (Scope, Find, Verify, Sweep, Synthesize), since the Workflow tool is not available inside a Lucidos coding-agent session. Part of review-prep-rail.
---

# Deep review in Agent phases

Part of `review-prep-rail`. This replaces the `Workflow({name:"review-prep"})` call.

## Why not the Workflow tool

Every Lucidos-spawned Claude Code session lacks `Workflow`: a plain `claude -p` on this Mac
has it, the engine's session never does, and no setting in `~/.claude` or the trigger
changes that. Every deep review from late Nov to 2026-12-07 logged "Workflow tool
unavailable" and fell back to 4 Explore finders with the parent verifying inline.
The `Agent` tool is available, so the harness's phases run as ordinary subagents, the same
way user-acquisition's `pre-pr-code-review` skill does. `scripts/pulls/harness/review-prep.js`
ships as the reference for the phase prompts and return schemas; **do not call
`Workflow`**, and do not wait on it.

## Rules for every subagent

- Spawn with the `Agent` tool, `subagent_type: "Explore"` for finders and verifiers
  (read-only by construction). Several in ONE message so they run in parallel.
- Every subagent prompt carries: the PR identity line, `spec` (`origin/<base>...<head_sha>`),
  the repo notes, the **Command-guard block** (`review-prep-rail/command-guard`) verbatim,
  and "read-only: no edits, no git checkout, no commits, no gh writes".
- Every subagent **returns only a fenced JSON block**, no prose. The parent's context is
  the budget: a chatty subagent return is what killed earlier runs.
- After each phase the parent appends the returned rows to one scratch file
  (`/tmp/review-<slug>-<pr>-<sha7>.json`, written with the Write tool, never a shell
  redirect). If the session dies, the trigger thread builds the artifact from it.
- A subagent that errors or returns no valid JSON is a **coverage gap**: record
  `"<phase>:<key> died: <reason>"` in `observations`. Never read silence as clean.

## Phase 1: Scope (parent, no subagent)

`git diff --stat origin/<base>...<head_sha>` and `--name-only`. Check file count and +/-
against the payload's `files_changed` / `additions` / `deletions`; on a mismatch stop and
fix the base before spending agents. Group the files into 3-6 areas by directory/feature.

## Phase 2: Find (parallel, 5-8 agents)

One agent per angle, each with at most ~4 questions (split anything larger):

| Key | Angle |
|---|---|
| `correctness:<area>` | one per area: logic, edge cases, null/empty, async ordering, error paths |
| `regression` | for each changed function, compare `git show origin/<base>:<path>` with the head: which caller or behaviour changes silently |
| `claims` | the PR title/body vs the code: everything it says it does, does it; anything it does that it doesn't say |
| `data-security` | migrations, RLS/policies, auth, secrets, input trust, PII in logs |
| `tests` | do the tests exercise the change; tests that pass for the wrong reason |
| `cleanup` | convention, duplication, dead code, comment bloat (expect `nit`) |

Return rows: `{key, file, line, category, severity, summary, failure_scenario, evidence}`,
`file` repo-relative, `evidence` = quoted source lines. Cap 10 rows per finder, most severe first.

## Phase 3: Verify (parallel, adversarial)

Dedupe by `(file, line)`. One verifier per distinct location; above ~24 locations, batch
2-4 nearby locations per verifier (same file) so the count stays under ~24 agents. The
verifier's job is to **refute**: read the real code (not only the diff), callers, the base
version, and tests. Return per row:
`{file, line, verdict: CONFIRMED|PLAUSIBLE|REFUTED, severity, pre_existing, evidence}`.
`REFUTED` must quote the counter-evidence. `pre_existing` only after reading
`origin/<base>:<path>`; else omit it. The verifier may lower severity, never invent a new
finding (new problems go to `observations`).

## Phase 4: Sweep (parent, then one critic)

1. Parent runs the toolchain that works here (typecheck, lint, the affected tests). No
   `node_modules`: `link-deps` helper for przone-app, else say so in `observations`.
   A failure the base doesn't have becomes a finding (verify it in a quick Phase 3 pass).
2. One `critic` agent gets the file list plus the kept findings' `file:line` + summary
   (not evidence) and answers: which changed files or risky paths got no finding and no
   look? It returns gaps; send up to 3 targeted finders at them, then verify their rows.

## Phase 5: Synthesize (parent)

Fold the verified rows into `review-cockpit/findings/v2` (see `review-prep-rail`
§ Output contract). Set `run.generator: "claude-code review-prep (agent-phases)"`,
`run.source: "agent-phases"`, `run.agents` = subagents actually spawned,
`run.claude_code_version`, `run.elapsed_min`. Mark the ~15 most useful as `reported: true`
(display slice only; harvest everything). Refuted rows go to `refuted[]` with evidence.

## Budget

A ~40-file PR: ~6 finders + ≤24 verifiers + critic + up to 3 gap finders ≈ 30-35 agents,
30-45 minutes. If the parent's context is getting tight, write the scratch file, then
synthesize from it rather than from memory.
