"""Synthetic parity tests for both snapshot generations, the widget and the live merge gate."""
from datetime import datetime, timezone
import json
from pathlib import Path
import re
import subprocess
import sys
import textwrap
import unittest

sys.dont_write_bytecode = True
PLUGIN = Path(__file__).resolve().parents[2] / "pulls"
sys.path.insert(0, str(PLUGIN / "triggers/review-prep-work-prs/scripts"))
import steps

APP = (PLUGIN / "apps/review-cockpit/index.html").read_text()
WIDGET = (PLUGIN / "apps/pulls-glance/index.html").read_text()
HEAD = "a" * 40
OTHER = HEAD[:7] + "b" * 33
GREEN = dict(identity="viewer", repo="example/client", number=1, review_decision="APPROVED", mergeable="MERGEABLE",
             head_sha=HEAD, sha7=HEAD[:7], ci_head=HEAD, ci="SUCCESS", ci_checks=["tests"])
PROOF = dict(file="build.yml", workflow_id=1, repo=GREEN["repo"], number=1, state="active",
             head_sha=HEAD, run_id=2, attempt=3, checks=["tests"], result="SUCCESS")
ACTIVE = dict(GREEN, ci_workflow="build.yml", workflow=PROOF)
OFF = dict(ACTIVE, workflow=dict(PROOF, state="disabled_manually", result=None))
NOW = datetime(2000, 2, 1, tzinfo=timezone.utc)
OLD = "2000-01-01T00:00:00Z"


def block(src):
    return textwrap.dedent(src.split("/* STEPS:BEGIN */")[1].split("/* STEPS:END */")[0]).strip()


def node(source, data):
    result = subprocess.run(["node", "-e", source], input=json.dumps(data), text=True, capture_output=True)
    if result.returncode:
        raise AssertionError(result.stderr)


class StepsTest(unittest.TestCase):
    def test_sweep_app_and_widget_agree(self):
        self.assertEqual(block(APP), block(WIDGET))
        cases = []

        def add(want, row, review=False):
            got = (steps.review_step if review else steps.mine_step)(row, NOW)
            self.assertEqual(want, got["step"], row)
            cases.append(dict(row=row, review=review, got=got, todo=want not in steps.WAIT_STEPS))

        for step, updates in [
            ("merge", {}), ("verify", dict(mergeable="UNKNOWN")), ("verify", dict(ci=None)),
            ("verify", dict(ci_head=OTHER)), ("verify", dict(head_sha=None)),
            ("verify", dict(ci_checks=["review"])), ("verify", dict(ci_checks=[])),
            ("merge", dict(ci_checks=["Build Preview"])), ("verify", dict(ci_checks=["Preview review"])),
            ("verify", dict(ci_checks=[" "])), ("feedback", dict(feedback_unhandled=1)), ("checks", dict(ci="PENDING")),
            ("merge_unreviewed", dict(review_decision=None, has_reviewers=False)),
            ("request", dict(review_decision=None)), ("waiting", dict(review_decision=None, waiting_on=["team"])),
            ("nudge", dict(review_decision=None, waiting_on=["team"], updated_at=OLD)),
            # require_ci off: no CI result stops blocking Merge; failed, running and unknown still do.
            ("merge", dict(ci=None, ci_checks=[], require_ci=False)), ("ci", dict(ci="FAILURE", require_ci=False)),
            ("checks", dict(ci="PENDING", require_ci=False)),
            ("verify", dict(ci=None, mergeable="UNKNOWN", require_ci=False)),
            ("merge_unreviewed", dict(ci=None, review_decision=None, has_reviewers=False, require_ci=False)),
            ("verify", dict(ci=None, require_ci=True)), ("verify", dict(ci=None, require_ci="false")),
        ]:
            add(step, dict(GREEN, **updates))
        add("verify", dict(sha7=HEAD[:7], ci="SUCCESS", review_decision="APPROVED", mergeable=True))
        add("merge", ACTIVE)
        for change in (dict(head_sha=OTHER), dict(repo="other/client"), dict(state="unknown"),
                       dict(file="other.yml"), dict(attempt=0), dict(number=2), dict(checks=["review"])):
            add("verify", dict(ACTIVE, workflow=dict(PROOF, **change)))
        for step, updates in [
            ("ci_off", {}), ("ci_off", dict(ci=None)), ("verify", dict(mergeable=None)),
            ("draft", dict(draft=True)), ("conflicts", dict(mergeable=False)),
            ("address", dict(unresolved_threads=1)), ("address", dict(changes_open=True)),
            ("rerequest", dict(stale_reviewers=[dict(login="reviewer")])),
            ("feedback", dict(feedback_unhandled=1)), ("ci", dict(ci="FAILURE")),
            ("checks", dict(ci="PENDING")), ("request", dict(review_decision=None)),
        ]:
            add(step, dict(OFF, **updates))
        add("ci_off", dict(OFF, workflow=dict(OFF["workflow"], state="disabled_inactivity")))
        add("review", {}, True)
        add("rereview", dict(my_review=dict(kind="comment")), True)
        add("pool", dict(assigned=False), True)
        add("answered", dict(reviewed_current=True, author="contributor"), True)
        add("nudge", dict(reviewed_current=True, updated_at=OLD), True)
        model = WIDGET[WIDGET.index("const BUCKETS ="):WIDGET.index("function asOf(")]
        node(model + """
const assert = require('node:assert/strict');
const {cases, stamp} = JSON.parse(require('fs').readFileSync(0));
const now = Date.parse(stamp);
for (const {row, review, got, todo} of cases) {
  const variants = [undefined, got];
  if (!review) variants.push({step:'merge'}, {step:'verify_local'}, {step:'ci_off'});
  for (const next of variants) {
    const p = {...row, next};
    const step = review ? (p.next || stepForReview(p, now)) : nextForMine(p, now);
    assert.deepEqual(step, got);
    const m = model(review ? [] : [p], review ? [p] : [], now);
    assert.equal(m.items.length, +todo);
    assert.equal(m.counts.merge, +['merge','merge_unreviewed'].includes(got.step));
    if (got.step === 'ci_off') assert.equal(mergeVerified(p), false);
  }
}
""", dict(cases=cases, stamp=NOW.isoformat()))

    def test_shipped_merge_request_log(self):
        # The app ships its own request-log test for in-app Merge (every method, refusal and cancel).
        r = subprocess.run(["node", str(PLUGIN / "apps/review-cockpit/tests/merge.test.mjs")],
                           text=True, capture_output=True)
        self.assertEqual(r.returncode, 0, r.stdout[-2000:] + r.stderr[-2000:])

    def test_findings_need_same_owner_and_full_head(self):
        joins = "\n".join(re.findall(r"function (?:sameReviewPr|sameReviewHead|ownerRepo)\(.*?\n}", APP, re.S))
        node(joins + """
const assert = require('node:assert/strict');
const {row, other} = JSON.parse(require('fs').readFileSync(0));
const pr = {...row, repo:'client', url:'https://github.com/example/client/pull/1'};
assert.ok(sameReviewPr(pr,row) && sameReviewHead(pr,row));
assert.ok(!sameReviewPr(pr,{...row,repo:'other/client'}));
assert.ok(!sameReviewPr(pr,{...row,number:2}));
assert.ok(!sameReviewHead(pr,{...row,head_sha:other}));
assert.ok(!sameReviewHead(pr,{...row,head_sha:null}));
""", dict(row=GREEN, other=OTHER))

    def test_manual_redo_of_unverified_short_head(self):
        prep = APP[APP.index("async function requestPrep("):APP.index("/* ---------- manual refresh")]
        node(prep + """
const assert = require('node:assert/strict');
const q = JSON.parse(require('fs').readFileSync(0));
const PREPPING = new Map(), prepKey = () => 'key', shortRepo = () => 'client', render = () => {};
let confirmation, sent, accept;
const lucidos = {ui:{confirm(opts){confirmation=opts;return accept},toast(){}},
  events:{emit(event,data){sent={event,data}}}};
(async()=>{
  for (const [prep,sha7,force] of [['pending',null,false],['prepped',q.sha7,true],
                                ['stale',q.sha7,true],['stale','bbbbbbb',false]]) {
    const row={prep,entry:{current:{pr:{sha7}}}};
    accept=false; sent=null;
    await requestPrep(q,row);
    assert.equal(sent,null);
    assert.equal(confirmation.message.includes('replaces'),force);
    accept=true;
    await requestPrep(q,row);
    assert.equal(sent.event,'ReviewPrepManualRequested');
    assert.equal(sent.data.force,force);
    assert.equal(sent.data.repo,q.repo);
  }
})().catch(e=>{console.error(e);process.exitCode=1});
""", GREEN)

    def test_activity_links_only_forward_supported_github_urls(self):
        links = APP[APP.index("function wireGitHubLinks()"):APP.index("function openAttrs(")]
        node(links + """
const assert = require('node:assert/strict');
let click, opened, prevented;
const window={addEventListener(_,f){click=f}},root={contains:()=>false},ON_HOST=true;
const openExternally = url => { opened=url };
wireGitHubLinks();
for(const href of ['https://github.com/example/client/pull/1#issuecomment-1',
  'https://example.com/docs','https://github.com.example.com/','https://github.com/example/client?q=a:b']) {
  opened=null; prevented=false;
  const a={closest:()=>true,getAttribute:()=>href,dataset:{}};
  click({button:0,target:{closest:()=>a},preventDefault(){prevented=true},stopPropagation(){}});
  const allowed=href.includes('#issuecomment-1');
  assert.equal(opened,allowed ? href : null);
  assert.equal(prevented,allowed);
}
""", {})

    def test_identity_precedes_owner_wide_repo_match(self):
        groups = APP[APP.index("function escapeRe("):APP.index("/* Read config.json")]
        select = APP[APP.index("function workspaceOf("):APP.index("/* ---------- opening a PR")]
        prep = APP[APP.index("function reviewRowKey("):APP.index("/* ---------- stranded")]
        wire = APP[APP.index("  root.querySelectorAll('[data-prep]')"):APP.index("  root.querySelectorAll('[data-own-prep]')")]
        node(groups + select + prep + """
const assert = require('node:assert/strict');
const ownerRepo = p => p.repo;
const listens = () => true;
const cfg = {github:{proxy:'fixture'},team:{reviewers:['reviewer']},
  groups:['one','two'].map(id=>({owner:'example',login:'account-'+id,repos:[id],in_app_merge:true}))};
const WORKSPACES = cfg.groups.map(g=>buildWorkspace(g,cfg));
assert.deepEqual(WORKSPACES.map(w=>w.id),['example-account-one','example-account-two']);
const p = {identity:'account-one',repo:'example/two'};
assert.equal(workspaceOf(p),'example-account-one');
assert.equal(workspaceOf({pr:p,repo:p.repo}),'example-account-one');
assert.equal(workspaceOf({...p,identity:'unknown'}),'other');
assert.equal(workspaceOf({...p,rail:'example-account-two'}),'example-account-two');
assert.equal(wsMeta('example-account-one').hasReviewers,true);
assert.equal(canPrep({...p,rail:'example-account-one'}),false);
assert.equal(canPrep({...p,rail:'example-account-two'}),true);
const prs=WORKSPACES.map(w=>({...p,number:1,rail:w.id,identity:w.id,head_sha:'a'.repeat(40)}));
assert.notEqual(reviewRowKey(prs[0]),reviewRowKey(prs[1]));
const QUEUE={prs}, reviewQueue=()=>prs.map(q=>({q}));
let click, selected;
const el={dataset:{prep:prepButtonKey(prs[1])},addEventListener(_,fn){click=fn}};
const root={querySelectorAll:()=>[el]},requestPrep=(q,row)=>{selected=row.q};
""" + wire + """
(async()=>{
  await click({stopPropagation(){}});
  assert.equal(selected,prs[1]);
  el.dataset.prep=prepButtonKey(prs[0]);
  selected=null;
  await click({stopPropagation(){}});
  assert.equal(selected,null);
})().catch(e=>{console.error(e);process.exitCode=1});
""", {})

    def test_merge_preflight_and_confirm(self):
        merge = APP[APP.index("let MERGING ="):APP.index("/* Ask the rail to review one PR")]
        node(block(APP) + "\n" + merge + """
const assert = require('node:assert/strict');
const {row, other, off} = JSON.parse(require('fs').readFileSync(0));
const sha = row.head_sha;
const ws = {id:'example',who:'viewer',hasReviewers:false, repos:[{full:row.repo,ci_workflow:row.ci_workflow}],inAppMerge:{proxy:'fixture'}};
const workspaceOf = () => 'example', wsMeta = () => current, isMe = () => false;
let current, update;
const loadConfig = async () => { current = update() };
const render = () => {}, resolveKey = () => 'test';
const pr = {state:'open', head:{sha}, mergeable:true, mergeable_state:'clean'};
const run = {id:2,run_attempt:3,run_number:1,head_sha:sha,event:'pull_request',workflow_id:1,
  pull_requests:[{number:1,head:{sha}}],status:'completed',conclusion:'success'};
const check = {name:'tests',head_sha:sha,status:'completed',conclusion:'success'};
const approval = {user:{login:'reviewer'},state:'APPROVED',commit_id:sha};
let answers, writes, confirms, ok;
const lucidos = {ui:{toast(){},confirm(opts){confirms++;assert.ok(opts.title.includes(row.repo));return ok}},events:{emit(){}},proxy:()=>({
  fetch:async (path,opts)=>{
    if (opts.method === 'PUT') writes.push(JSON.parse(opts.body));
    return {status:200,json:async()=>answers.shift()};
  }
})};
async function test({p=row,user='viewer',state='active',latest=run,checks=[check],reviews=[approval],
                     live=pr,confirm=true,expected=0,step='merge',policy=ws,
                     reload=()=>policy,confirmed=+(!confirm || expected>0)}={}) {
  current=policy; update=reload;
  // [] answers the stack read (GET /stacks?pull_request=): not in a stack.
  answers=[{login:user}, {permissions:{push:true},allow_squash_merge:true}, live, [], {id:1,path:'.github/workflows/build.yml',state},
    {total_count:1,workflow_runs:[latest]}, {total_count:checks.length,check_runs:checks},reviews,{merged:true}];
  writes=[]; confirms=0; ok=confirm; MERGING.clear();
  await requestMerge({...p,next:{step}});
  assert.equal(confirms,confirmed);
  assert.equal(writes.length,expected);
  if (expected) assert.equal(writes[0].sha,sha);
}
(async()=>{
  await test({expected:1});
  await test({confirm:false});
  await test({policy:{...ws,repos:[]}});
  await test({p:{...row,identity:'other'}});
  await test({p:{...row,identity:undefined}});
  const solo={p:{...row,review_decision:null,has_reviewers:false},step:'merge_unreviewed',reviews:[]};
  await test({...solo,expected:1});
  await test({...solo,policy:{...ws,hasReviewers:true}});
  await test({...solo,reload:()=>({...ws,hasReviewers:true})});
  await test({...solo,reload:()=>confirms ? {...ws,hasReviewers:true} : ws,confirmed:1});
  await test({reload:()=>confirms ? {...ws,inAppMerge:null} : ws,confirmed:1});
  const custom=['Build Preview'];
  const mapped={p:{...row,ci_checks:custom,workflow:{...row.workflow,checks:custom}},
    checks:[{...check,name:custom[0]}]};
  await test(mapped);
  await test({...mapped,policy:{...ws,repos:[{...ws.repos[0],ci_checks:custom}]},expected:1});
  await test({user:'another'});
  await test({p:off});
  await test({state:'disabled_manually'});
  await test({latest:{...run,run_attempt:4}});
  await test({live:{...pr,head:{sha:other}}});
  await test({reviews:[]});
  await test({reviews:[{...approval,commit_id:other}]});
  for(const checks of [[],[{...check,name:'review'}],[{...check,head_sha:other}],
      [{...check,conclusion:'skipped'}],[{...check,status:'in_progress'}],[{...check,conclusion:'failure'}]])
    await test({checks});
})().catch(e=>{console.error(e);process.exitCode=1});
""", dict(row=ACTIVE, other=OTHER, off=OFF))

    def test_activity_read_only_identity_and_fallback(self):
        activity = APP[APP.index("const ACTIVITY_QUERY"):APP.index("let ACTIVITY_SEQ")]
        node(activity + """
const assert = require('node:assert/strict');
const p = {identity:'viewer',repo:'example/client',number:1,
  feedback:[{kind:'review_body',review_state:'APPROVED',excerpt:'Saved suggestion'}]};
const ws = {who:'viewer'};
const workspaceOf = () => 'example', wsMeta = () => ws;
const esc = s => String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('"','&quot;');
const LINK_TARGET = '_blank';
const empty = {totalCount:0,nodes:[]};
const pr = {reviews:{totalCount:1,nodes:[{state:'APPROVED',body:'A suggestion'}]},
  comments:empty,reviewThreads:empty};
let login='other', calls=0;
async function ghFetch(proxy,path,opts) {
  calls++;
  assert.equal(proxy,'test');
  assert.equal(path,'/graphql');
  const {query,variables}=JSON.parse(opts.body);
  assert.ok(query.startsWith('query(') && !query.includes('mutation'));
  assert.deepEqual(variables,{owner:'example', name:'client', n:1});
  return {status:200,body:{data:{viewer:{login},repository:{pullRequest:pr}}}};
}
(async()=>{
  await assert.rejects(fetchActivity(p));
  assert.equal(calls,0);
  assert.equal(savedActivity(p).items[0].body,'Saved suggestion');
  ws.ghProxy='test';
  await assert.rejects(fetchActivity({...p,identity:'other'}));
  assert.equal(calls,0);
  await assert.rejects(fetchActivity(p));
  login=ws.who;
  const {items}=await fetchActivity(p);
  assert.equal(items[0].state,'APPROVED');
  assert.equal(items[0].body,'A suggestion');
  assert.doesNotMatch(mdHtml('<img src=x> [bad](javascript:alert(0))'), /<img|<a /);
})().catch(e=>{console.error(e);process.exitCode=1});
""", {})
