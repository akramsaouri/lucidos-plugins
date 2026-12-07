---
name: Review Prep Rail, command-guard rules (no workspace paths, no sibling worktrees)
description: "What the Review prep rail's agents (the prep triggers, the pr-* and deep-review children, harness sub-agents) may and may not put in a shell command, so the command guard never raises an unanswerable SecretRead card. Load before spawning any review-prep child, when a review thread parked on a permission card naming a .lucidos or Application Support path, or when a deep review needs node_modules."
---

# Review prep rail: what a command may name

Part of `review-prep-rail` (the index). Binds every agent the rail starts: the trigger thread
for **Review prep - PRs** and **Own PR prep**, the pr-* child, the deep-review child, and the
sub-agents the `review-prep` harness spawns.

## Why

The command guard reads the command TEXT. A command that spells `.lucidos/`,
`~/Library/Application Support`, `com.lucidos.app` or an absolute workspace path is refused
as SecretRead. `grant_offer.withheld = secret-read`: **no grant can cover it**, and an
unattended run parks on a card nobody answers. Found 2026-12-07: thread 92373cbb ("PR 1315 deep
review") looped over the workspace's worktree directories, looking for a sibling worktree's
`node_modules`, and stalled. The findings-triage rail had the same failure and the same fix
(`deferred-findings-triage/briefs/fixer.md`, `unattended-permission-denials`).

## The rules

1. **Stay in your own cwd worktree.** You are already in it. Use relative paths. Never `cd`
   to a workspace or worktree path.
2. **Never list, scan, loop over or `git -C` any other worktree or checkout.** That means no
   `for`, `find`, `ls`, `du`, `git -C <dir>` or glob over a worktrees directory, sibling thread
   directories, `~/.superconductor/`, `.claude/worktrees/` or anything outside your cwd, for
   any reason (a `node_modules`, a lockfile, a cached build, "how did another run do it").
   Other worktrees are live sessions, and naming one puts a private-state path in the command.
3. **Never write an absolute workspace path anywhere in a command**: not as an argument, not
   as an `||` / `;` fallback, not in a comment, not in an `echo`. The guard reads all of it, so
   the whole command is refused. This includes "just in case" alternatives:
   `ls "$LUCIDOS_WORKSPACE/data/x" || ls ~/Library/Application\ Support/...` is refused
   because of the right-hand side.
4. **Workspace files: tools first.** Read with `read_file`, find with `glob_files` /
   `grep_files`, write with `write_file` or `lucidos data write`, all with **data-relative**
   paths (`artifacts/review-cockpit/findings/<slug>-<pr>-<sha7>.json`). Never `cat`,
   `python3 -c` or `ls` on a workspace file.
5. **Only if a shell path is unavoidable:** `$LUCIDOS_WORKSPACE/data/...` written exactly like
   that (unexpanded), with **nothing after it**: no `||`, no second spelling. If it fails,
   record an `observations` entry and move on. (Unverified: that the guard accepts a bare
   `$LUCIDOS_WORKSPACE`. The triage rail relies on it and has not yet reported a refusal.)
6. **Never expand a workspace path into a prompt either.** When you hand work to a child or a
   harness sub-agent, give it data-relative paths and paste the "Command-guard block" below.
   (The `echo $HOME` expansion in Step 0 is only for the `gh` config dir, which sits under
   the home directory and is not workspace state.)
7. **A refused command is not a puzzle.** If the guard refuses one for a path, do not retry
   it with another spelling. Drop that step, note it under `observations`, continue.

## Dependencies and the toolchain

A fresh worktree has no `node_modules`, and the engine can remove the link while you work.

- **Never go looking in another worktree for one** (rule 2).
- **Never `npm ci` in the worktree.** The path has a space, so the install fails.
- **Repos the workspace helper supports:** run it once, in your own worktree, as its own command:

  <copy>python3 $LUCIDOS_WORKSPACE/data/knowhow/scripts/findings_board.py link-deps</copy>

  It symlinks a `node_modules` that matches the worktree's lockfile and prints a short,
  relative result. It is idempotent, so run it again if `ts:check` says "cannot find
  module". (Written for the triage fixers. Unverified for review runs: this rail has not
  run it live.) It leaves tracked files alone, so it keeps the read-only invariant.
- **Any other repo, or if `link-deps` errors or isn't there:** do not improvise. Skip the
  toolchain checks and **review statically**. Say so in `observations` ("typecheck and tests
  not run: no node_modules in the worktree"), so "not run" never reads as "clean". The
  harness `toolchain` arg must state this: "no install here; run nothing that needs one".
- **Teardown:** drop the link with `unlink node_modules` **as its own command** (never `rm`,
  never chained: see the gotcha at the end of the index), after the findings write and emit
  have run as their own commands, and before the final `git reset --hard <pre-reset SHA>`.

## Command shapes the agent is told to use

```
git rev-parse HEAD
git fetch origin refs/pull/<n>/head
git reset --hard <head_sha>
git diff --stat origin/<base>...<head_sha>
git show <head_sha>:<repo-relative path>
GH_CONFIG_DIR=<absolute ~/.config/gh-style dir> gh api user --jq .login
python3 $LUCIDOS_WORKSPACE/data/knowhow/scripts/findings_board.py link-deps   # supported repos only
lucidos data write artifacts/review-cockpit/findings/<slug>-<pr>-<sha7>.json --from <tmp>
lucidos events emit ReviewFindingsProduced --summary "..." --payload '{...}'
unlink node_modules
git reset --hard <pre-reset SHA>
```

Each on its own line, run as its own command. `<tmp>` is a `/tmp` file the agent wrote with
its file-writing tool, or a pipe.

## Command-guard block (paste into every child prompt and into the harness `notes` arg)

> Command rules (the guard refuses violations and no grant fixes it, so you would stall):
> stay in your own worktree and use relative paths; never cd; never list, scan or run git -C
> on any other worktree or checkout, not even to find a node_modules; never write
> `.lucidos/`, `Application Support`, `com.lucidos.app` or an absolute workspace path in any
> command, including as an `||` fallback, comment or echo. Use read_file / glob_files /
> grep_files / write_file with data-relative paths for workspace files. No node_modules? Do
> not look elsewhere and do not npm ci: where the workspace helper supports the repo, run
> `python3 $LUCIDOS_WORKSPACE/data/knowhow/scripts/findings_board.py link-deps` once, else
> review statically and say which checks you could not run. If a command is refused, drop
> that step and note it; never retry with another spelling.

## What the scripts print

`detect.py`, `queue.py`, `mine.py`, `own_prep.py`, `auto_conflicts.py` and the two on-demand
`run.py` scripts resolve the workspace through `lucidos data path` / `$LUCIDOS_WORKSPACE`
internally and print only relative artifact names, repo names and PR numbers. Checked
2026-12-07: the one leak was error text, where `own_prep.py`, `auto_conflicts.py` and the
avatar read in `mine.py` printed the raw exception, and a `FileNotFoundError` or
`PermissionError` carries the absolute path. They now print the exception class only. Keep it
that way: never print an absolute workspace path to a thread an agent reads.
