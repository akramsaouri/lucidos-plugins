"""Exercise the actual sweep and manual entry points with synthetic GitHub data."""
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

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
                   dict(sample(CHECK), local_ci=True), dict(sample(CHECK), ci_checks=["suite"])):
            self.assertIsNone(steps.head_ci(pr), pr)
        pr = dict(sample(CHECK, dict(CHECK, name="suite")), ci_checks=["tests", "suite"])
        self.assertEqual(steps.head_ci(pr), "SUCCESS")
        pr["commits"]["nodes"][0]["commit"]["statusCheckRollup"]["contexts"]["pageInfo"]["hasNextPage"] = True
        self.assertIsNone(steps.head_ci(pr))
        for state in ("PENDING", "FAILURE"):
            self.assertEqual(steps.head_ci(dict(sample(state=state), local_ci=True)), state)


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
                    dict(repos=[dict(name="client", local_ci=True, ci_checks=["test"])])):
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
