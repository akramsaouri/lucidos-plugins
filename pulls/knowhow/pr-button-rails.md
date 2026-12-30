---
name: PR button rails — the prepare/spawn split
description: "How the Pulls buttons that start a coding agent (Resolve conflicts, Ask / Discuss) spawn one via run.py --prepare and run_coding_agent, why they are intent triggers, plus Open PR, Refresh, Prep and in-app Merge. Load when a Pulls button does nothing, a rail says \"spawn failed\", editing those scripts, adding an agent button, or before turning on in_app_merge."
---

# PR button rails — the prepare/spawn split

An iframe cannot run `git` or reach the OS, so every Pulls button that needs either emits
an event and a trigger does the work natively.

| Button | Event | Trigger | Does |
|---|---|---|---|
| Resolve conflicts | `PrConflictResolutionRequested` | Resolve PR conflicts on demand (intent) | `resolve-pr-conflicts/scripts/run.py --prepare`, then a coding agent |
| Ask / Discuss | — | none (trigger deleted 2026-11-25) | app calls `lucidos.ui.startThread({prompt, coding_agent:'claude-code', folder})` directly; the user presses Send |
| Prep / Re-prep | `ReviewPrepManualRequested` | Prep a PR for review on demand (script) | emits `ReviewPrepRequested` (see `review-prep-rail`) |
| Refresh | `PrStatusRefreshRequested` | Refresh PR status on demand (script) | runs `mine.py` and `queue.py` |
| Open PR (every GitHub link) | `PrOpenRequested` | Open PR in browser (script) | opens the URL natively, in the config's browser |
| Merge | — | none | calls GitHub through a proxy (last section) |

The app offers Prep and Resolve only on repos the Pulls config lists (and Prep only where
the group's `prep` is on), and hides a button when no unpaused trigger answers its event,
so it never offers what a rail will refuse or emits into nothing. An **Address comments**
button exists in the app for a comment-addressing rail that does **not** ship with Pulls:
it appears only if such a rail is installed and answers `PrCommentResolutionRequested`.

`triggers/resolve-pr-conflicts/` has no trigger.toml of its own and is still live: the
Resolve trigger runs its `run.py`, the stranded-worktree check runs its
`check_worktree.py`, and the Ask script imports `REPOS` and `engine_spawn_flags()` from its
`run.py` by path. Don't delete it as an orphan.

## Why these are intent triggers, not script triggers

A script trigger runs with no thread of its own, and a subprocess with no thread behind it
cannot create a top-level thread:

> HTTP 403: This request comes from a Lucidos subprocess with no thread of its own, so
> creating a top-thread has no subtree to stay inside.

So `lucidos spawn-thread --relation top` fails from a script trigger while the rest of the
script works perfectly, and the app's card sits on "starting" until its lock expires.
**Do not fix that by passing `--mode human`**: it would stamp an agent's spawn as the user
pressing the button, which makes the event log lie about who did what. A *thread* does the
spawning, with its own authorized tool.

## The split

Each script has two modes. **`--prepare`** does everything except spawn:

- validates the payload (refs, sha shape, url ownership, fork check);
- resolves the repo against `REPOS` in `resolve-pr-conflicts/scripts/run.py`, which reads
  the Pulls config: the registered repository, the login and gh config dir, the conflict
  style, the local path;
- re-reads live state and refuses on a moved head or an in-flight duplicate;
- builds the full coding-agent prompt;
- prints ONE JSON object and exits 0:

```json
{
  "action": "spawn",
  "repo": "storefront",
  "title": "Resolve conflicts: storefront#852",
  "prompt": "…the whole prompt…",
  "started_event": "PrConflictResolutionStarted",
  "started_payload": { "…minus thread_id…" }
}
```

`"action": "noop"` with a `reason` (nothing to do, or already running) and a non-zero exit
with the reason on stderr are both successful outcomes that spawn nothing.

**No flag** spawns through the CLI itself. That is for running a rail by hand from a chat
thread, which has a thread and passes the gate: the debugging path, not production.

## What the intent thread does

1. Run the script with `--prepare`, passing the event payload as `TRIGGER_EVENT_PAYLOAD`
   and the type as `TRIGGER_EVENT_TYPE`.
2. On `noop` or a non-zero exit: report and stop. No spawn, no Started event.
3. On `spawn`: `run_coding_agent` with `folder` = the JSON's `repo`, `prompt`, `title`, and
   `relation: "top"` (the trigger's job ends once the agent runs; it must not wait 40
   minutes).
4. Emit `started_event` with `started_payload` plus `thread_id`. **Not optional**: the app
   holds the button on the Started event and releases it on Finished. Skipping it leaves
   the button live while an agent works, which is how two agents end up on one branch.

Use `run_coding_agent`, not the unflagged script from `run_bash`: the gate's exact
condition is engine-internal and has changed without warning.

## Resolve conflicts

The resolver detaches at the PR head (it never checks the branch name out, since the branch
may be checked out in a live worktree), integrates the base, verifies, and pushes with
`HEAD:refs/heads/<branch>`. A fork head is refused: there are no push rights on someone
else's branch.

**`conflict_style` is per repo, in the config, and cannot be inferred:**

- `rebase` (default): `git rebase origin/<base>`, then
  `git push --force-with-lease=refs/heads/<branch>:<sha7>`. The lease pinned to the head the
  rail saw refuses the push if anyone pushed meanwhile; never retry with `--force`.
- `merge`: `git merge origin/<base>` and a plain fast-forward push. Use it on a repo whose
  tracked `.claude/settings.json` denies `Bash(git push --force*)`: that prefix also matches
  `--force-with-lease`, deny beats allow, and a rebased branch could never be published.

**The stop rule is the point.** The agent settles only what is mechanically unambiguous
(both sides moved, import lists diverged, a rename collided with an edit). A hunk that
encodes a product decision is reported, not guessed, and the run aborts the rebase or merge.

**Dedup:** one resolver per `(repo, pr, head sha)`, for 90 minutes. A second click is a
no-op with a reason; a new head is a new request. `auto_conflicts.py` emits the same request
after a status sweep for repos with `auto_resolve_conflicts`, at most 3 times a day per PR
and never twice for one head.

### A force-push strands every other checkout of the branch (rebase style)

After a rebase-style resolution, any other worktree of that branch points at commits that no
longer exist upstream, and `git status` there reads exactly like genuine unpushed work.
Committing and pushing from it would force the old history back over the agent's work.

On `PrConflictResolutionFinished`, **Check stranded worktree after rebase** runs
`check_worktree.py`: it finds worktrees holding the branch (`git worktree list --porcelain`,
so any tool's worktrees), fetches in the main clone only, and compares with
`git cherry` (patch id, so a rebased commit still matches). A `+` commit whose subject
exists upstream is the resolved copy; one with no namesake is real local work. It emits
`PrWorktreeStrandVerified` with a verdict the card shows: `gone` / `synced` (nothing),
`dirty` and `unique` (do not reset), `safe` (offers a reset command to **copy**; the app
never runs it).

## Ask / Discuss

**Since Pulls 0.5.0 this is no longer a rail.** The "Ask about a PR on demand" trigger is
gone: the app opens a new thread itself with `lucidos.ui.startThread`, aimed at Claude Code
on the PR's registered repo, with the composed prompt prefilled. Apps can't auto-submit, so
the user presses Send. `ReviewQuestionAsked` / `ReviewQuestionThreadStarted` are no longer
emitted, and the plugin no longer ships the trigger or its script. The notes below describe
the old rail, for anyone reading an older workspace.

The app composes the prompt (the anchor is the finding, map section or PR the user pointed
at, already loaded in the app) and sends it with `repo` (owner/name), `number`, `sha7`,
`anchor` and a `client_ref`. The script owns the two things the app can't know: which
registered repository the session runs in and which identity sees the owner, both from the
config, never from the payload. An unlisted repo falls back to the payload's `folder` only
if it names a registered repository. `ReviewQuestionThreadStarted` echoes `client_ref`, so
only the tab that asked opens the new thread.

The session reads at the head with `git show <sha>:<path>` and detaches only to run
something. It is read-only by instruction: never comment, review or push.

## Diagnosing "the button does nothing"

1. `lucidos events query --type <Requested event> --limit 1`. No row: the app never emitted
   (a UI bug, or the button was hidden because no trigger answers it).
2. `lucidos events query --type TriggerExecuted` for the same minute. `failed` within seconds
   is a crash at startup; `ok` with no agent thread means the script chose `noop`.
3. The script's stderr carries a full sentence for every refusal; read it in the trigger
   thread or the engine log (`grep`, never `cat`: it is large).
4. Run the script by hand with `--prepare` and the real payload. It is side-effect-free.

## Adding a button that starts an agent

Emit a Requested event from the app, write a script with a `--prepare` mode returning the
JSON above, and ship an **intent** trigger on that event. Resolve repos through
`pulls_config` (or the resolver's `REPOS`), never a second table.

## In-app Merge

Merge is the one write that isn't a rail: it needs no git and no worktree, just one HTTP
call whose answer is worth having under the finger that tapped. A group with
`in_app_merge: true` (and a `github.proxy` in the config) merges from the row through
`lucidos.proxy(<proxy>)`, so the token never enters the frame. Every other group links to
GitHub.

- **Flow:** tap → *Checking* → live pre-flight → `lucidos.ui.confirm` built from what the
  pre-flight read → *Merging* → `PUT /repos/<owner>/<repo>/pulls/<n>/merge` with the
  resolved `merge_method`, `sha` pinned to the head the pre-flight checked, and (squash and
  merge only) `commit_title: "<PR title> (#n)"`; a rebase sends no `commit_title` or
  `commit_message` → *Merged*, then `PrMergedFromPulls` (a record, carrying `merge_method`)
  and `PrStatusRefreshRequested`. Every refusal gives the button back. The confirm stays: a
  merge can't be undone, and a stray tap on a phone must not merge. Its title, body and OK
  button name the method GitHub's way ("Squash and merge", "Rebase and merge", "Create a
  merge commit") and the base branch.
- **Merge method:** `merge_method` (`squash` | `rebase` | `merge`) on the repo entry, else
  on the group, else `squash`. Any other value is refused by name, never swapped for a
  default. The settings re-read after the confirm also checks the method is unchanged, so
  the PUT always sends what the confirm said.
- **The pre-flight is the gate.** Verify the proxy login, then read `GET /repos/<o>/<r>`
  and refuse unless `permissions.push` is true and the method's setting
  (`allow_squash_merge` / `allow_rebase_merge` / `allow_merge_commit`) is true; a missing
  field counts as no (GitHub only shows merge settings to accounts with write access).
  Then the open non-draft PR, full head,
  clean mergeability and all current check runs. The snapshot's CI checks must each have
  succeeded on this head. A required workflow must still be active with the same successful
  run and attempt. Refuse missing or truncated evidence. Require a current-head approval
  and no change requests. Only a row explicitly labelled Merge unreviewed may proceed
  without a verdict, and only if nobody is requested and no verdict was recorded.
- **`require_ci` (the CI switch):** a top-level boolean in `config.json`, overridable per
  group (`groups[].require_ci`); absent means `true`, and only a literal `false` turns it
  off (`"false"` as a string does not). With it off, *no CI result* stops blocking:
  approved, clean, mergeable PRs get the Merge step (`steps.py`, the app's and the
  pulls-glance widget's `STEPS` port, all reading the `require_ci` that `mine.py` stamps on
  each row; the app overwrites it from the live config), and the board hides every CI
  phrase ("No CI result", "CI unverified", "no CI result on the head", the Waiting on GitHub
  note's CI half). The pre-flight then accepts a head with no check runs and no snapshot
  CI checks, and skips the workflow-proof read. A failed or still-running check run, a run
  on another head, or `unstable` still refuses, and every other gate above stays (open,
  non-draft, clean, head approval, no change requests, push permission, allowed method, SHA
  pin). The confirm then says "no checks ran". Flipping it back mid-confirm counts as a
  settings change and refuses. Use it for a repo whose CI is switched off for a while. To
  turn the gate back on, set `require_ci` to `true` (or delete it) in
  `artifacts/review-cockpit/config.json`, then press Refresh in Pulls (or emit
  `PrStatusRefreshRequested`): the pulls-glance widget only sees the flag through the
  sweep's per-row stamp, and the board re-reads config on a sweep. A Merge tap in between
  re-reads it and refuses.
- **Stacked PRs (since 2026-12-30):** the plain `PUT …/pulls/<n>/merge` refuses a stacked PR
  ("Merging stacked PRs via this endpoint is not supported"). The pre-flight reads
  `GET /repos/<o>/<r>/stacks?pull_request=<n>` (API version 2026-03-10). `200 []` means not
  stacked, and any other unexpected answer refuses. The PR below is found by branch name, not
  list position. Merges go bottom-up only: Pulls refuses if the PR below isn't merged or
  GitHub hasn't retargeted this one yet. A stacked PR merges through
  `PUT …/pulls/<n>/merge-async` with `merge_action: direct_merge`, keeping the same method,
  SHA pin and title. Pulls then polls `GET …/merge-async/{uuid}` every 2s for about a minute.
  Only `merged` counts as Merged, `enqueued` shows "Queued, not merged yet", and a timeout
  makes Pulls re-read the PR. Untested against a real merge: merge-queue repos, auto-retarget
  of the next PR, and what `details.sha` points to. Update this note after the first real
  stacked merge (#1487 in stack #1490).
- **Quirks:** every call sends a `User-Agent` (without one GitHub answers 403 "Request
  forbidden by administrative rules"); merging an already-merged PR answers 200, so the
  pre-flight stops on `merged: true` before any PUT; a lost PUT may still have merged, so the
  app re-reads the PR before saying anything.

**Before turning it on for a group**, check: can the proxy's account push to the repo? Which merge
methods does the repo allow? Set `merge_method` to one of them (the default is squash); the
pre-flight refuses a disallowed method rather than letting GitHub answer 405. Keep these
checks in place regardless of the repository's branch protection.

**Activity** uses the configured GitHub proxy for a read-only GraphQL query on demand.
It checks the viewer against the group login and falls back to labelled sweep excerpts
when the proxy is missing, mismatched or unavailable. It cannot reply, resolve or merge.

**Testing it:** stub `lucidos.proxy` with scripted GitHub replies and assert on the request
log: no refusal or cancel may send a PUT, and the happy path sends exactly one, with the
right body for each method. `node tests/merge.test.mjs` in the app folder does exactly this.
Never test by merging a real PR.
