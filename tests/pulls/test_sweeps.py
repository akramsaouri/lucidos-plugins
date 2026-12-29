"""Exercise the actual sweep and manual entry points with synthetic GitHub data."""
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import MagicMock, patch

sys.dont_write_bytecode = True
PLUGIN = Path(__file__).resolve().parents[2] / "pulls"
SCRIPTS = PLUGIN / "triggers/review-prep-work-prs/scripts"
sys.path[:0] = [str(SCRIPTS), str(PLUGIN / "scripts/pulls")]
import steps
import pulls_config

HEAD = "a" * 40
OTHER = HEAD[:7] + "b" * 33
CHECK = dict(name="tests", status="COMPLETED", conclusion="SUCCESS")


def sample(*checks, head=HEAD, oid=HEAD, state="SUCCESS"):
    contexts = dict(pageInfo=dict(hasNextPage=False), nodes=list(checks))
    commit = dict(oid=oid, statusCheckRollup=dict(state=state, contexts=contexts))
    review = dict(state="APPROVED", author=dict(login="reviewer"), commit=dict(oid=head),
                  submittedAt="2000-01-01T00:00:00Z", bodyText="")
    return dict(number=1, title="Sample", url="https://github.com/example/client/pull/1",
                repository=dict(nameWithOwner="example/client"), isDraft=False,
                headRefOid=head, headRefName="feature", baseRefName="main",
                isCrossRepository=False, headRepository=None, mergeable="MERGEABLE",
                reviewDecision="APPROVED", latestReviews=dict(nodes=[review]), reviews=dict(nodes=[review]),
                reviewRequests=dict(nodes=[]), reviewThreads=dict(nodes=[]), comments=dict(nodes=[]),
                createdAt=None, updatedAt=None, commits=dict(nodes=[dict(commit=commit)]))


class Evidence(unittest.TestCase):
    def test_ci_needs_a_completed_check_on_the_full_head(self):
        self.assertEqual(steps.head_ci(sample(CHECK)), "SUCCESS")
        for pr in (sample(), sample(CHECK, oid=OTHER), sample(CHECK, oid=None),
                   sample(CHECK, head=None, oid=None), sample(dict(CHECK, name="review")),
                   sample(dict(CHECK, conclusion="SKIPPED")), sample(dict(CHECK, status="QUEUED")),
                   dict(sample(CHECK), workflow={"state": "unknown"}), dict(sample(CHECK), ci_checks=["suite"])):
            self.assertIsNone(steps.head_ci(pr), pr)
        for name, expected in (("Build Preview", "SUCCESS"), ("deploy-preview", "SUCCESS"),
                               ("preview review", None), ("CodeReview", None)):
            self.assertEqual(steps.head_ci(dict(sample(dict(CHECK, name=name)), ci_checks=[name])), expected)
        pr = dict(sample(CHECK, dict(CHECK, name="suite")), ci_checks=["tests", "suite"])
        self.assertEqual(steps.head_ci(pr), "SUCCESS")
        pr["commits"]["nodes"][0]["commit"]["statusCheckRollup"]["contexts"]["pageInfo"]["hasNextPage"] = True
        self.assertIsNone(steps.head_ci(pr))
        for state in ("PENDING", "FAILURE"):
            self.assertEqual(steps.head_ci(dict(sample(state=state), workflow={"state": "disabled_manually"})), state)


class Sweeps(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.enterContext(patch.dict(os.environ, LUCIDOS_WORKSPACE=tmp.name))
        self.group = dict(owner="example", repos=["client"], prep="manual")
        self.raw = dict(me=["viewer"], groups=[self.group])
        config = Path(pulls_config.config_path())
        config.parent.mkdir(parents=True)
        config.write_text(json.dumps(self.raw))
        import detect
        import mine
        self.detect, self.mine = detect, mine

    def test_config(self):
        for value, enabled, auto in [(True, True, True), ("automatic", True, True),
                                     ("manual", True, False), (False, False, False)]:
            self.group.update(prep=value)
            rail, = pulls_config.rails(pulls_config.normalise(self.raw))
            self.assertEqual((rail["prep"], rail["auto_prep"]), (enabled, auto))
        self.group.pop("prep")
        self.assertTrue(pulls_config.rails(pulls_config.normalise(self.raw))[0]["auto_prep"])
        for bad in (dict(prep="off"), dict(repos=[dict(name="client", ci_checks="test")]),
                    dict(repos=[dict(name="client", ci_workflow="../bad.yml")])):
            with self.assertRaises(pulls_config.ConfigError):
                pulls_config.normalise(dict(self.raw, groups=[dict(self.group, **bad)]))

    def test_manual_keeps_on_demand_but_blocks_both_background_paths(self):
        import own_prep
        with patch.object(self.detect, "events", return_value=[]), patch.object(self.detect, "run_rail") as run:
            self.assertEqual(self.detect.main(), 0)
            run.assert_not_called()
            self.assertFalse(own_prep.repo_table())
        spec = importlib.util.spec_from_file_location(
            "manual", PLUGIN / "triggers/prep-a-pr-for-review-on-demand/scripts/run.py")
        manual = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(manual)
        pr = dict(sha=HEAD, base="main", title="Sample", author="author", url=sample()["url"],
                  files=1, add=1, **{"del": 0}, state="open")
        for redo in (False, True):
            payload = dict(repo="example/client", pr=1, sha7=HEAD[:7], force=redo)
            def events(kind):
                if redo and kind == "ReviewFindingsProduced":
                    return [dict(payload=dict(repo="client", pr=1, sha=HEAD[:7]))]
                return []
            with patch.dict(os.environ, TRIGGER_EVENT_PAYLOAD=json.dumps(payload)), \
                    patch.object(self.detect, "gh", return_value=json.dumps(pr)), \
                    patch.object(self.detect, "events", side_effect=events), \
                    patch.object(manual.subprocess, "run") as emit:
                emit.return_value.returncode = 0
                self.assertEqual(manual.main(), 0)
                emitted = json.loads(emit.call_args.args[0][-1])
                self.assertTrue(emitted["manual"])
                self.assertEqual(emitted["replaces_findings"], redo)
                self.assertEqual(emitted["head_sha"], HEAD)

    def test_manual_prep_of_my_own_pr_queues_a_lanes_pass_as_its_login(self):
        spec = importlib.util.spec_from_file_location(
            "manual_own", PLUGIN / "triggers/prep-a-pr-for-review-on-demand/scripts/run.py")
        manual = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(manual)
        live = dict(number=1, state="open", merged=False, draft=False, title="Sample", html_url=sample()["url"],
                    user=dict(login="viewer"), head=dict(sha=HEAD),
                    base=dict(ref="main", repo=dict(full_name="example/client")))
        lanes = Path(pulls_config.config_path()).with_name("no-lanes-yet.json")
        calls = []

        def run(cmd, **kw):
            calls.append(cmd)
            r = MagicMock(returncode=0)
            r.stdout = {("events", "query"): "[]", ("data", "path"): str(lanes)}.get(tuple(cmd[1:3]), "")
            return r

        payload = dict(own_pr=True, login="viewer", repo="example/client", pr=1, sha7=HEAD[:7],
                       head_sha=HEAD, request_id="click-1")
        with patch.dict(os.environ, TRIGGER_EVENT_PAYLOAD=json.dumps(payload)), \
                patch.object(self.detect, "gh", return_value=json.dumps(live)) as gh, \
                patch.object(manual.subprocess, "run", side_effect=run):
            self.assertEqual(manual.main(), 0)
        self.assertEqual(gh.call_args.args[1:], ("api", "repos/example/client/pulls/1"))
        emitted = [json.loads(c[-1]) for c in calls if c[1:4] == ["events", "emit", "OwnPrPrepRequested"]]
        self.assertEqual(len(emitted), 1)
        self.assertEqual((emitted[0]["login"], emitted[0]["head_sha"], emitted[0]["manual"]), ("viewer", HEAD, True))
        self.assertNotIn("proxy", emitted[0])

    def test_shared_owner_keeps_automatic_actions_and_workflows_on_their_login(self):
        import auto_conflicts
        import own_prep
        group = dict(owner="example", login="second", prep="automatic",
                     repos=[dict(name="api", ci_workflow="build.yml", auto_resolve_conflicts=True)])
        raw = dict(me=["viewer", "second"], groups=[self.group, group])
        Path(pulls_config.config_path()).write_text(json.dumps(raw))
        # Importing mine can cache the single-group setup at this same path.
        self.enterContext(patch.object(pulls_config, "_CACHE", {}))
        first, second = self.mine.load_identities()
        self.assertEqual(first["groups"], ["example-viewer"])
        self.assertEqual(second["groups"], ["example-second"])
        self.assertNotIn("example/api", first["repos"])
        self.assertEqual(second["repos"]["example/api"]["ci_workflow"], "build.yml")
        with self.assertRaises(pulls_config.ConfigError):
            pulls_config.normalise(dict(raw, groups=[dict(self.group, id="Group A"), dict(group, id="group-a")]))
        base = dict(repo="Example/API", sha7=HEAD[:7], head_sha=HEAD, mergeable="CONFLICTING",
                    head_ref="topic", base_ref="main", url="https://github.com/example/api/pull/1")
        rows = [dict(base, number=1, identity="viewer"), dict(base, number=2),
                dict(base, number=3, identity="SECOND")]
        snapshot = Path(pulls_config.config_path()).with_name("my-prs.json")
        snapshot.write_text(json.dumps(dict(prs=rows)))
        with patch.object(own_prep, "RAILS", self.detect.load_rails()), \
                patch.object(own_prep, "data_path", side_effect=lambda rel: snapshot.parent / Path(rel).name), \
                patch.object(own_prep, "events", return_value=[]), patch.object(own_prep.subprocess, "run") as emit:
            emit.return_value.returncode = 0
            self.assertEqual(own_prep.main(), 0)
            emit.assert_called_once()
            payload = json.loads(emit.call_args.args[0][-1])
            self.assertEqual((payload["pr"], payload["login"], payload["rail"]), (3, "second", "example-second"))
        with patch.object(auto_conflicts, "events", return_value=[]), patch.object(auto_conflicts.subprocess, "run") as run:
            run.return_value.stdout = str(snapshot)
            run.return_value.returncode = 0
            self.assertEqual(auto_conflicts.main(), 0)
            self.assertEqual(run.call_count, 2)  # One snapshot path lookup and one event.
            self.assertEqual(json.loads(run.call_args.args[0][-1])["pr"], 3)

    def test_retry_uses_only_final_head_and_keeps_approval_feedback(self):
        ident, = self.mine.load_identities()
        first = dict(sample(CHECK), mergeable="UNKNOWN")
        last = sample(dict(CHECK, name="review"), head=OTHER, oid=OTHER)
        with patch.object(self.mine, "gh_graphql", side_effect=[[first], [last]]) as read, \
                patch.object(self.mine.time, "sleep"):
            row, = self.mine.collect(ident)
            self.assertEqual(read.call_count, 2)
            self.assertEqual((row["head_sha"], row["next"]["step"], row["on_me"]), (OTHER, "verify", False))
            self.assertNotEqual(row["state"], "mergeable")
        last["reviews"]["nodes"][0]["bodyText"] = "One suggestion"
        with patch.object(self.mine, "gh_graphql", return_value=[last]):
            row, = self.mine.collect(ident)
            self.assertTrue(row["approved_with_comments"])
            self.assertEqual((row["feedback_unhandled"], row["next"]["step"], row["on_me"]), (1, "feedback", True))

    def test_workflow_evidence_is_scoped_to_identity_pr_attempt_and_head(self):
        ident, = self.mine.load_identities()
        ident["repos"]["example/client"].update(ci_workflow="build.yml", ci_checks=["tests"])
        meta = dict(id=1, path=".github/workflows/build.yml", state="active")
        run = dict(workflow_id=1, run_number=1, id=2, run_attempt=3, event="pull_request",
                   pull_requests=[dict(number=1, head=dict(sha=HEAD))], head_sha=HEAD,
                   status="completed", conclusion="success")
        job = dict(name="tests", head_sha=HEAD, run_id=2, run_attempt=3, status="completed", conclusion="success")

        def sweep(metadata=meta, latest=run, check=job, total=1, pr=None):
            def get(rail, api, path):
                self.assertEqual((rail["me"], api), ("viewer", "api"))
                self.assertTrue(path.startswith("repos/example/client/actions/"))
                if path.endswith("workflows/build.yml"):
                    return json.dumps(metadata)
                if "/workflows/1/runs?" in path:
                    self.assertIn("head_sha=" + HEAD, path)
                    return json.dumps(dict(total_count=total, workflow_runs=[latest]))
                self.assertIn("/runs/2/attempts/3/jobs?", path)
                return json.dumps(dict(total_count=1, jobs=[check]))

            with patch.object(self.detect, "gh", side_effect=get), \
                    patch.object(self.mine, "gh_graphql", return_value=[pr or sample(CHECK)]):
                row, = self.mine.collect(ident)
                self.assertEqual(row["on_me"], row["next"]["step"] not in steps.WAIT_STEPS)
                return row["next"]["step"]

        self.assertEqual(sweep(), "merge")
        for state in ("disabled_manually", "disabled_inactivity"):
            self.assertEqual(sweep(dict(meta, state=state)), "ci_off")
            self.assertEqual(sweep(dict(meta, state=state), latest=dict(run, conclusion="failure")), "ci")
        for bad in (None, {}, dict(meta, state="deleted"), dict(meta, path=".github/workflows/other.yml")):
            self.assertEqual(sweep(bad), "verify")
        for bad in (dict(run, head_sha=OTHER), dict(run, workflow_id=2), dict(run, pull_requests=[]),
                    dict(run, event="push"), dict(run, conclusion="skipped")):
            self.assertEqual(sweep(latest=bad), "verify")
        for bad in (dict(job, name="review"), dict(job, head_sha=OTHER), dict(job, run_attempt=1),
                    dict(job, conclusion="skipped")):
            self.assertEqual(sweep(check=bad), "verify")
        self.assertEqual(sweep(total=2), "verify")
        self.assertEqual(sweep(latest=dict(run, status="in_progress")), "checks")
        self.assertEqual(sweep(pr=sample(dict(CHECK, name="review"))), "verify")
        config = ident["repos"]["example/client"]
        config["ci_checks"] = []
        both = sample(CHECK, dict(CHECK, name="build"))
        self.assertEqual(sweep(pr=both), "merge")
        self.assertEqual(sweep(pr=both, check=dict(job, name="unrelated")), "verify")
        config["ci_checks"] = ["build", "tests"]
        self.assertEqual(sweep(pr=both), "verify")

    def test_null_aggregate_does_not_hide_requested_changes(self):
        ident, = self.mine.load_identities()
        pr = dict(sample(CHECK), reviewDecision=None)
        pr["latestReviews"]["nodes"].append(dict(state="CHANGES_REQUESTED", author=dict(login="other"),
                                                 commit=dict(oid=HEAD)))
        with patch.object(self.mine, "gh_graphql", return_value=[pr]):
            row, = self.mine.collect(ident)
            self.assertEqual(row["next"]["step"], "address")
            self.assertNotEqual(row["state"], "mergeable")

    def test_queue_streams_snapshot_and_counts_overdue_followups(self):
        spec = importlib.util.spec_from_file_location("pulls_queue", SCRIPTS / "queue.py")
        queue = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(queue)
        rows = []
        for i, updates in enumerate([{}, dict(assigned=False), dict(reviewed_current=True),
                                     dict(reviewed_current=True, updated_at="2000-01-01T00:00:00Z")]):
            row = dict(number=i, assigned=True, reviewed_current=False, repo_slug="client", folder="client")
            row.update(updates)
            row["next"] = steps.review_step(row)
            rows.append(row)
        with patch.object(queue, "collect", return_value=(rows, True)), patch.object(queue, "prune", return_value=0), \
                patch.object(queue.subprocess, "run") as run:
            run.return_value.returncode = 0
            self.assertEqual(queue.main(), 0)
            write, emit = run.call_args_list
            self.assertEqual(write.args[0][-2:], ["--from", "-"])
            doc = json.loads(write.kwargs["input"])
            self.assertEqual(doc["counts"], dict(total=4, on_me=2, pool=1, reviewed=2))
            self.assertEqual(json.loads(emit.args[0][-1])["on_me"], 2)
