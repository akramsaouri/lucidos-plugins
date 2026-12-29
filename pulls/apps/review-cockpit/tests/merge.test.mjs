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
});

/* One app instance per case, so module state (MERGING, CONFIG) never leaks. */
function run({ config = baseConfig(), row = baseRow(), gh = baseGh(), confirm = true, hooks = {} } = {}) {
  const log = [];
  const toasts = [];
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
    if (method !== 'GET') return reply(405, { message: 'unexpected' });
    if (path === '/user') return ok(gh.user);
    if (path === '/repos/acme/app') return ok(gh.repo);
    if (path === '/repos/acme/app/pulls/7') return ok(typeof gh.pr === 'function' ? gh.pr(log) : gh.pr);
    if (path === `/repos/acme/app/commits/${SHA}/check-runs?per_page=100`) return ok(gh.checks);
    if (path === '/repos/acme/app/pulls/7/reviews?per_page=100') return ok(gh.reviews);
    if (path === '/repos/acme/app/actions/workflows/11') return ok(gh.workflow);
    if (path === `/repos/acme/app/actions/workflows/11/runs?event=pull_request&head_sha=${SHA}&per_page=100`) return ok(gh.runs);
    return reply(404, { message: `unscripted ${path}` });
  };
  const lucidos = {
    proxy: name => ({
      fetch: async (path, init = {}) => {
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
      toast: (message, tone) => toasts.push({ message, tone }),
      confirm: async opts => { confirms.push(opts); if (hooks.onConfirm) hooks.onConfirm(state); return confirm; },
    },
    events: { emit: async (type, payload) => { events.push({ type, payload }); } },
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
    lastToast: toasts.at(-1)?.message || '' }));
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
    if (toastRe) assert.match(r.lastToast, toastRe);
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
expectNoPut('refuses when the repo read fails', { gh: gh({ repo: null }) }, /couldn't read acme\/app from GitHub/);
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
expectNoPut('/user read fails', { gh: gh({ user: null }) }, /couldn't read the PR/);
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
expectNoPut('head moved', { gh: gh({ pr: prWith({ head: { sha: OLD } }) }) }, /new commits landed/);
expectNoPut('mergeable still null after the recheck', { gh: gh({ pr: prWith({ mergeable: null }) }) }, /still checking/);
for (const st of ['dirty', 'blocked', 'behind', 'unknown', 'has_hooks']) {
  expectNoPut(`mergeable_state ${st}`, { gh: gh({ pr: prWith({ mergeable_state: st }) }) }, /Not merged/);
}
expectNoPut('mergeable false', { gh: gh({ pr: prWith({ mergeable: false, mergeable_state: 'clean' }) }) }, /Not merged/);
expectNoPut('no check runs', { gh: gh({ checks: { total_count: 0, check_runs: [] } }) }, /no checks have reported/);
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
expectNoPut('nobody approved', { gh: gh({ reviews: [] }) }, /nobody has approved/);
expectNoPut('waiting on a requested reviewer',
  { gh: gh({ reviews: [], pr: prWith({ requested_reviewers: [{ login: 'carol' }] }) }) }, /waiting on carol/);
expectNoPut('my own approval does not count',
  { gh: gh({ reviews: [{ user: { login: 'octo' }, state: 'APPROVED', commit_id: SHA, submitted_at: '2026-12-01T00:00:00Z' }] }) },
  /nobody has approved/);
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
}, /required CI changed/);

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
  /nobody has approved/);
expectNoPut('require_ci false still refuses a head that moved',
  { config: noCiConfig(false), row: noCiRow(),
    gh: gh({ checks: { total_count: 0, check_runs: [] }, pr: prWith({ head: { sha: OLD } }) }) },
  /new commits landed/);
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
  assert.match(r.lastToast, /no checks have reported/);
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

/* ---------- run ---------- */

let failed = 0;
for (const c of cases) {
  try { await c.fn(); console.log(`ok   ${c.name}`); }
  catch (e) { failed++; console.log(`FAIL ${c.name}\n     ${e.message.split('\n').join('\n     ')}`); }
}
console.log(`\n${cases.length - failed}/${cases.length} passed`);
process.exit(failed ? 1 : 0);
