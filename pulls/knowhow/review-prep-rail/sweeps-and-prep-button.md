---
name: Review Prep Rail — Prep button and the status/queue sweeps
description: The Prep/Re-prep button (ReviewPrepManualRequested) and the mine.py / queue.py sweeps behind the Pulls app. Part of review-prep-rail.
---

Part of `review-prep-rail`.

## The Prep button

Open a review row by its title. Prep and Re-prep work for both automatic and manual groups.
Only findings for the same owner, repo, PR and full commit can open directly from Review.
The drawer labels stale findings separately.
The Prep button emits `ReviewPrepManualRequested`; `prep-a-pr-for-review-on-demand` re-reads
the live head, skips the debounce and the request gate (a click is the most direct request
there is), and emits the real `ReviewPrepRequested` with `manual: true`. It refuses an
unlisted repo or a group with `prep: false`, a head that already has findings (unless
Re-prep asked to replace them), and a head with a review **genuinely running**: it checks
the thread list for a live "Review prep - PRs" thread, because a request event proves an
intention, never a state. **Every refusal emits `ReviewPrepRefused`** (`reason`, `detail`,
same key), and the app drops its optimistic lock and shows the reason. My own PRs get their
own Prep in the own-PR drawer, which queues the lanes-only pass instead: see
`review-prep-rail` § Own PRs.

## The sweeps: `mine.py` and `queue.py`

Both overwrite one snapshot and emit one event per sweep (`MyPrStatusSnapshotted`,
`ReviewQueueSnapshotted`), which the app listens for. A failed identity or rail is recorded
(`identities_failed`, `rails_failed`), never written as an empty result, so the app can say
"unreachable" instead of showing a confident empty lane. With no usable config they write
nothing and exit non-zero.

- **`mine.py`** reads my open PRs per identity, scoped to the owners that identity watches,
  with one GraphQL search each and one bounded retry for unknown mergeability, and derives a state per PR: `conflict`, `comments`, `rerequest`,
  `changes`, `ci`, `mergeable`, `approved`, `waiting`, `draft`. It reads all three comment
  surfaces (inline threads, Conversation comments, review bodies), clears an ask by its own
  author's later approval, flags reviewers whose last review sits on an old head (GitHub
  doesn't re-request on push), and fills in `reviewDecision` when a repo without required
  reviews leaves it null. For groups with `shipped_lane` it also writes `shipped.json`, my
  merges of the last 7 days. It caches reviewers' avatars under `avatars/`.
- **`queue.py`** is the review lane as a live reading, joined to findings: it reuses
  `detect.requested_by_me()` and `detect.my_say()` (one gate, two callers), so the lane and
  the rail never disagree. A PR I've had my say on moves to Not on you and
  comes back when the author pushes. It prunes findings and skill files for PRs that
  merged or closed.

## One next step per PR

`steps.py` writes `next` with `step`, `why` and `wait_on`. The app and widget count the same
To do rows. Drafts, running checks, outstanding replies, unassigned requests and confirmed
disabled CI sit under Not on you. Missing evidence waits under Waiting on GitHub. Approval
bodies, inline feedback and conversation comments remain readable in Activity even after an
approval clears a blocking thread. Unanswered feedback takes precedence over merging.

Merge requires confirmed mergeability and a successful rollup with positive check evidence
on the exact full head. Missing, partial, review-only, neutral or skipped results cannot prove
a pass. See `pulls-config` for standard names and `ci_checks`. Refresh old snapshots to collect
this evidence. Unreviewed merges have a separate label and require an empty reviewer list,
no requests and no verdict.

With `ci_workflow`, the status sweep also reads the configured workflow through the same
GitHub identity. The latest pull-request run must match the workflow, PR and head. Its
current attempt must have successful matching jobs. Missing access, unknown state, a
truncated response or a different head cannot establish success. If GitHub explicitly
reports the required workflow disabled, an otherwise mergeable approved PR shows
**Approved · GitHub CI off** under Not on you. There is no merge action or widget to-do.
Drafts, conflicts, failed checks, comments, stale reviews, change requests, unanswered
feedback and pending checks keep their higher priority.
