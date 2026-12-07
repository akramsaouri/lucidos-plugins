---
name: Review Prep Rail — Prep button and the status/queue sweeps
description: The Prep/Re-prep button (ReviewPrepManualRequested) and the mine.py / queue.py sweeps behind the Pulls app. Part of review-prep-rail.
---

Part of `review-prep-rail`.

## The Prep button

`not prepped yet` on a review card is a schedule fact (poll, debounce, 40-minute review).
The Prep button emits `ReviewPrepManualRequested`; `prep-a-pr-for-review-on-demand` re-reads
the live head, skips the debounce and the request gate (a click is the most direct request
there is), and emits the real `ReviewPrepRequested` with `manual: true`. It refuses an
unlisted repo or a group with `prep: false`, a head that already has findings (unless
Re-prep asked to replace them), and a head with a review **genuinely running**: it checks
the thread list for a live "Review prep - PRs" thread, because a request event proves an
intention, never a state. **Every refusal emits `ReviewPrepRefused`** (`reason`, `detail`,
same key), and the app drops its optimistic lock and shows the reason.

## The sweeps: `mine.py` and `queue.py`

Both overwrite one snapshot and emit one event per sweep (`MyPrStatusSnapshotted`,
`ReviewQueueSnapshotted`), which the app listens for. A failed identity or rail is recorded
(`identities_failed`, `rails_failed`), never written as an empty result, so the app can say
"unreachable" instead of showing a confident empty lane. With no usable config they write
nothing and exit non-zero.

- **`mine.py`** reads my open PRs per identity, scoped to the owners that identity watches,
  in one GraphQL call each, and derives a state per PR: `conflict`, `comments`, `rerequest`,
  `changes`, `ci`, `mergeable`, `approved`, `waiting`, `draft`. It reads all three comment
  surfaces (inline threads, Conversation comments, review bodies), clears an ask by its own
  author's later approval, flags reviewers whose last review sits on an old head (GitHub
  doesn't re-request on push), and fills in `reviewDecision` when a repo without required
  reviews leaves it null. For groups with `shipped_lane` it also writes `shipped.json`, my
  merges of the last 7 days. It caches reviewers' avatars under `avatars/`.
- **`queue.py`** is the review lane as a live reading, joined to findings: it reuses
  `detect.requested_by_me()` and `detect.my_say()` (one gate, two callers), so the lane and
  the rail never disagree. A PR I've had my say on drops to "Answered, waiting on them" and
  comes back when the author pushes. It prunes findings and skill files for PRs that
  merged or closed.

`mergeable` is computed lazily by GitHub, so two back-to-back sweeps can legitimately
disagree (`UNKNOWN` then `MERGEABLE`).

