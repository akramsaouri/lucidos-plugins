// In-app Merge: request-log tests. Run with `node tests/merge.test.mjs`.
//
// Loads the app's inline script into a Node vm with `lucidos.proxy` stubbed by
// scripted GitHub replies, drives requestMerge() and asserts on the request log.
// Nothing here reaches GitHub or merges anything: every request lands in the stub.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const start = html.indexOf('<script>\n') + '<script>\n'.length;
const end = html.indexOf('(async function boot() {', start);
assert.ok(start > 8 && end > start, 'could not find the app script and its boot()');

const SHA = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const MERGE_SHA = 'c'.repeat(40);

/* Absorbs any DOM call made while the script's top level runs. */
function anything() {
  const fn = function () {};
  return new Proxy(fn, {
    get(_, k) {
      if (k === 'then') return undefined;
      if (k === Symbol.toPrimitive) return () => '';
      if (k === Symbol.iterator) return function* () {};
      if (k === 'length') return 0;
      return anything();
    },
    set: () => true,
    apply: () => anything(),
    construct: () => anything(),
  });
}

const baseConfig = () => ({
  schema: 'pulls/config/v1',
  me: ['octo'],
  github: { proxy: 'github' },
  team: { reviewers: ['bob'] },
  groups: [{ owner: 'acme', login: 'octo', in_app_merge: true,
    repos: [{ name: 'app', ci_checks: ['build'] }] }],
});

const baseRow = () => ({
  repo: 'acme/app', number: 7, title: 'Add thing', url: 'https://github.com/acme/app/pull/7',
  identity: 'octo', sha7: SHA.slice(0, 7), head_sha: SHA, base_ref: 'main', head_ref: 'feat',
  draft: false, mergeable: 'MERGEABLE', ci: 'SUCCESS', ci_head: SHA, ci_checks: ['build'],
  review_decision: 'APPROVED', approvals: ['bob'],
});

const baseGh = () => ({
  user: { login: 'octo' },
  repo: { full_name: 'acme/app', permissions: { push: true },
    allow_squash_merge: true, allow_rebase_merge: true, allow_merge_commit: true },
  pr: { number: 7, title: 'Add thing', merged: false, state: 'open', draft: false,
    head: { sha: SHA }, base: { ref: 'main' }, mergeable: true, mergeable_state: 'clean',
    requested_reviewers: [], requested_teams: [] },
  checks: { total_count: 1, check_runs: [{ name: 'build', status: 'completed', conclusion: 'success', head_sha: SHA }] },
  reviews: [{ user: { login: 'bob' }, state: 'APPROVED', commit_id: SHA, submitted_at: '2026-12-01T00:00:00Z' }],
  workflow: null,
  runs: null,
  put: { status: 200, body: { merged: true, sha: MERGE_SHA, message: 'Pull Request successfully merged' } },
  /* GET …/stacks?pull_request=7: a PR outside any stack reads as []. */
  stacks: [],
  /* PUT …/merge-async and the polls of its uuid, answered in order (the last repeats). */
  async: { put: { status: 202, body: { status: 'pending', details: { uuid: 'u-1', message: 'Merge request accepted' } } },
    polls: [{ status: 'merged', details: { message: 'Merged', sha: MERGE_SHA } }] },
});

/* One app instance per case, so module state (MERGING, CONFIG) never leaks. */
function run({ config = baseConfig(), row = baseRow(), gh = baseGh(), confirm = true, hooks = {} } = {}) {
  const log = [];
  const toasts = [];
  /* Every request, toast and event in order, to check what happens before what. */
  const timeline = [];
  const confirms = [];
  const events = [];
  const state = { config };
  const reply = (status, body) => ({ status, json: async () => body });
  const route = (path, init) => {
    if (hooks.route) {
      const r = hooks.route(path, init, log);
      if (r !== undefined) return r;
    }
    const method = init.method || 'GET';
    const ok = body => (body === null || body === undefined ? reply(404, { message: 'Not Found' }) : reply(200, body));
    if (method === 'PUT' && path === '/repos/acme/app/pulls/7/merge') return reply(gh.put.status, gh.put.body);
    if (method === 'PUT' && path === '/repos/acme/app/pulls/7/merge-async') return reply(gh.async.put.status, gh.async.put.body);
    if (method !== 'GET') return reply(405, { message: 'unexpected' });
    if (path === '/repos/acme/app/stacks?pull_request=7') {
      return gh.stacks && gh.stacks.status ? reply(gh.stacks.status, gh.stacks.body) : ok(gh.stacks);
    }
    if (path.startsWith('/repos/acme/app/pulls/7/merge-async/')) {
      const polls = gh.async.polls;
      return ok(polls.length > 1 ? polls.shift() : polls[0]);
    }
    if (path === '/user') return ok(gh.user);
    if (path === '/repos/acme/app') return ok(gh.repo);
    if (path === '/repos/acme/app/pulls/7') return ok(typeof gh.pr === 'function' ? gh.pr(log, init) : gh.pr);
    if (path === `/repos/acme/app/commits/${SHA}/check-runs?per_page=100`) return ok(gh.checks);
    if (path === '/repos/acme/app/pulls/7/reviews?per_page=100') return ok(gh.reviews);
    if (path === '/repos/acme/app/actions/workflows/11') return ok(gh.workflow);
    if (path === `/repos/acme/app/actions/workflows/11/runs?event=pull_request&head_sha=${SHA}&per_page=100`) return ok(gh.runs);
    return reply(404, { message: `unscripted ${path}` });
  };
  const lucidos = {
    proxy: name => ({
      fetch: async (path, init = {}) => {
        timeline.push(`${init.method || 'GET'} ${path}`);
        log.push({ proxy: name, method: init.method || 'GET', path, headers: init.headers || {},
          body: init.body === undefined ? undefined : JSON.parse(init.body) });
        return route(path, init);
      },
    }),
    data: { read: async p => {
      if (p === 'artifacts/review-cockpit/config.json') return JSON.stringify(state.config);
      throw Object.assign(new Error('not found'), { httpCode: 404 });
    } },
    ui: {
      toast: (message, tone, opts = {}) => { timeline.push(`toast ${message}`); toasts.push({ message, tone, title: opts.title }); },
      confirm: async opts => { confirms.push(opts); if (hooks.onConfirm) hooks.onConfirm(state); return confirm; },
    },
    events: { emit: async (type, payload) => { timeline.push(`event ${type}`); events.push({ type, payload }); } },
  };
  const ctx = {
    lucidos: new Proxy(lucidos, { get: (t, k) => (k in t ? t[k] : anything()) }),
    document: anything(), window: anything(), navigator: anything(), localStorage: anything(),
    sessionStorage: anything(), location: anything(), history: anything(), matchMedia: anything(),
    requestAnimationFrame: () => 0, cancelAnimationFrame: () => {}, IntersectionObserver: anything(),
    ResizeObserver: anything(), MutationObserver: anything(), getComputedStyle: anything(),
    HTMLElement: function () {}, Element: function () {}, Node: function () {}, CSS: { escape: s => s },
    console, URL, URLSearchParams, Intl, TextEncoder, TextDecoder, AbortController, structuredClone,
    /* MERGE_RECHECK_MS waits on a timer; don't make the tests wait for it. */
    setTimeout: fn => { queueMicrotask(fn); return 0; }, clearTimeout: () => {},
    setInterval: () => 0, clearInterval: () => {},
    __row: row,
  };
  vm.createContext(ctx);
  const src = html.slice(start, end) + `
    ;render = () => {};
    globalThis.__go = async () => {
      await loadConfig();
      MINE = { prs: [__row] };
      normaliseMineRow(__row);
      await requestMerge(__row);
      return { merging: [...MERGING.values()], canMerge: canMergeHere(__row), step: nextForMine(__row).step };
    };`;
  vm.runInContext(src, ctx, { filename: 'index.html' });
  state.tap = () => vm.runInContext('requestMerge(__row)', ctx);
  return ctx.__go().then(out => ({ ...out, log, toasts, confirms, events,
    puts: log.filter(r => r.method === 'PUT'),
    lastToast: toasts.at(-1)?.message || '', lastTitle: toasts.at(-1)?.title, timeline }));
}

const cases = [];
const test = (name, fn) => cases.push({ name, fn });
const withRepo = (patch, cfg = baseConfig()) => { Object.assign(cfg.groups[0].repos[0], patch); return cfg; };
const withGroup = (patch, cfg = baseConfig()) => { Object.assign(cfg.groups[0], patch); return cfg; };
const gh = patch => { const g = baseGh(); for (const [k, v] of Object.entries(patch)) g[k] = typeof v === 'function' && k !== 'pr' ? v(g[k]) : v; return g; };
const prWith = patch => ({ ...baseGh().pr, ...patch });

async function expectNoPut(name, opts, toastRe) {
  test(name, async () => {
    const r = await run(opts);
    assert.equal(r.puts.length, 0, `sent ${r.puts.length} PUT(s)`);
    assert.ok(!r.events.some(e => e.type === 'PrMergedFromPulls'), 'recorded a merge');
    if (toastRe) {
      assert.match(r.lastToast, toastRe);
      assert.equal(r.lastTitle, 'Not merged', `toast title was ${r.lastTitle}`);
    }
    assert.ok(r.toasts.every(t => !/—/.test(`${t.title || ''} ${t.message}`)), 'an em dash in a toast');
    const live = r.merging.filter(m => m.phase !== 'merged');
    assert.equal(live.length, 0, 'button not given back');
    return r;
  });
}

/* ---------- happy paths: exactly one PUT, right body ---------- */

const METHODS = [
  ['squash', 'Squash and merge', { merge_method: 'squash', sha: SHA, commit_title: 'Add thing (#7)' }],
  ['rebase', 'Rebase and merge', { merge_method: 'rebase', sha: SHA }],
  ['merge', 'Create a merge commit', { merge_method: 'merge', sha: SHA, commit_title: 'Add thing (#7)' }],
];
for (const [method, label, body] of METHODS) {
  test(`happy path: repo merge_method=${method} sends one PUT with the right body`, async () => {
    const r = await run({ config: withRepo({ merge_method: method }) });
    assert.equal(r.puts.length, 1);
    assert.deepEqual(r.puts[0].body, body);
    assert.equal(r.puts[0].proxy, 'github');
    assert.equal(r.puts[0].path, '/repos/acme/app/pulls/7/merge');
    assert.ok(r.log.every(x => x.headers['User-Agent']), 'a request went without a User-Agent');
    assert.ok(r.log.some(x => x.method === 'GET' && x.path === '/repos/acme/app'), 'repo settings not read');
    assert.equal(r.confirms.length, 1);
    const c = r.confirms[0];
    assert.equal(c.okLabel, label);
    assert.ok(c.title.includes(label) && c.title.includes('into main'), c.title);
    assert.ok(c.message.includes(label) && c.message.includes('main'), c.message);
    const rec = r.events.find(e => e.type === 'PrMergedFromPulls');
    assert.ok(rec, 'no PrMergedFromPulls');
    assert.equal(rec.payload.merge_method, method);
    assert.equal(rec.payload.merge_sha, MERGE_SHA);
    assert.equal(r.merging[0]?.phase, 'merged');
  });
}

test('fallback: no merge_method anywhere squashes', async () => {
  const r = await run();
  assert.equal(r.puts.length, 1);
  assert.deepEqual(r.puts[0].body, { merge_method: 'squash', sha: SHA, commit_title: 'Add thing (#7)' });
});

test('fallback: group merge_method applies when the repo has none', async () => {
  const r = await run({ config: withGroup({ merge_method: 'rebase' }) });
  assert.equal(r.puts.length, 1);
  assert.deepEqual(r.puts[0].body, { merge_method: 'rebase', sha: SHA });
});

test('precedence: repo merge_method beats the group one', async () => {
  const r = await run({ config: withRepo({ merge_method: 'merge' }, withGroup({ merge_method: 'rebase' })) });
  assert.equal(r.puts.length, 1);
  assert.equal(r.puts[0].body.merge_method, 'merge');
});

test('happy path with a required workflow still sends one PUT', async () => {
  const cfg = withRepo({ ci_workflow: 'ci.yml', merge_method: 'rebase' });
  const row = { ...baseRow(), ci_workflow: 'ci.yml', workflow: { file: 'ci.yml', workflow_id: 11, repo: 'acme/app',
    number: 7, head_sha: SHA, state: 'active', result: 'SUCCESS', run_id: 99, attempt: 1, checks: ['build'] } };
  const g = gh({
    workflow: { id: 11, path: '.github/workflows/ci.yml', state: 'active' },
    runs: { total_count: 1, workflow_runs: [{ id: 99, run_number: 5, run_attempt: 1, head_sha: SHA, event: 'pull_request',
      workflow_id: 11, status: 'completed', conclusion: 'success', pull_requests: [{ number: 7, head: { sha: SHA } }] }] },
  });
  const r = await run({ config: cfg, row, gh: g });
  assert.equal(r.puts.length, 1, r.lastToast);
  assert.deepEqual(r.puts[0].body, { merge_method: 'rebase', sha: SHA });
});

test('a second tap while the first is at the confirm sends nothing more', async () => {
  const r = await run({ hooks: { onConfirm: s => { s.tap(); } } });
  assert.equal(r.puts.length, 1);
  assert.equal(r.confirms.length, 1);
  assert.equal(r.log.filter(x => x.path === '/user').length, 1);
});

/* ---------- new refusals ---------- */

for (const [method, flag, label] of [['squash', 'allow_squash_merge', 'Squash and merge'],
  ['rebase', 'allow_rebase_merge', 'Rebase and merge'], ['merge', 'allow_merge_commit', 'Create a merge commit']]) {
  expectNoPut(`refuses ${method} when the repo has ${flag}=false`,
    { config: withRepo({ merge_method: method }), gh: gh({ repo: r => ({ ...r, [flag]: false }) }) },
    new RegExp(`doesn't allow "${label}"`));
  expectNoPut(`refuses ${method} when ${flag} is missing from the repo read`,
    { config: withRepo({ merge_method: method }), gh: gh({ repo: r => { const c = { ...r }; delete c[flag]; return c; } }) },
    /doesn't allow/);
}
expectNoPut('refuses when permissions.push is false',
  { gh: gh({ repo: r => ({ ...r, permissions: { push: false, pull: true } }) }) }, /can't push to acme\/app/);
expectNoPut('refuses when permissions are missing',
  { gh: gh({ repo: r => ({ ...r, permissions: undefined }) }) }, /can't push/);
expectNoPut('refuses when the repo read fails', { gh: gh({ repo: null }) }, /Couldn't read acme\/app from GitHub/);
expectNoPut('refuses an unknown merge_method by name', { config: withRepo({ merge_method: 'fast-forward' }) },
  /merge_method "fast-forward"/);
expectNoPut('refuses a non-string merge_method', { config: withGroup({ merge_method: 42 }) }, /merge_method "42"/);
expectNoPut('refuses a prototype-key merge_method', { config: withRepo({ merge_method: 'constructor' }) },
  /merge_method "constructor"/);
expectNoPut('cancel at the confirm sends no PUT', { confirm: false });
expectNoPut('merge_method changed while the confirm was open',
  { hooks: { onConfirm: s => { s.config = withRepo({ merge_method: 'rebase' }); } } }, /settings changed/);
expectNoPut('in_app_merge turned off while the confirm was open',
  { hooks: { onConfirm: s => { s.config = withGroup({ in_app_merge: false }); } } }, /settings changed/);

/* ---------- every existing refusal still sends zero PUTs ---------- */

expectNoPut('wrong proxy login', { gh: gh({ user: { login: 'mallory' } }) }, /different GitHub account/);
expectNoPut('/user read fails', { gh: gh({ user: null }) }, /Couldn't read the PR/);
expectNoPut('network error during the pre-flight',
  { hooks: { route: p => { if (p === '/user') throw new Error('offline'); } } }, /Couldn't reach GitHub/);
test('already merged: shows Merged, sends no PUT, records nothing', async () => {
  const r = await run({ gh: gh({ pr: prWith({ merged: true, state: 'closed' }) }) });
  assert.equal(r.puts.length, 0);
  assert.ok(!r.events.some(e => e.type === 'PrMergedFromPulls'));
  assert.equal(r.lastToast, 'Already merged');
});
expectNoPut('closed PR', { gh: gh({ pr: prWith({ state: 'closed' }) }) }, /is closed/);
expectNoPut('draft PR', { gh: gh({ pr: prWith({ draft: true }) }) }, /is a draft/);
expectNoPut('head moved', { gh: gh({ pr: prWith({ head: { sha: OLD } }) }) }, /New commits landed/);
expectNoPut('mergeable still null after the recheck', { gh: gh({ pr: prWith({ mergeable: null }) }) }, /still checking/);
for (const st of ['dirty', 'blocked', 'behind', 'unknown', 'has_hooks']) {
  expectNoPut(`mergeable_state ${st}`, { gh: gh({ pr: prWith({ mergeable_state: st }) }) }, /\S/);
}
expectNoPut('mergeable false', { gh: gh({ pr: prWith({ mergeable: false, mergeable_state: 'clean' }) }) }, /\S/);
expectNoPut('no check runs', { gh: gh({ checks: { total_count: 0, check_runs: [] } }) }, /No checks have reported/);
expectNoPut('truncated check runs', { gh: gh({ checks: c => ({ ...c, total_count: 101 }) }) }, /more checks than one read/);
expectNoPut('failed check', { gh: gh({ checks: c => ({ ...c, check_runs: [{ ...c.check_runs[0], conclusion: 'failure' }] }) }) },
  /build failed/);
expectNoPut('running check', { gh: gh({ checks: c => ({ ...c, check_runs: [{ ...c.check_runs[0], status: 'in_progress', conclusion: null }] }) }) },
  /still running/);
expectNoPut('snapshot check missing from the live read',
  { gh: gh({ checks: c => ({ ...c, check_runs: [{ ...c.check_runs[0], name: 'lint' }] }) }) }, /verified CI checks/);
expectNoPut('check run on another head', { gh: gh({ checks: c => ({ ...c, check_runs: [{ ...c.check_runs[0], head_sha: OLD }] }) }) },
  /verified CI checks/);
expectNoPut('unstable with passing runs', { gh: gh({ pr: prWith({ mergeable_state: 'unstable' }) }) }, /isn't passing/);
expectNoPut('review history truncated', { gh: gh({ reviews: Array.from({ length: 100 }, () => ({ user: { login: 'x' }, state: 'COMMENTED' })) }) },
  /complete review history/);
expectNoPut('review read not an array', { gh: gh({ reviews: { message: 'odd' } }) }, /complete review history/);
expectNoPut('changes requested', { gh: gh({ reviews: r => [...r, { user: { login: 'eve' }, state: 'CHANGES_REQUESTED',
  commit_id: SHA, submitted_at: '2026-12-02T00:00:00Z' }] }) }, /eve requested changes/);
expectNoPut('approval on an earlier commit', { gh: gh({ reviews: r => [{ ...r[0], commit_id: OLD }] }) }, /approved an earlier commit/);
expectNoPut('nobody approved', { gh: gh({ reviews: [] }) }, /Nobody has approved/);
expectNoPut('waiting on a requested reviewer',
  { gh: gh({ reviews: [], pr: prWith({ requested_reviewers: [{ login: 'carol' }] }) }) }, /Waiting on carol/);
expectNoPut('my own approval does not count',
  { gh: gh({ reviews: [{ user: { login: 'octo' }, state: 'APPROVED', commit_id: SHA, submitted_at: '2026-12-01T00:00:00Z' }] }) },
  /Nobody has approved/);
expectNoPut('repo not listed for this group', { config: withRepo({ name: 'other' }) });
expectNoPut('in_app_merge off', { config: withGroup({ in_app_merge: false }) });
expectNoPut('no proxy configured', { config: { ...baseConfig(), github: {} } });
expectNoPut('row CI not verified', { row: { ...baseRow(), ci_head: OLD } });
expectNoPut('required workflow inactive', {
  config: withRepo({ ci_workflow: 'ci.yml' }),
  row: { ...baseRow(), ci_workflow: 'ci.yml', workflow: { file: 'ci.yml', workflow_id: 11, repo: 'acme/app', number: 7,
    head_sha: SHA, state: 'active', result: 'SUCCESS', run_id: 99, attempt: 1, checks: ['build'] } },
  gh: gh({ workflow: { id: 11, path: '.github/workflows/ci.yml', state: 'disabled_manually' } }),
}, /required GitHub workflow is unavailable/);
expectNoPut('required workflow run changed', {
  config: withRepo({ ci_workflow: 'ci.yml' }),
  row: { ...baseRow(), ci_workflow: 'ci.yml', workflow: { file: 'ci.yml', workflow_id: 11, repo: 'acme/app', number: 7,
    head_sha: SHA, state: 'active', result: 'SUCCESS', run_id: 99, attempt: 1, checks: ['build'] } },
  gh: gh({ workflow: { id: 11, path: '.github/workflows/ci.yml', state: 'active' },
    runs: { total_count: 1, workflow_runs: [{ id: 100, run_number: 6, run_attempt: 1, head_sha: SHA, event: 'pull_request',
      workflow_id: 11, status: 'completed', conclusion: 'success', pull_requests: [{ number: 7, head: { sha: SHA } }] }] } }),
}, /Required CI changed/);

/* ---------- require_ci: the switch that lets "no CI result" merge ---------- */

/* What a PR looks like with GitHub CI turned off: no rollup, no checks, no runs. */
const noCiRow = () => ({ ...baseRow(), ci: null, ci_head: null, ci_checks: null });
const noCiConfig = (top, group) => {
  const cfg = withRepo({ ci_checks: undefined });
  delete cfg.groups[0].repos[0].ci_checks;
  if (top !== undefined) cfg.require_ci = top;
  if (group !== undefined) cfg.groups[0].require_ci = group;
  return cfg;
};
const noRuns = () => gh({ checks: { total_count: 0, check_runs: [] } });

test('require_ci false + no CI: Merge step, one PUT, confirm says no checks ran', async () => {
  const r = await run({ config: noCiConfig(false), row: noCiRow(), gh: noRuns() });
  assert.equal(r.step, 'merge');
  assert.equal(r.canMerge, true);
  assert.equal(r.puts.length, 1, r.lastToast);
  assert.deepEqual(r.puts[0].body, { merge_method: 'squash', sha: SHA, commit_title: 'Add thing (#7)' });
  assert.match(r.confirms[0].message, /Approved by bob on this commit · no checks ran\./);
  assert.ok(r.events.some(e => e.type === 'PrMergedFromPulls'));
});

test('require_ci false on the group beats a top-level true', async () => {
  const r = await run({ config: noCiConfig(true, false), row: noCiRow(), gh: noRuns() });
  assert.equal(r.step, 'merge');
  assert.equal(r.puts.length, 1, r.lastToast);
});

test('require_ci false + no CI with a workflow configured skips the workflow proof', async () => {
  const cfg = noCiConfig(false);
  cfg.groups[0].repos[0].ci_workflow = 'ci.yml';
  const row = { ...noCiRow(), ci_workflow: 'ci.yml', workflow: { file: 'ci.yml', workflow_id: 11, repo: 'acme/app',
    number: 7, head_sha: SHA, state: 'disabled_manually', result: null } };
  const r = await run({ config: cfg, row, gh: noRuns() });
  assert.equal(r.step, 'merge');
  assert.equal(r.puts.length, 1, r.lastToast);
  assert.ok(!r.log.some(x => x.path.includes('/actions/')), 'read the workflow anyway');
});

test('require_ci false + failing CI on the row: Fix CI, no PUT', async () => {
  const r = await run({ config: noCiConfig(false), row: { ...noCiRow(), ci: 'FAILURE' }, gh: noRuns() });
  assert.equal(r.step, 'ci');
  assert.equal(r.puts.length, 0);
  assert.equal(r.log.length, 0, 'reached GitHub for a row that is not a Merge');
});
expectNoPut('require_ci false + a live failing check refuses',
  { config: noCiConfig(false), row: noCiRow(),
    gh: gh({ checks: c => ({ ...c, check_runs: [{ ...c.check_runs[0], conclusion: 'failure' }] }) }) },
  /build failed/);
expectNoPut('require_ci false + a live running check refuses',
  { config: noCiConfig(false), row: noCiRow(),
    gh: gh({ checks: c => ({ ...c, check_runs: [{ ...c.check_runs[0], status: 'in_progress', conclusion: null }] }) }) },
  /still running/);
expectNoPut('require_ci false + a check run on another head refuses',
  { config: noCiConfig(false), row: noCiRow(),
    gh: gh({ checks: c => ({ ...c, check_runs: [{ ...c.check_runs[0], head_sha: OLD }] }) }) },
  /verified CI checks/);
expectNoPut('require_ci false still refuses an unapproved head',
  { config: noCiConfig(false), row: noCiRow(), gh: gh({ checks: { total_count: 0, check_runs: [] }, reviews: [] }) },
  /Nobody has approved/);
expectNoPut('require_ci false still refuses a head that moved',
  { config: noCiConfig(false), row: noCiRow(),
    gh: gh({ checks: { total_count: 0, check_runs: [] }, pr: prWith({ head: { sha: OLD } }) }) },
  /New commits landed/);
expectNoPut('require_ci false still refuses unstable',
  { config: noCiConfig(false), row: noCiRow(),
    gh: gh({ checks: { total_count: 0, check_runs: [] }, pr: prWith({ mergeable_state: 'unstable' }) }) },
  /isn't passing/);
expectNoPut('require_ci turned back on while the confirm was open',
  { config: noCiConfig(false), row: noCiRow(), gh: noRuns(),
    hooks: { onConfirm: s => { s.config = noCiConfig(true); } } }, /settings changed/);
test('require_ci turned back on mid-confirm refuses even when the row has passing CI', async () => {
  const r = await run({ config: withGroup({ require_ci: false }),
    hooks: { onConfirm: s => { s.config = withGroup({ require_ci: true }); } } });
  assert.equal(r.puts.length, 0);
  assert.match(r.lastToast, /settings changed/);
});

for (const [label, top, group] of [['absent', undefined, undefined], ['true', true, undefined],
  ['"false" as a string', 'false', undefined], ['group true over top-level false', false, true]]) {
  test(`require_ci ${label} + no CI: verify, no Merge, no GitHub call`, async () => {
    const r = await run({ config: noCiConfig(top, group), row: noCiRow(), gh: noRuns() });
    assert.equal(r.step, 'verify');
    assert.equal(r.canMerge, false);
    assert.equal(r.puts.length, 0);
    assert.equal(r.log.length, 0);
  });
}
test('require_ci true keeps refusing a head with no check runs', async () => {
  const r = await run({ config: withGroup({ require_ci: true }), gh: noRuns() });
  assert.equal(r.puts.length, 0);
  assert.match(r.lastToast, /No checks have reported/);
});
test('require_ci true with passing CI still merges as before', async () => {
  const r = await run({ config: withGroup({ require_ci: true }) });
  assert.equal(r.step, 'merge');
  assert.equal(r.puts.length, 1);
  assert.match(r.confirms[0].message, /build passed/);
});

/* ---------- after the PUT: one PUT, never more ---------- */

test('PUT 409 refuses after exactly one PUT', async () => {
  const r = await run({ gh: gh({ put: { status: 409, body: { message: 'Head branch was modified' } } }) });
  assert.equal(r.puts.length, 1);
  assert.match(r.lastToast, /branch moved/);
  assert.ok(!r.events.some(e => e.type === 'PrMergedFromPulls'));
});
test('PUT 405 (method not allowed) refuses after exactly one PUT', async () => {
  const r = await run({ config: withRepo({ merge_method: 'rebase' }),
    gh: gh({ put: { status: 405, body: { message: 'Rebase merges are not allowed on this repository.' } } }) });
  assert.equal(r.puts.length, 1);
  assert.match(r.lastToast, /Rebase merges are not allowed/);
});
test('lost PUT answer re-reads the PR and records the merge with its method', async () => {
  let putSeen = false;
  const r = await run({
    config: withRepo({ merge_method: 'merge' }),
    hooks: { route: (p, init) => {
      if (init.method === 'PUT') { putSeen = true; throw new Error('aborted'); }
      if (putSeen && p === '/repos/acme/app/pulls/7') return { status: 200, json: async () => ({ merged: true, merge_commit_sha: MERGE_SHA }) };
    } },
  });
  assert.equal(r.puts.length, 1);
  const rec = r.events.find(e => e.type === 'PrMergedFromPulls');
  assert.equal(rec?.payload.merge_method, 'merge');
});

/* ---------- GitHub native stacks: PUT …/merge-async, bottom-up only ---------- */

/* A stack's list entry as GitHub returns it (real shape, read 2026-12-30). */
const entry = (number, ref, merged_at = null) => ({ number, state: merged_at ? 'closed' : 'open', draft: false,
  merged_at, head: { ref, sha: number === 7 ? SHA : OLD } });
const stackOf = (...prs) => [{ id: 1, number: 90, node_id: 'PRS_x', url: 'https://api.github.com/repos/acme/app/stacks/90',
  base: { ref: 'main' }, open: true, created_at: '2026-12-29T15:30:36Z', pull_requests: prs }];
/* #7 is the bottom of the stack: it targets main, #8 sits on it. */
const bottomStack = () => stackOf(entry(7, 'feat'), entry(8, 'feat-2'));
/* The PR re-read answers merged once a merge request went out. Like GitHub, a
 * read on API version 2026-03-10 has no merge_commit_sha at all. */
const mergedAfterPut = (log, init = {}) => {
  if (!log.some(x => x.method === 'PUT')) return baseGh().pr;
  const pr = { ...baseGh().pr, merged: true, state: 'closed', merge_commit_sha: MERGE_SHA };
  if ((init.headers || {})['X-GitHub-Api-Version'] === '2026-03-10') delete pr.merge_commit_sha;
  return pr;
};
const asyncPuts = r => r.puts.filter(x => x.path === '/repos/acme/app/pulls/7/merge-async');
const polls = r => r.log.filter(x => x.path.startsWith('/repos/acme/app/pulls/7/merge-async/'));

test('not stacked: the stack read sends API version 2026-03-10 and the merge stays on PUT …/merge', async () => {
  const r = await run();
  const read = r.log.find(x => x.path === '/repos/acme/app/stacks?pull_request=7');
  assert.ok(read, 'no stack read');
  assert.equal(read.headers['X-GitHub-Api-Version'], '2026-03-10');
  assert.equal(r.puts.length, 1);
  assert.equal(r.puts[0].path, '/repos/acme/app/pulls/7/merge');
});

for (const [method, body] of METHODS.map(([m, , b]) => [m, b])) {
  test(`stacked bottom PR, ${method}: one PUT …/merge-async, polls to merged, records the merge`, async () => {
    const r = await run({ config: withRepo({ merge_method: method }), gh: gh({ stacks: bottomStack(), pr: mergedAfterPut }) });
    assert.equal(r.puts.length, 1, r.lastToast);
    const put = asyncPuts(r)[0];
    assert.ok(put, `PUT went to ${r.puts[0].path}`);
    assert.deepEqual(put.body, { ...body, merge_action: 'direct_merge' });
    assert.equal(put.headers['X-GitHub-Api-Version'], '2026-03-10');
    assert.ok(put.headers['User-Agent'], 'no User-Agent');
    assert.equal(polls(r).length, 1);
    assert.equal(polls(r)[0].path, '/repos/acme/app/pulls/7/merge-async/u-1');
    assert.equal(polls(r)[0].headers['X-GitHub-Api-Version'], '2026-03-10');
    assert.match(r.confirms[0].message, /Lowest open PR in stack #90/);
    const rec = r.events.find(e => e.type === 'PrMergedFromPulls');
    assert.ok(rec, 'no PrMergedFromPulls');
    assert.equal(rec.payload.merge_method, method);
    assert.equal(rec.payload.merge_sha, MERGE_SHA);
    assert.equal(r.lastToast, 'Merged #7');
    assert.equal(r.merging[0]?.phase, 'merged');
  });
}

test('stacked: pending polls keep going until merged', async () => {
  const r = await run({ gh: gh({ stacks: bottomStack(), pr: mergedAfterPut,
    async: { put: baseGh().async.put, polls: [{ status: 'pending', details: { uuid: 'u-1', message: 'Merging' } },
      { status: 'pending', details: { uuid: 'u-1', message: 'Merging' } }, { status: 'merged', details: { message: 'Merged', sha: MERGE_SHA } }] } }) });
  assert.equal(r.puts.length, 1);
  assert.equal(polls(r).length, 3);
  assert.ok(r.events.some(e => e.type === 'PrMergedFromPulls'));
});

test('stacked: the bottom PR with the PRs below it already merged goes through', async () => {
  const r = await run({ gh: gh({ stacks: stackOf(entry(5, 'feat-0', '2026-12-29T00:00:00Z'), entry(7, 'feat'), entry(8, 'feat-2')),
    pr: mergedAfterPut }) });
  assert.equal(asyncPuts(r).length, 1, r.lastToast);
});

expectNoPut('stacked: refuses a PR above an unmerged one, naming it',
  { gh: gh({ pr: prWith({ base: { ref: 'feat-6' } }), stacks: stackOf(entry(6, 'feat-6'), entry(7, 'feat')) }) },
  /#6 sits below #7 in stack #90 and isn't merged yet\. Stacks merge bottom-up: merge #6 first\./);
expectNoPut('stacked: finds the PR below by branch, whatever order GitHub lists them in',
  { gh: gh({ pr: prWith({ base: { ref: 'feat-6' } }), stacks: stackOf(entry(8, 'feat-2'), entry(7, 'feat'), entry(6, 'feat-6'), entry(5, 'feat-5')) }) },
  /merge #6 first/);
expectNoPut('stacked: refuses while GitHub has not retargeted a PR whose base merged',
  { gh: gh({ pr: prWith({ base: { ref: 'feat-6' } }), stacks: stackOf(entry(6, 'feat-6', '2026-12-29T00:00:00Z'), entry(7, 'feat')) }) },
  /#6 is merged, but #7 still targets its branch/);
expectNoPut('stacked: refuses a base no PR in the stack owns, with the PR link',
  { gh: gh({ pr: prWith({ base: { ref: 'elsewhere' } }), stacks: bottomStack() }) },
  /no PR in stack #90 owns\. Merge it on GitHub: https:\/\/github\.com\/acme\/app\/pull\/7/);
expectNoPut('stacked: refuses when the stack read fails', { gh: gh({ stacks: { status: 500, body: { message: 'Server Error' } } }) },
  /Couldn't read whether #7 is in a stack: Server Error/);
expectNoPut('stacked: refuses when the stack read is not a list', { gh: gh({ stacks: { message: 'odd' } }) },
  /Couldn't read whether #7 is in a stack/);
expectNoPut('stacked: refuses a PR GitHub puts in two stacks',
  { gh: gh({ stacks: [...bottomStack(), { ...bottomStack()[0], number: 91 }] }) }, /more than one stack/);
expectNoPut('stacked: every later gate still applies (no approval)', { gh: gh({ stacks: bottomStack(), reviews: [] }) },
  /Nobody has approved/);
expectNoPut('stacked: cancel at the confirm sends nothing', { gh: gh({ stacks: bottomStack() }), confirm: false });

test('stacked: async failed is reported with GitHub\'s words, nothing recorded, button back', async () => {
  const r = await run({ gh: gh({ stacks: bottomStack(),
    async: { put: baseGh().async.put, polls: [{ status: 'failed', details: { message: 'Required status check "e2e" is expected.' } }] } }) });
  assert.equal(r.puts.length, 1);
  assert.equal(r.lastTitle, 'Not merged');
  assert.equal(r.lastToast, 'GitHub said: Required status check "e2e" is expected.');
  assert.ok(!r.events.some(e => e.type === 'PrMergedFromPulls'));
  assert.equal(r.merging.length, 0);
});

test('stacked: enqueued is not Merged', async () => {
  const r = await run({ gh: gh({ stacks: bottomStack(),
    async: { put: baseGh().async.put, polls: [{ status: 'enqueued', details: { message: 'Added to the merge queue' } }] } }) });
  assert.equal(r.puts.length, 1);
  assert.equal(r.lastTitle, 'Queued, not merged yet');
  assert.ok(!r.toasts.some(t => /^Merged/.test(t.message)), 'said Merged');
  assert.ok(!r.events.some(e => e.type === 'PrMergedFromPulls'));
  assert.ok(r.events.some(e => e.type === 'PrStatusRefreshRequested'));
  assert.equal(r.merging.length, 0);
});

test('stacked: still pending after every poll is reported as not confirmed, not Merged', async () => {
  const r = await run({ gh: gh({ stacks: bottomStack(),
    async: { put: baseGh().async.put, polls: [{ status: 'pending', details: { uuid: 'u-1', message: 'Merging' } }] } }) });
  assert.equal(r.puts.length, 1);
  assert.equal(polls(r).length, 30);
  assert.equal(r.lastTitle, 'Merge not confirmed');
  assert.match(r.lastToast, /GitHub is still merging #7/);
  assert.ok(!r.events.some(e => e.type === 'PrMergedFromPulls'));
});

test('stacked: a 202 with no uuid is not confirmed, and is never polled', async () => {
  const r = await run({ gh: gh({ stacks: bottomStack(),
    async: { put: { status: 202, body: { status: 'pending', details: { message: 'Accepted' } } }, polls: [] } }) });
  assert.equal(r.puts.length, 1);
  assert.equal(polls(r).length, 0);
  assert.equal(r.lastTitle, 'Merge not confirmed');
});

test('stacked: 409 (a merge already running) refuses after one PUT', async () => {
  const r = await run({ gh: gh({ stacks: bottomStack(),
    async: { put: { status: 409, body: { message: 'A merge request is already enqueued' } }, polls: [] } }) });
  assert.equal(r.puts.length, 1);
  assert.match(r.lastToast, /already has a merge running for #7/);
  assert.equal(polls(r).length, 0);
});

test('stacked: 400 refuses with GitHub\'s words after one PUT', async () => {
  const r = await run({ gh: gh({ stacks: bottomStack(),
    async: { put: { status: 400, body: { message: 'Pull request is not mergeable.' } }, polls: [] } }) });
  assert.equal(r.puts.length, 1);
  assert.equal(r.lastToast, 'GitHub said: Pull request is not mergeable.');
});

test('stacked: a 200 merged (merged before this request) shows Already merged and records nothing', async () => {
  const r = await run({ gh: gh({ stacks: bottomStack(),
    async: { put: { status: 200, body: { status: 'merged', details: { message: 'Already merged', sha: MERGE_SHA } } }, polls: [] } }) });
  assert.equal(r.puts.length, 1);
  assert.equal(r.lastToast, 'Already merged');
  assert.ok(!r.events.some(e => e.type === 'PrMergedFromPulls'));
});

test('stacked: a lost merge-async answer re-reads the PR before saying anything', async () => {
  const r = await run({ gh: gh({ stacks: bottomStack(), pr: mergedAfterPut }),
    hooks: { route: (p, init) => { if (init.method === 'PUT') throw new Error('aborted'); } } });
  assert.equal(r.puts.length, 1);
  assert.equal(r.events.find(e => e.type === 'PrMergedFromPulls')?.payload.merge_sha, MERGE_SHA);
});

test('stacked: a lost answer on a PR still open is not confirmed, not "not merged"', async () => {
  const r = await run({ gh: gh({ stacks: bottomStack() }),
    hooks: { route: (p, init) => { if (init.method === 'PUT') throw new Error('aborted'); } } });
  assert.equal(r.puts.length, 1);
  assert.equal(r.lastTitle, 'Merge not confirmed');
  assert.ok(!r.events.some(e => e.type === 'PrMergedFromPulls'));
});

/* ---------- the merge commit on a stacked merge's record ---------- */

const POLL_SHA = 'd'.repeat(40);
const mergedPoll = details => ({ put: baseGh().async.put, polls: [{ status: 'merged', details }] });
const prReadsAfterPut = r => r.log.slice(r.log.findIndex(x => x.method === 'PUT') + 1)
  .filter(x => x.method === 'GET' && x.path === '/repos/acme/app/pulls/7');
const recSha = r => r.events.find(e => e.type === 'PrMergedFromPulls')?.payload.merge_sha;

test('stacked merge sha: taken from the poll result when it carries one', async () => {
  const r = await run({ gh: gh({ stacks: bottomStack(), pr: mergedAfterPut,
    async: mergedPoll({ message: 'Merged', sha: POLL_SHA }) }) });
  assert.equal(recSha(r), POLL_SHA);
  assert.equal(prReadsAfterPut(r).length, 0, 'read the PR although the poll had the sha');
});

test('stacked merge sha: no sha in the poll re-reads the PR on the default API version', async () => {
  const r = await run({ gh: gh({ stacks: bottomStack(), pr: mergedAfterPut, async: mergedPoll({ message: 'Merged' }) }) });
  assert.equal(recSha(r), MERGE_SHA);
  const reads = prReadsAfterPut(r);
  assert.equal(reads.length, 1);
  assert.equal(reads[0].headers['X-GitHub-Api-Version'], '2022-11-28');
});

test('stacked merge sha: a poll sha equal to the head is not the merge commit', async () => {
  const r = await run({ gh: gh({ stacks: bottomStack(), pr: mergedAfterPut,
    async: mergedPoll({ message: 'Merged', sha: SHA }) }) });
  assert.equal(recSha(r), MERGE_SHA);
});

test('stacked merge sha: a malformed poll sha falls back to the PR', async () => {
  const r = await run({ gh: gh({ stacks: bottomStack(), pr: mergedAfterPut,
    async: mergedPoll({ message: 'Merged', sha: 'abc' }) }) });
  assert.equal(recSha(r), MERGE_SHA);
});

test('stacked merge sha: null only when neither the poll nor the PR has one', async () => {
  const noSha = (log, init) => { const pr = mergedAfterPut(log, init); delete pr.merge_commit_sha; return pr; };
  const r = await run({ gh: gh({ stacks: bottomStack(), pr: noSha, async: mergedPoll({ message: 'Merged' }) }) });
  const rec = r.events.find(e => e.type === 'PrMergedFromPulls');
  assert.ok(rec, 'no PrMergedFromPulls');
  assert.equal(rec.payload.merge_sha, null);
  assert.equal(r.merging[0]?.phase, 'merged');
  assert.equal(r.lastToast, 'Merged #7');
});

test('stacked merge sha: a failed PR re-read still shows Merged and records null', async () => {
  let putSeen = false;
  const r = await run({ gh: gh({ stacks: bottomStack(), async: mergedPoll({ message: 'Merged' }) }),
    hooks: { route: (p, init) => {
      if (init.method === 'PUT') { putSeen = true; return undefined; }
      if (putSeen && p === '/repos/acme/app/pulls/7') throw new Error('offline');
    } } });
  assert.equal(r.merging[0]?.phase, 'merged');
  assert.equal(r.lastToast, 'Merged #7');
  assert.equal(recSha(r), null);
});

test('stacked merge sha: Merged shows before the sha lookup, the record after it', async () => {
  const r = await run({ gh: gh({ stacks: bottomStack(), pr: mergedAfterPut, async: mergedPoll({ message: 'Merged' }) }) });
  const t = r.timeline;
  const shown = t.indexOf('toast Merged #7');
  const lookup = t.lastIndexOf('GET /repos/acme/app/pulls/7');
  const record = t.indexOf('event PrMergedFromPulls');
  assert.ok(shown >= 0 && lookup > shown && record > lookup, t.join('\n'));
});

test('stacked lost answer: the PR re-read is on the default version, so the record has the sha', async () => {
  const r = await run({ gh: gh({ stacks: bottomStack(), pr: mergedAfterPut }),
    hooks: { route: (p, init) => { if (init.method === 'PUT') throw new Error('aborted'); } } });
  assert.equal(recSha(r), MERGE_SHA);
});

/* ---------- run ---------- */

let failed = 0;
for (const c of cases) {
  try { await c.fn(); console.log(`ok   ${c.name}`); }
  catch (e) { failed++; console.log(`FAIL ${c.name}\n     ${e.message.split('\n').join('\n     ')}`); }
}
console.log(`\n${cases.length - failed}/${cases.length} passed`);
process.exit(failed ? 1 : 0);
