"""The one next-step table for the Pulls home page.

Every open PR on the board has exactly one next step, computed HERE and written
into the sweep artifacts as `next: {step, why, wait_on}`. The Pulls app and the
pulls-glance widget draw it; they never re-derive it. Before this, three
classifiers (mine.py's `classify`, the app's `mineAction` and a copy of it in the
widget) disagreed, and the board said "needs you" on rows it offered nothing for.

Pure functions over the ROW shapes mine.py and queue.py emit (not raw GitHub
GraphQL), so the app's JS fallback port can run the same table over an old
snapshot, and both are checked against the synthetic cases in tests/pulls/test_steps.py.

`state` in my-prs.json keeps its own order: other rails gate on it. This table is
additive and only decides what the home page shows.
"""
import re
from datetime import datetime, timezone

import workflow

# Steps that are NOT on me: the row waits on a person, a process, or GitHub.
# `on_me` = step not in WAIT_STEPS, so the badge can never disagree with the page.
WAIT_STEPS = frozenset({"draft", "checks", "ci_off", "verify", "waiting", "answered", "pool"})

NUDGE_DAYS = 7


def norm_mergeable(v):
    """MERGEABLE | CONFLICTING | UNKNOWN, whatever spelling the source used.

    GraphQL says MERGEABLE/CONFLICTING/UNKNOWN; REST says true/false/null and
    `mergeable_state` says clean/dirty/unknown/...; a lowercase copy of the
    sweep's own `state` ("mergeable") has also reached this field. Only a
    positive answer is MERGEABLE: anything unrecognised is UNKNOWN, never a yes.
    """
    if v is True:
        return "MERGEABLE"
    if v is False:
        return "CONFLICTING"
    s = str(v or "").strip().upper()
    if s in ("MERGEABLE", "CLEAN"):
        return "MERGEABLE"
    if s in ("CONFLICTING", "DIRTY"):
        return "CONFLICTING"
    return "UNKNOWN"


def head_commit(pr):
    commit = ((pr.get("commits") or {}).get("nodes") or [{}])[0].get("commit") or {}
    head = pr.get("headRefOid") or ""
    return commit if re.fullmatch("[0-9a-f]{40}", head) and commit.get("oid") == head else {}


def ci_name(name):
    # A configured "Build Preview" is a CI job. "Preview review" still is not.
    return isinstance(name, str) and bool(name.strip()) and "review" not in name.lower().replace("preview", "")


def passing_checks(pr):
    """Require positive CI evidence. A review, neutral or skipped job alone never qualifies."""
    rollup = head_commit(pr).get("statusCheckRollup") or {}
    contexts = rollup.get("contexts") or {}
    if (rollup.get("state") != "SUCCESS"
            or (contexts.get("pageInfo") or {}).get("hasNextPage") is not False):
        return []
    passed = {c["name"] for c in contexts.get("nodes") or [] if c and c.get("name")
              and c.get("status") == "COMPLETED" and c.get("conclusion") == "SUCCESS"
              and ci_name(c["name"])}
    required = pr.get("ci_checks")
    if required:
        return required if passed.issuperset(required) else []
    # Custom job names need an explicit mapping. Never infer CI from an arbitrary green check.
    return sorted(name for name in passed if name.lower() in {"build", "ci", "test", "tests"})


def head_ci(pr):
    """Read only the final head, including after a mergeability retry."""
    raw = (head_commit(pr).get("statusCheckRollup") or {}).get("state")
    proof = pr.get("workflow")
    if proof:
        if proof.get("result") == "FAILURE" or ci_class(raw) == "failed":
            return "FAILURE"
        if proof.get("result") == "PENDING" or ci_class(raw) == "running":
            return "PENDING"
        if proof.get("state") != "active" or proof.get("result") != "SUCCESS":
            return None
    if raw == "SUCCESS" and not passing_checks(pr):
        return None
    return raw


def full_head(row):
    head = row.get("head_sha") or ""
    return head if re.fullmatch("[0-9a-f]{40}", head) and head[:7] == row.get("sha7") else None


def ci_class(v):
    """passed | failed | running | none. `none` is no CI result at all (null
    rollup) and is NOT a pass: an approval with no checks is not verified."""
    s = str(v or "").strip().upper()
    if not s or s == "NONE":
        return "none"
    if any(k in s for k in ("FAIL", "ERROR", "TIMED_OUT", "CANCEL")):
        return "failed"
    if any(k in s for k in ("PENDING", "RUNNING", "IN_PROGRESS", "QUEUED", "EXPECTED", "WAITING")):
        return "running"
    if s == "SUCCESS":
        return "passed"
    return "none"


def _plural(n, word):
    return f"{n} {word}{'' if n == 1 else 's'}"


def _age_days(row, now):
    stamp = row.get("updated_at") or row.get("pushed_at") or row.get("created_at") or ""
    try:
        t = datetime.fromisoformat(str(stamp).replace("Z", "+00:00"))
    except ValueError:
        return 0.0
    if t.tzinfo is None:
        t = t.replace(tzinfo=timezone.utc)
    return (now - t).total_seconds() / 86400


def _approved(row):
    d = str(row.get("review_decision") or "").upper()
    if d:
        return d == "APPROVED"
    return bool(row.get("approvals"))


def verify_why(m, ci):
    """Name exactly which evidence is missing. Never says "ready" or "green"."""
    gaps = []
    if m != "MERGEABLE":
        gaps.append("GitHub hasn't confirmed it's mergeable")
    if ci != "passed":
        gaps.append("no CI result on the head" if ci == "none" else f"CI is {ci}")
    return "; ".join(gaps)


def ci_clear(ci, row):
    """Whether the head's CI lets it merge. A row stamped `require_ci: False`
    (from the Pulls config) treats no CI result as no blocker; failed and running
    still block."""
    return ci == "passed" or (ci == "none" and row.get("require_ci") is False)


def step(name, why, wait_on=None):
    return {"step": name, "why": why, "wait_on": wait_on}


def mine_step(row, now=None):
    """Next step for one of MY PRs (a my-prs.json row). First match wins.

    Order: draft, conflicts, CI failed, unresolved threads, stale reviewers,
    unanswered change request, approved with unread feedback, approved with CI
    running, the merge gate, waiting on reviewers / nudge, nobody asked.

    THE MERGE GATE. Merge is a to-do only when GitHub has CONFIRMED the head is
    mergeable AND its CI passed. An approval with UNKNOWN mergeability or no CI
    result is `verify`: a wait on GitHub, not a button and never "ready".
    A row with `require_ci: False` drops the CI half for "no result" only.
    """
    now = now or datetime.now(timezone.utc)
    if row.get("draft"):
        return step("draft", "still being written")
    m = norm_mergeable(row.get("mergeable"))
    ci = ci_class(row.get("ci"))
    head = full_head(row)
    checks = row.get("ci_checks")
    configured = bool(row.get("ci_workflow") or row.get("workflow"))
    if workflow.bound(row):
        result = row["workflow"].get("result")
        if result == "FAILURE":
            ci = "failed"
        elif result == "PENDING" and ci != "failed":
            ci = "running"
    if ci == "passed" and (not head or row.get("ci_head") != head
                           or not isinstance(checks, list) or not checks
                           or any(not ci_name(c) for c in checks)
                           or (configured and not workflow.verified(row))):
        ci = "none"
    ci_ok = ci_clear(ci, row)
    passed = ", CI passed" if ci == "passed" else ""
    base = row.get("base_ref") or "base"
    if m == "CONFLICTING":
        return step("conflicts", f"conflicts with {base}")
    if ci == "failed":
        return step("ci", "CI failed on the head")
    threads = row.get("unresolved_threads") or len(row.get("threads") or [])
    if threads:
        return step("address", _plural(threads, "unresolved comment thread"))
    stale = row.get("stale_reviewers") or []
    if stale:
        who = ", ".join(s.get("login", "?") for s in stale[:3])
        return step("rerequest", f"pushed since {who} reviewed, nobody is looking at this code")
    if row.get("changes_open", row.get("state") == "changes"):
        return step("address", "changes requested on this head")
    if _approved(row):
        fb = row.get("feedback_unhandled") or 0
        if fb:
            return step("feedback", f"approved with {_plural(fb, 'unanswered comment')}, read before merging")
        if ci == "running":
            return step("checks", "approved, CI still running", "ci")
        if m == "MERGEABLE" and ci_ok:
            return step("merge", "approved, GitHub says mergeable" + passed)
        if workflow.bound(row) and row["workflow"].get("state") in workflow.DISABLED and m == "MERGEABLE":
            return step("ci_off", "Approved · GitHub CI off", "github")
        return step("verify", "approved, but " + verify_why(m, "passed" if ci_ok else ci), "github")
    waiting = row.get("waiting_on") or []
    if waiting:
        who = ", ".join(waiting[:3])
        if _age_days(row, now) >= NUDGE_DAYS:
            return step("nudge", f"waiting on {who} for {int(_age_days(row, now))} days")
        return step("waiting", f"waiting on {who}", who)
    # Nobody has been asked, and nobody has reviewed.
    unreviewed = not row.get("approvals") and not str(row.get("review_decision") or "")
    # The config has one team list. Only an explicitly empty list establishes
    # solo work. A legacy row with no team information defaults to requesting.
    if unreviewed and row.get("has_reviewers") is False:
        if ci == "running":
            return step("checks", "CI still running", "ci")
        if m == "MERGEABLE" and ci_ok:
            return step("merge_unreviewed", "nobody asked for review; mergeable" + passed)
        return step("verify", verify_why(m, "passed" if ci_ok else ci), "github")
    return step("request", "nobody has been asked to review")


def review_step(q, now=None):
    """Next step on someone ELSE's PR (a review-queue.json row). Prep state is
    the app's to overlay: findings live in app-side data, and only findings for
    the CURRENT head may ever back a Review button."""
    now = now or datetime.now(timezone.utc)
    if q.get("assigned") is False:
        return step("pool", "team request, nobody named", "team")
    if q.get("reviewed_current"):
        mine = q.get("my_review") or {}
        said = (mine.get("state") or "").lower()
        # Only a submitted review carries a verdict; a Conversation-tab comment
        # is a turn in a conversation, whatever state string it came with.
        verdict = mine.get("kind") != "comment"
        why = ("You approved" if verdict and said == "approved"
               else "You asked for changes" if verdict and said == "changes_requested"
               else "You commented")
        if _age_days(q, now) >= NUDGE_DAYS:
            return step("nudge", f"{why}; quiet for {int(_age_days(q, now))} days")
        return step("answered", why, q.get("author"))
    seen = bool(q.get("my_review")) or "earlier head" in (q.get("requested_via") or "").lower()
    if seen:
        return step("rereview", "you reviewed an earlier head")
    return step("review", "review requested")
