"""Read-only evidence for an optional required GitHub Actions workflow."""
import re

DISABLED = ("disabled_manually", "disabled_inactivity")
STATES = ("active", *DISABLED)
RUNNING = ("queued", "in_progress", "pending", "requested", "waiting")
FAILED = ("failure", "timed_out", "cancelled", "action_required", "startup_failure")


def valid_head(head):
    return isinstance(head, str) and bool(re.fullmatch("[0-9a-f]{40}", head))


def positive(n):
    return type(n) is int and n > 0


def metadata(get, repo, filename):
    doc = get(f"repos/{repo}/actions/workflows/{filename}")
    if (isinstance(doc, dict) and positive(doc.get("id"))
            and doc.get("path") == f".github/workflows/{filename}" and doc.get("state") in STATES):
        return doc["id"], doc["state"]
    return None, "unknown"


def complete_page(doc, key):
    # Never cherry-pick a green result from a truncated or malformed response.
    rows = doc.get(key) if isinstance(doc, dict) else None
    if (isinstance(rows, list) and len(rows) == doc.get("total_count")
            and all(isinstance(r, dict) for r in rows)):
        return rows
    return []


def evidence(get, repo, filename, meta, number, head, checks, *, require_all=True):
    """Bind the latest PR run and its successful jobs to the configured workflow."""
    workflow_id, state = meta
    proof = dict(repo=repo, file=filename, workflow_id=workflow_id, state=state,
                 number=number, head_sha=head)
    if state not in STATES or not valid_head(head) or not positive(number):
        return proof
    actions = f"repos/{repo}/actions"
    runs = complete_page(get(f"{actions}/workflows/{workflow_id}/runs"
                             f"?event=pull_request&head_sha={head}&per_page=100"), "workflow_runs")
    if not runs or not all(positive(r.get("run_number")) for r in runs):
        return proof
    # Never fall back to an older success if the latest run cannot be attributed.
    run = max(runs, key=lambda r: r["run_number"])
    prs = run.get("pull_requests")
    if (run.get("workflow_id") != workflow_id or run.get("head_sha") != head
            or run.get("event") != "pull_request"
            or not isinstance(prs, list) or not any(
                isinstance(p, dict) and p.get("number") == number
                and isinstance(p.get("head"), dict) and p["head"].get("sha") == head
                for p in prs)):
        return proof
    rid, attempt = run.get("id"), run.get("run_attempt")
    if not positive(rid) or not positive(attempt):
        return proof
    proof.update(run_id=rid, attempt=attempt)
    if run.get("status") in RUNNING:
        return dict(proof, result="PENDING")
    if run.get("status") != "completed":
        return proof
    if run.get("conclusion") in FAILED:
        return dict(proof, result="FAILURE")
    if run.get("conclusion") != "success":
        return proof
    if state != "active":
        return proof
    jobs = complete_page(get(f"{actions}/runs/{rid}/attempts/{attempt}/jobs?per_page=100"), "jobs")
    if not require_all:
        # The default names are alternatives. A separate workflow on the same
        # commit may own one of them, so retain only this attempt's jobs.
        checks = [name for name in checks if any(job.get("name") == name for job in jobs)]
    for name in checks:
        matches = [job for job in jobs if job.get("name") == name]
        if len(matches) != 1:
            return proof
        job = matches[0]
        if (job.get("head_sha") != head or job.get("run_id") != rid
                or job.get("run_attempt", attempt) != attempt or job.get("status") != "completed"):
            return proof
        if job.get("conclusion") in FAILED:
            return dict(proof, result="FAILURE")
        if job.get("conclusion") != "success":
            return proof
    return dict(proof, checks=checks, result="SUCCESS") if checks else proof


def bound(row):
    proof = row.get("workflow") or {}
    return (isinstance(proof, dict) and positive(proof.get("workflow_id"))
            and proof.get("file") == row.get("ci_workflow") and bool(row.get("ci_workflow"))
            and proof.get("repo") == row.get("repo") and bool(row.get("repo"))
            and positive(row.get("number")) and proof.get("number") == row["number"]
            and valid_head(row.get("head_sha")) and proof.get("head_sha") == row["head_sha"]
            and row["head_sha"][:7] == row.get("sha7"))


def verified(row):
    if not bound(row):
        return False
    proof = row["workflow"]
    return (proof.get("state") == "active" and proof.get("result") == "SUCCESS"
            and positive(proof.get("run_id")) and positive(proof.get("attempt"))
            and proof.get("checks") == row.get("ci_checks"))
