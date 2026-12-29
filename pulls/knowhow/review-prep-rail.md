---
name: Review Prep Rail (PRs I'm asked to review → findings waiting)
description: "How Pulls turns PRs you're asked to review into findings waiting in the Pulls app (review-cockpit/findings/v2): the detector and request gate, the per-fire checklist, the lanes-driven pr-* pass (also run on your own PRs), the Agent-phase deep review and the sweeps. Load when ReviewPrepRequested or OwnPrPrepRequested fires, writing findings, or a prep produced nothing."
---

# Review Prep Rail

The [Pulls](app:review-cockpit) drawer starts review prep on demand. Automatic groups
also queue reviews from the PR watch. Read-only: it never comments, never pushes,
never edits the reviewed code.

Which repos, which logins and which registered repositories are involved all come from
`artifacts/review-cockpit/config.json` — see `pulls-config`. Nothing on this page names a
repo; the config does.

## Command rules for every agent this rail starts (read first)

The command guard reads command TEXT and refuses any command naming `.lucidos/`,
`Application Support`, `com.lucidos.app` or an absolute workspace path. No grant covers it
and an unattended run parks on a card nobody answers (thread 92373cbb, 2026-12-07, hunting a
sibling worktree's `node_modules`). So: stay in your own cwd worktree, never list or scan
other worktrees, never write an absolute workspace path (not as an `||` fallback, comment or
echo), use `read_file` / `glob_files` / `write_file` with data-relative paths, and with no
`node_modules` run the workspace `link-deps` helper (where it supports the repo) or review statically. The full rules,
the allowed command shapes and the block to paste into every child prompt are in
`review-prep-rail/command-guard`. **Load it before spawning any child.**

## The pieces

| Piece | What it is | Runs on |
|---|---|---|
| `triggers/review-prep-work-prs/scripts/detect.py` | Finds PRs I'm asked to review and emits `ReviewPrepRequested` per head | the PR-watch cron setup creates |
| **Review prep - PRs** (intent) | The deep, read-only multi-agent review of one PR at one head | `ReviewPrepRequested` |
| `triggers/review-prep-work-prs/scripts/queue.py` | Writes `review-queue.json`: the PRs on me to review right now | the queue-sweep cron, and Refresh |
| `triggers/review-prep-work-prs/scripts/mine.py` | Writes `my-prs.json` (my open PRs and what blocks each) and `shipped.json` | the status-sweep cron, and Refresh |
| `.../scripts/own_prep.py` | Called by `mine.py`: emits `OwnPrPrepRequested` per new head of my own PRs | after each status sweep |
| **Own PR prep** (intent) | The lanes-driven pr-* pass on my own PR, no review | `OwnPrPrepRequested` |
| `.../scripts/auto_conflicts.py` | Called by `mine.py`: asks the conflict resolver to start on my conflicted PRs, only for repos with `auto_resolve_conflicts` | after each status sweep |
| **Prep a PR for review on demand** (script) | The Prep / Re-prep button: validates and emits the real `ReviewPrepRequested` | `ReviewPrepManualRequested` |
| **Refresh PR status on demand** (script) | Runs `mine.py` and `queue.py` now | `PrStatusRefreshRequested` |

Every Pulls file lands under `data/artifacts/review-cockpit/`.

**Both prep rails are silent.** The Pulls app is the delivery surface. A finished prep sends
no notification; the only exception is a finding that needs acting on right away (a
build-breaker, or something that would embarrass the team in production).

## The detector and its gate

`detect.py` builds one rail per config group (`pulls_config.rails()`), each pinned to the
group's login. It queues only automatic groups. `queue.py` still discovers requests for every
group, including manual and disabled prep. Discovery is `search` (`review-requested:@me` / `mentions:@me`, scoped to
the group's repos, or the whole owner for `any_repo`) or `list` (each repo's open PRs:
authoritative, no search-index lag). **Discovery only finds candidates; the gate decides.**

`requested_by_me()` counts four signals:

| Signal | Source | Why it counts |
|---|---|---|
| reviewer | `.requested_reviewers` names me | the direct case |
| mention | `@<me>` in the body, an issue comment or a review comment | "can you look at this?" is a request |
| history | I already reviewed an earlier head | GitHub drops me from `requested_reviewers` the moment I submit, so without this the PR stops being mine exactly when the author answers me |
| team | the request names a team in `team.teams_that_ask_me` | opt-in only |

**A team request is not an ask by default.** CODEOWNERS catch-alls put a team on every PR,
so a team-only PR is the unassigned *pool*: `queue.py` shows it as such, the rail never
preps it. **A failed lookup is never "nobody asked"**: it returns `unreachable`, distinct
from a genuine no, so a VPN blip can't silently drop a real request.

Then, in order: skip my own PRs (any login in `me`; they go to Own PR prep), skip drafts,
skip a head that already has findings, skip a head I already reviewed or commented on
(see `detect.my_say()`), debounce a head younger than 10 minutes (a push sequence becomes
one review), skip a request younger than 3 hours (in flight), otherwise emit. A request
older than 3 hours with no findings is a dead run and is re-emitted.

Dedup lives in the event log (`ReviewPrepRequested`, `ReviewFindingsProduced`), so the
detector is stateless. **It is SHA-keyed:** a new head must be re-reviewed, an unmoved one
must not.

The payload carries everything the reviewer needs: `rail`, `org`, `repo`, `folder` (the
registered repository), `repo_slug`, `gh_config_dir`, `login`, `pr`, `sha` (sha7),
`head_sha`, `base`, `title`, `author`, `url`, `files_changed`, `additions`, `deletions`,
`retry`, and `requested_via` (which signal matched). **The reviewer trusts the payload and
does not re-derive it.**

## Per-fire checklist for "Review prep - PRs"

1. **Read the payload.** The gate and dedup already ran. If `payload.author` is one of my
   logins, refuse: emit `ReviewPrepRefused` with `reason: "own_pr"` and stop.
2. **Step 0: the lanes-driven pr-* pass**, in its own coding-agent child (§ Step 0). It never
   blocks the review.
3. **Deep review, pinned to `head_sha`**: spawn a coding agent with
   `run_coding_agent(folder=<payload.folder>)`. In it, record the pre-reset SHA, reset the
   session's own branch to the head (§ Checkout), check the diff against
   `origin/<base>` (§ The base), run the Agent phases (§ Invocation,
   `review-prep-rail/agent-phases`). Paste the Command-guard
   block (`review-prep-rail/command-guard`) into the child's prompt and the harness `notes`,
   and tell it: no `node_modules`? run `link-deps` (if it supports the repo) or review statically; never
   look in another worktree.
4. **Harvest everything, refuted included**, with evidence (§ Harvest). Copy each verifier
   row's `severity` onto its finding unchanged.
5. **Base-branch check** on any finding you'd hand to the author as theirs:
   `git show origin/<base>:<path>`, and set `pre_existing: true` when the defect is already
   there (§ `pre_existing`).
6. **Save and announce**: `lucidos data write` the findings artifact, then emit
   `ReviewFindingsProduced` (§ Output contract).
7. **Leave no change behind, last**: `git reset --hard <pre-reset SHA>` (§ Park the branch).
   Never before step 6. If the child died first, park it yourself. **Never `rm` anything
   outside the worktree** (`/tmp` included) during cleanup: an unattended session has no
   grant for it, the whole chained command is refused, and macOS purges `/tmp` itself.
8. **Read-only throughout** (§ Read-only invariants).
9. **Silent**: no notification unless step 4 found something to act on right away.

## Step 0: the lanes-driven pr-* pass

**pr-lanes decides what runs.** Run `/pr-lanes` first, then exactly the skills its
`lanes[].next` names, nothing more. The same pass serves both rails: before the deep review
on `ReviewPrepRequested`, and as the whole job on `OwnPrPrepRequested`.

The skills (pr-lanes, pr-summary, pr-intent, pr-story, pr-behaviour, pr-check) are Claude
Code skills from the pr-understanding set in the skillz marketplace; setup checks they are
installed. Each one's fenced JSON block is saved beside the findings:

| Skill | Runs when | Invocation | Schema | Artifact |
|---|---|---|---|---|
| pr-lanes | always, first | `/pr-lanes <owner>/<repo>#<n>` | `pr-skills/lanes/v3` (v2 still read) | `artifacts/review-cockpit/lanes/<slug>-<pr>-<sha7>.json` |
| pr-summary | a lane has `next: "pr-summary"` (pr-lanes emits a `summary` lane first on every PR, trust-only included) | `/pr-summary <owner>/<repo>#<n>` | `pr-skills/summary/v1` | `.../summary/<slug>-<pr>-<sha7>.json` |
| pr-intent | a lane has `next: "pr-intent"` | `/pr-intent <owner>/<repo>#<n>` | `pr-skills/intent/v1` | `.../intent/<slug>-<pr>-<sha7>.json` |
| pr-story | a lane has `next: "pr-story"` | `/pr-story <owner>/<repo>#<n>` | `pr-skills/story/v3` (v2 still read) | `.../story/<slug>-<pr>-<sha7>.json` |
| pr-behaviour | a lane has `next: "pr-behaviour"` | `/pr-behaviour <owner>/<repo>#<n>` | `pr-skills/behaviour/v1` | `.../behaviour/<slug>-<pr>-<sha7>.json` |
| pr-check | a lane has `next: "pr-check"` | `/pr-check <owner>/<repo>#<n> --depth quiz` | `pr-skills/check/v1` (`mode: "quiz"`) | `.../check/<slug>-<pr>-<sha7>.json` |

- **Never run from lanes:** `next: null` (the `trust` lane). A lanes file with no lanes ends the pass.
- **pr-intent on my own PR** takes the PR body as the stated why. An empty body returns
  `status: "needs_why"`: save it as is, the app shows it. Never invent a why.
- **pr-behaviour** gets no screenshots on an unattended run; never launch a simulator from
  this rail.
- **Lanes gates the pass, not the review.** A `trust`-only PR still gets the full review.
- **The quiz has no answer key on disk**, deliberately. Grading re-reads the code at the
  quiz's `head_sha` (see `pr-check-rails`).

`<slug>-<pr>-<sha7>` is exactly the findings key (`payload.repo_slug`, `payload.pr`,
`payload.sha`), so the app joins every file by name. `<owner>/<repo>` for the skills comes
from the payload `url`.

**Use one separate coding-agent child for the whole pass**, spawned before the reviewer
with `run_coding_agent(folder=<payload.folder>)`. The reviewing session already runs close
to its context limit, and the pass costs minutes against the review's 40. Its prompt
carries:

- the pinned identity, **with no `$(...)`**: tell it to prefix every `gh` call with
  `GH_CONFIG_DIR=<payload.gh_config_dir as an absolute path>` (an `export` may not persist
  between its shell calls), and to run `GH_CONFIG_DIR=<dir> gh api user --jq .login` first.
  If that doesn't print `payload.login`, stop and report "identity unpinned". **Never**
  `gh auth switch`. An unattended, trigger-rooted session has every command containing a
  command substitution refused, and every `gh` call needs the trigger's `Bash(gh:*)`
  program grant (the user approves it on the trigger's card);
- expand `~` from `echo $HOME` before writing any literal path into the prompt;
- the head, `payload.head_sha`. Each skill resolves the head itself: if it differs, the PR
  moved, so **still save**, under the SHA the skill pinned (its `pr.head_sha`), and say so;
- read-only and no checkout: read with `git show <sha>:<path>` after
  `git fetch origin refs/pull/<n>/head`; no redirects to `/tmp`, pipe instead;
- never `Skill("code-review…")`;
- the **Command-guard block** from `review-prep-rail/command-guard`, pasted verbatim, and no
  workspace path of any kind (give data-relative paths only);
- return every JSON block verbatim, lanes first, then one per skill in lane order.

The trigger thread (not the child) writes each block with
`lucidos data write artifacts/review-cockpit/<lanes|summary|intent|story|behaviour|check>/<slug>-<pr>-<sha7>.json --from <tmp>`
after checking `schema` and `pr.head_sha[:7] == sha7`, then emits one event:

```bash
lucidos events emit PrPrepSkillsProduced --summary "pr-* pass on storefront#812: lanes → intent, story" \
  --payload '{"repo":"storefront","repo_slug":"store","pr":812,"sha":"3f9c2ab","head_sha":"<40>",
              "own_pr":false,"asked":["pr-intent","pr-story"],
              "paths":{"lanes":"artifacts/review-cockpit/lanes/store-812-3f9c2ab.json",
                       "intent":"artifacts/review-cockpit/intent/store-812-3f9c2ab.json",
                       "story":"artifacts/review-cockpit/story/store-812-3f9c2ab.json"},
              "missing":[]}'
```

`asked` lists the skills lanes named (minus null); `missing` lists any that
produced no valid block. A partial pass still saves what it has.

## Own PRs: the pass without a review

`own_prep.py` runs at the end of `mine.py`. For each of my non-draft PRs in a listed repo
of a group with automatic prep
whose head is at least 10 minutes old, it emits one `OwnPrPrepRequested` per head unless a
lanes file for that key exists or a request is younger than 3 hours. The payload matches
`ReviewPrepRequested` plus `own_pr: true` and `login`; compare `pr.head_sha` with `payload.head_sha`. Only legacy snapshots
without the full head need the prefix check `pr.head_sha[:7] == payload.sha`.

**Prep on my own PR, by hand.** In a group with manual or automatic prep, my own PR's drawer
has Prep (Re-prep once lanes exist for the head), with the last prep's time and head beside it.
It emits `ReviewPrepManualRequested` with `own_pr: true`, `login`, `head_sha` and a
`request_id`. `prep-a-pr-for-review-on-demand` re-reads the PR live as that login, checks it
is mine, open, ready for review and in exactly one prep-enabled group, holds a lock so two
clicks can't both pass, and refuses (`ReviewPrepRefused` with `own_pr: true`) when lanes
already exist for the head (unless Re-prep), or a request for the same head is younger than
3 hours with no `PrPrepSkillsProduced` since. Otherwise it emits `OwnPrPrepRequested` with
`manual: true`. A Prep click on a review row for my own PR is refused with `reason: own_pr`.

**Own PR prep** runs Step 0 exactly as above, writes the files, emits
`PrPrepSkillsProduced` with `own_pr: true`, and never notifies. No review, no findings, no
comments, no pushes.

## Checkout: reset the session's own branch, never `EnterWorktree`

`EnterWorktree` cannot work unattended: it needs a consent disclosure the permission tool
can't display. **`git checkout --detach` doesn't hold either**: the Lucidos worktree
watchdog checks the session branch back out mid-run, and from then on the agents read the
base branch while nothing fails loudly. Point the session's own branch at the head
instead, which the watchdog has no reason to undo:

```bash
git rev-parse HEAD              # record: the pre-reset SHA, needed to park
git fetch origin refs/pull/<n>/head
git reset --hard <head_sha>     # on the session's own branch
git rev-parse HEAD              # confirm
```

A mid-run detached HEAD is usually the review agents' own `git checkout`s, not the
watchdog. The test is **which commit**, not attached vs detached:
`git reflog | awk '{print $1}' | sort -u` should list only the pre-reset SHA and the head.
If HEAD ever moved to another commit, re-verify the findings from agents that read the
working tree after it moved.

Paths: the Scope agent absolutises `scope.files`; strip the worktree prefix on the way out
so every `file` in the artifact is repo-relative.

### Park the branch, or the thread asks for review

After the reset the session branch carries the PR's commits, so the thread shows a Diff
and waits for someone to acknowledge a change the rail never made. **Last command of every
prep run, after the write and the emit:**

```bash
git reset --hard <pre-reset SHA>
```

Not `main`: the clone's local `main` can have drifted, and parking on it would import its
commits. Park on what the rail found. The PR's commits survive under `origin/<branch>`, the
worktree ends empty, and the worktree reaper removes it. A clean prep thread still stays
in the thread list until archived by hand; there is no engine path that archives it.

## The base: always `origin/<base>`

The payload's `base` names a branch on GitHub. A session worktree's local branch of that
name is whatever the clone last pulled, and against a drifted local `main` a 7-file PR
scoped ~300 files. **Use `origin/<base>...<head_sha>`**, and check the resulting file
count and +/- against the payload's `files_changed` / `additions` / `deletions` before
invoking the harness: those come from GitHub and are the only independent check. A merge
commit at the head is normal; the three-dot form against `origin/<base>` still gives the
author's own changes.

## Invocation: Agent phases, not the Workflow tool

**The `Workflow` tool is not available in a Lucidos coding-agent session**, so every review
that called it ran degraded (late Nov to 2026-12-07). The deep review runs its phases as
plain `Agent` subagents instead: Scope, Find, Verify, Sweep, Synthesize. The prompts, return
shapes, agent caps and coverage-gap rules are in `review-prep-rail/agent-phases`. **Load it
and paste its rules into the deep-review child's prompt.** Never call `Workflow`.

- **Never `Skill("code-review")` or `Skill("code-review:code-review")`.** A marketplace
  plugin collides on that name and ends in `gh pr comment` on the live PR. Never pass
  `--fix` or `--comment`. Never run `/simplify`.
- If the session dies, the per-phase scratch file the child keeps is the recovery path;
  build the artifact from it before re-running.

## Harvest: keep the full verified set

Harvest every verified row, not the `reported` display slice, and every refutation with
its quoted counter-evidence. Record `run.claude_code_version` (`claude --version`).

## Output contract — schema `review-cockpit/findings/v2`

One artifact per PR head, at `artifacts/review-cockpit/findings/<repo_slug>-<pr>-<sha7>.json`:

```json
{
  "schema": "review-cockpit/findings/v2",
  "pr":  { "repo","repo_slug","number","title","url","author",
           "head_sha","sha7","base_ref","files_changed","additions","deletions",
           "requested_via" },
  "run": { "generator","source","generated_at","claude_code_version",
           "elapsed_min","agents","subagent_tokens","tool_calls",
           "transcript_path","cap_bound",
           "counts": { "total","reported","confirmed","plausible","refuted","on_test_files" } },
  "findings": [ { "id","file","line","verdict","severity","category","summary",
                  "failure_scenario","evidence","verifier_agent",
                  "reported","is_test","pre_existing" } ],
  "refuted":  [ "same shape, verdict REFUTED, evidence REQUIRED" ],
  "observations": [ "things you'd have asked about" ]
}
```

- **`verdict`**: `CONFIRMED`, `PLAUSIBLE` or `REFUTED`.
- **`severity`**: `blocking` (breaks the build, data or customer-visible behaviour,
  introduced by the PR), `should-fix` (a real correctness or behaviour risk worth raising)
  or `nit` (convention, wording, style, cleanup). Independent of the verdict: a true
  wording issue is CONFIRMED + nit. The app counts `blocking` + `should-fix` as issues, and
  for artifacts without the field falls back to the category (`correctness`, `security`,
  `performance` are issues). Never drop it.
- **`pre_existing`**: `true` when you checked `origin/<base>` and the defect is already
  there. It does **not** mean drop the finding — "this PR makes an existing problem
  reachable" is often the most useful line in a review. It means don't hand it to the
  author as something they did. **Absent means not checked, never "new"**: only set it
  after looking.
- **`file`** is repo-relative; **`is_test`** is computed from the path (the app sorts source
  before test within each verdict band).
- **`reported: true`** marks the harness's display slice. Provenance only: the app shows
  every finding.
- Strip `[same root cause also at: <the same file:line>]` self-references from summaries.
- **`requested_via`** is copied verbatim from the payload.
- **`refuted[]`** entries must carry `evidence`.

```bash
lucidos data write artifacts/review-cockpit/findings/store-812-<sha7>.json --from <tmp>
lucidos events emit ReviewFindingsProduced \
  --summary "review-prep on storefront#812 (N files): V verified, R reported, X refuted" \
  --payload '{"repo":"storefront","pr":812,"sha":"<sha7>","base":"<base>","source":"agent-phases","verified":V,"reported":R,"refuted":X,"confirmed":C,"plausible":P,"files_changed":F,"elapsed_min":M,"cap_bound":false,"url":"<pr url>"}'
```

The app re-reads the findings directory on every `ReviewFindingsProduced`.

### How the app reads it

- **Restatements fold at render, never in the artifact.** One verifier per location writes
  one row per candidate, so a line several finders noticed comes back several times. The
  app folds rows at the same location whose backticked symbols overlap (median pairwise
  overlap ≥ 0.20 folds the whole location; ≥ 0.45 joins a sub-group), most severe row
  first. Counts always read the unfolded array, and select-all picks primaries only.
- **Picks key on the finding `id`, carrying `"<file>:<line>"` as `loc`.** Prose changes every
  run, so a content hash never matches across runs; location does. A pick from an older
  head at the same location is surfaced ("you picked this spot at A — same issue, or
  new?"), never silently re-applied. The ledger is `artifacts/review-cockpit/triage.json`.
- **The review is composed in the app and posted by hand.** Picking N findings makes one
  numbered review with `blob/<head_sha>/<path>#L<line>` permalinks. It targets a
  **submitted review** (`pulls/N/reviews`, `event=COMMENT`), never a Conversation comment
  and never APPROVE / REQUEST_CHANGES: a plain comment leaves me in `requested_reviewers`
  and the PR still reads "review required". Two exits, both keeping a human in between:
  copy and open the Files tab, or a prefilled (never auto-sent) thread.

## The Prep button and the sweeps

How the Prep / Re-prep button validates and refuses, and how `mine.py` and `queue.py`
build `my-prs.json`, `shipped.json` and `review-queue.json`, is in
`review-prep-rail/sweeps-and-prep-button`. Load it when a button or a lane misbehaves.

## Read-only invariants

These bind the review rails (detector, sweeps, review prep, own PR prep). The conflict
resolver is the one shipped rail that writes, and it is scoped separately (see
`pr-button-rails`).

- No commits, no pushes, no PR comments, no reviews, no labels. Never `--fix` / `--comment`.
- No writes to tracked files in the reviewed repo; scratch goes to `/tmp`.
- Never touch, list or scan any other checkout or worktree (`.claude/worktrees/*`, the
  sibling Lucidos worktrees, `.superconductor/`): those are live sessions, and naming one in
  a command is refused by the guard (`review-prep-rail/command-guard`).
- Leave the session worktree parked and clean.
- Unattended: **no questions**. Record what you'd ask as an `observations` entry.

## Program grants (Command Safety)

Category grants ended in 2026-11. The review rails need a `Bash(gh:*)` program grant for their
`gh` calls, which the user approves on the trigger's permission card (only they can). A program grant
never covers a write outside the workspace; that would need a folder grant. Reads, `git fetch`, the worktree reset and `lucidos data write` are
otherwise everything they do. A run that fails naming any other grant has drifted into
mutation: treat it as a bug, not a reason to widen the grant.

## Gotchas

- **`spawn-thread --to` takes the workspace PATH, never its name.** A name resolves against
  `$LUCIDOS_WORKSPACES_ROOT` and can land on a stale dev checkout advertising a dead port.
  The scripts pass `$LUCIDOS_WORKSPACE` and refresh the port from the engine's env.
- **A 404 from GitHub on a private repo can mean the wrong identity.** GitHub hides what a
  token can't see. Check `pulls_config.py` (it prints each identity's token state) before
  concluding a repo is gone.
- **An org with an IP allow list answers search with 422 and REST with 403** off its
  network. The sweeps report it as unreachable, never as zero PRs.
- **No Pulls script declares a `# lucidos-credentials:` header.** The engine refuses raw
  credentials to scripts and a header breaks the trigger. Scripts get each login's token from
  `gh auth token --user <login>` through `pulls_config.gh_env_for`.


## Gotcha: never `rm node_modules` in a chained command (found 2026-12-06)

The command guard refuses any command containing `rm … node_modules` (the worktree's node_modules symlink) as "deletes a Lucidos workspace", and every step chained after it (`lucidos data write`, `lucidos events emit`, `gh pr edit`, `git push`) silently never runs. It caused 23 dropped steps from 9 Nov to 6 Dec 2026 (1291 findings, 1301 emit, a push, `gh pr edit 1314`). Drop the link with `unlink node_modules` **as its own command**, and run delivery steps (writes, emits, pushes) as separate commands too.
