/* The Inbox's triage controls under jsdom: index.html with purify.min.js, mail.js, triage.js and app.js loaded,
 * lucidos.* stubbed. Writes, emits, trigger updates and non-GET proxy calls are recorded, never performed.
 *
 * fixtures/ holds a made-up workspace: three accounts (two Gmail, one password IMAP whose name contains another
 * account's), their cron triggers plus the shared on-demand and bridge triggers, and a few EmailTriageCompleted
 * payloads. config.json is written the way triage writes it (Python's json.dump, indent 2).
 *
 *   cd tests/inbox/triage && npm install && npm test */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const APP = path.resolve(__dirname, '../../../inbox/apps/inbox');
const CFG = 'artifacts/email-triage/config.json';
const fixture = name => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');
const CONFIG = fixture('config.json');
const EVENTS = JSON.parse(fixture('events.json'));
const TRIGGERS = JSON.parse(fixture('triggers.json'));
const SCRIPTS = ['purify.min.js', 'demo.js', 'mail.js', 'triage.js', 'app.js'].map(f => fs.readFileSync(path.join(APP, f), 'utf8'));
const SETTINGS = JSON.stringify({ accounts: { 'Gmail - Personal': { proxy: 'gmail-personal' }, 'Gmail - Work': { proxy: 'gmail-work' } } });
const ADDRESS = { 'gmail-personal': 'me@example.com', 'gmail-work': 'work@example.org' };
const ACCOUNTS = ['personal', 'work', 'mailhost-work'];
/* The engine files Inbox ships; the triage pane warns when one is gone. */
const ENGINE = ['triggers/inbox-triage/intents/triage.md', 'knowhow/inbox-triage.md'];
/* The IMAP bridge's snapshot of the password IMAP account's inbox. */
const IMAP_SNAPSHOT = 'artifacts/inbox/cache/imap-mailhost-work.json';

/* Recorded values come from the jsdom realm; a JSON copy compares cleanly with this one. */
const clone = v => JSON.parse(JSON.stringify(v));
const escapeHtml = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
function memStore() {
  const m = new Map();
  return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k) };
}

/* One inbox thread in Gmail's metadata shape. */
function gmailThread(id, from, subject, hoursAgo = 1) {
  return {
    id, historyId: '1',
    messages: [{
      id: id + '-m1', threadId: id, internalDate: String(Date.now() - hoursAgo * 3600e3), labelIds: ['INBOX', 'UNREAD'], snippet: subject,
      payload: { headers: [{ name: 'From', value: from }, { name: 'To', value: 'someone@example.com' }, { name: 'Subject', value: subject }] },
    }],
  };
}

async function boot(opts = {}) {
  const files = new Map([[CFG, opts.config || CONFIG], ['artifacts/inbox/settings.json', SETTINGS], ...ENGINE.map(p => [p, ''])]);
  for (const p of opts.drop || []) files.delete(p);
  for (const [p, text] of Object.entries(opts.files || {})) files.set(p, text);
  if (opts.imap) files.set(IMAP_SNAPSHOT, JSON.stringify({ synced_at: new Date().toISOString(), messages: opts.imap }));
  /* Proxy names in `fail` reject every call, checked per call so a test can break an account mid-run. */
  const fail = new Set(opts.fail || []);
  const triggers = (opts.triggers || (t => t))(JSON.parse(JSON.stringify(TRIGGERS)));
  const local = memStore();
  for (const [k, v] of Object.entries(opts.storage || {})) local.setItem(k, v);
  const calls = [], toasts = [], sse = {};
  const inbox = opts.inbox || {};
  const html = fs.readFileSync(path.join(APP, 'index.html'), 'utf8').replace(/<script\b[^>]*\bsrc=[^>]*><\/script>/g, '');
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://lucidos.test/app/inbox/' });
  const w = dom.window;
  w.HTMLElement.prototype.scrollIntoView = function () {};
  w.scrollTo = () => {};
  if (!w.matchMedia) w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  const res = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body), json: async () => body });
  w.lucidos = {
    ui: {
      applyPreferences() {}, watchPreferences() {}, ready() {}, navigate() {}, startThread() {}, openExternal() {}, previewFile() {}, dismissToast() {},
      toast: (m, kind) => toasts.push({ m, kind }), confirm: async () => true, prompt: async () => null, enhanceSelects: () => [],
    },
    utils: { escapeHtml, escapeHtmlAttr: escapeHtml, timeAgo: () => 'a while ago', formatDate: t => String(t) },
    sse: { connect() {}, on: (type, fn) => (sse[type] = sse[type] || []).push(fn) },
    storage: { ready: Promise.resolve(), local, session: memStore() },
    data: {
      read: async p => { if (files.has(p)) return files.get(p); throw new Error('not found: ' + p); },
      write: async (p, content) => { calls.push({ kind: 'data.write', path: p, content }); files.set(p, content); return { success: true }; },
    },
    events: {
      query: async q => (q.event_type === 'EmailTriageCompleted' ? JSON.parse(JSON.stringify(EVENTS))
        : q.event_type === 'InboxTriageRetroCompleted' ? clone(opts.retroEvents || []) : []),
      emit: async (type, payload) => {
        calls.push({ kind: 'events.emit', type, payload: clone(payload) });
        if (opts.failImap && type.startsWith('InboxImap')) throw new Error('bridge offline');
        return { success: true };
      },
    },
    triggers: {
      list: async () => { if (opts.failList) throw new Error('refused'); return JSON.parse(JSON.stringify(triggers)); },
      create: async def => {
        calls.push({ kind: 'triggers.create', def: clone(def) });
        if (opts.failCreate) return { success: false, message: 'refused' };
        triggers.push(Object.assign({ id: 'trg-created-' + triggers.length, paused: false, next_run: '2099-01-01T19:00:00Z' }, clone(def)));
        return { success: true };
      },
      update: async (id, patch) => {
        calls.push({ kind: 'triggers.update', id, patch: clone(patch) });
        if (opts.failTrigger) throw new Error('refused');
        Object.assign(triggers.find(t => t.id === id), patch);
        return { success: true };
      },
    },
    proxy: name => ({
      fetch: async (p, init = {}) => {
        if (fail.has(name)) throw new Error('token expired');
        const method = String(init.method || 'GET').toUpperCase();
        if (method !== 'GET') { calls.push({ kind: 'proxy', name, method, path: p }); return res(200, {}); }
        const rest = p.replace('/gmail/v1/users/me', ''), threads = inbox[name] || [];
        if (rest === '/profile') return res(200, { emailAddress: ADDRESS[name] });
        if (rest.startsWith('/threads?')) return res(200, { threads: threads.map(t => ({ id: t.id, historyId: t.historyId })) });
        const m = rest.match(/^\/threads\/([^?]+)\?format=metadata/);
        if (m) return res(200, threads.find(t => t.id === m[1]));
        if (rest === '/labels') return res(200, { labels: [{ id: 'STARRED', type: 'system' }, { id: 'SENT', type: 'system' }] });
        return res(404, { error: { message: 'no stub for ' + p } });
      },
    }),
  };
  for (const src of SCRIPTS) w.eval(src);
  const $ = sel => w.document.querySelector(sel);
  const click = el => { assert.ok(el, 'element to click exists'); el.dispatchEvent(new w.MouseEvent('click', { bubbles: true })); };
  const app = {
    w, $, click, calls, toasts, files, triggers, fail,
    writes: (p = CFG) => calls.filter(c => c.kind === 'data.write' && c.path === p),
    emits: type => calls.filter(c => c.kind === 'events.emit' && c.type === type),
    async until(fn, what) {
      for (let i = 0; i < 200; i++) { const v = fn(); if (v) return v; await new Promise(r => setTimeout(r, 10)); }
      throw new Error('timed out waiting for ' + what);
    },
    async openTriage(acc) {
      if (!$(`[data-triage="${acc}"]`)) click($(`[data-folders="${acc}"]`));
      click(await app.until(() => $(`[data-triage="${acc}"]`), `the ${acc} triage entry`));
      await app.until(() => $('#triage .tri-body .tri-sec'), 'the triage pane');
    },
    fire(type, payload) { (sse[type] || []).forEach(fn => fn(payload)); },
    async close() { await new Promise(r => setTimeout(r, 60)); w.close(); },
  };
  /* Ready once triage has loaded config for every account and the inbox has a live context. */
  await app.until(() => $('.tri-all .tri-dot') && $('.tri-all-sub') && !/All accounts$/.test($('.tri-all-sub').textContent) &&
    !$('#list .sk-row') && w.Mail.ORDER.length === ACCOUNTS.length, 'the app to load');
  return app;
}

const ruleIndex = (text, acc, pred) => JSON.parse(text).accounts[acc].rules.findIndex(pred);
/* Lines that differ between two texts of the same line count. */
function changedLines(a, b) {
  const x = a.split('\n'), y = b.split('\n');
  assert.equal(y.length, x.length, 'same number of lines');
  return x.map((l, i) => [l, y[i]]).filter(([l, r]) => l !== r);
}

test('serializeLike round-trips config.json byte for byte', async () => {
  const app = await boot();
  try {
    const out = app.w.Triage.serializeLike(CONFIG, JSON.parse(CONFIG));
    assert.equal(out, CONFIG);
  } finally { await app.close(); }
});

test('sidebar has an All accounts strip and a Triage entry for every account', async () => {
  const app = await boot();
  try {
    const all = app.$('#side [data-triage="all"]');
    assert.ok(all, 'All accounts entry');
    assert.equal(all.querySelectorAll('.tri-dot').length, ACCOUNTS.length);
    for (const acc of ACCOUNTS) app.click(app.$(`[data-folders="${acc}"]`));
    for (const acc of ACCOUNTS) {
      const el = await app.until(() => app.$(`#side .mbx-folders [data-triage="${acc}"]`), acc);
      assert.match(el.textContent, /Triage/);
    }
    /* Opening one swaps the list for the pane, scoped to that account. */
    app.click(app.$('[data-triage="mailhost-work"]'));
    await app.until(() => app.$('#triage .tri-body .tri-sec'), 'pane');
    assert.ok(app.w.document.body.classList.contains('triage'));
    assert.match(app.$('#triage .eyebrow').textContent, /Mailhost - Work/);
    assert.match(app.$('#triage').textContent, /Rule chain/);
    /* The All accounts view: health for every account, suggestions and runs, no rule editor. */
    app.click(app.$('[data-triage="all"]'));
    await app.until(() => app.$('#triage .tri-card'), 'all view');
    assert.equal(app.$('#triage').querySelectorAll('.tri-card').length, ACCOUNTS.length);
    assert.match(app.$('#triage').textContent, /Suggestions from runs/);
    assert.match(app.$('#triage').textContent, /a rule could delete them/);
    assert.match(app.$('#triage').textContent, /Run history/);
    assert.doesNotMatch(app.$('#triage').textContent, /Rule chain/);
    assert.equal(app.$('#triage').querySelectorAll('.tri-run').length, EVENTS.length);
    /* Esc leaves the pane. */
    app.w.document.dispatchEvent(new app.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await app.until(() => !app.w.document.body.classList.contains('triage'), 'pane closes');
  } finally { await app.close(); }
});

test('an unreachable rule is flagged under the rule that shadows it', async () => {
  const app = await boot();
  try {
    await app.openTriage('personal');
    const dead = app.$('#triage .tri-rule.dead');
    assert.ok(dead, 'a dimmed rule');
    assert.match(dead.textContent, /rule 2 already matches/);
  } finally { await app.close(); }
});

test('pause writes paused: true, pauses only that account\'s cron trigger, and resume restores the file exactly', async () => {
  const app = await boot();
  try {
    await app.openTriage('work');
    app.click(app.$('[data-t-pause="work"]'));
    const [w1] = await app.until(() => app.writes().length === 1 && app.writes(), 'pause write');
    const cfg = JSON.parse(w1.content);
    assert.equal(cfg.accounts['Gmail - Work'].paused, true);
    for (const n of ['Gmail - Personal', 'Mailhost - Work']) assert.equal('paused' in cfg.accounts[n], false, n);
    delete cfg.accounts['Gmail - Work'].paused;
    assert.equal(app.w.Triage.serializeLike(CONFIG, cfg), CONFIG, 'nothing else changed');
    await app.until(() => app.calls.some(c => c.kind === 'triggers.update'), 'trigger update');
    const ups = app.calls.filter(c => c.kind === 'triggers.update');
    /* "Inbox triage — Mailhost Work" also names Work, but belongs to the longer account name. */
    assert.deepEqual(ups.map(u => [TRIGGERS.find(t => t.id === u.id).name, u.patch]), [['Inbox triage — Work', { paused: true }]]);
    await app.until(() => /Paused/.test(app.$('[data-triage="work"]').textContent), 'sidebar shows paused');
    assert.ok(app.$('[data-t-run="work"]').disabled, 'Triage now is off while paused');

    app.click(app.$('[data-t-pause="work"]'));
    const w2 = await app.until(() => app.writes()[1], 'resume write');
    assert.equal(w2.content, CONFIG, 'resume deletes the key: the file is back byte for byte');
    await app.until(() => app.calls.filter(c => c.kind === 'triggers.update').length === 2, 'trigger resume');
    assert.deepEqual(app.calls.filter(c => c.kind === 'triggers.update')[1].patch, { paused: false });
  } finally { await app.close(); }
});

test('pause still finds a cron named the way setup named them before 1.0.0', async () => {
  const app = await boot({ triggers: list => list.map(t => (t.id === 'trg-work' ? Object.assign(t, { name: 'Email Triage — Work' }) : t)) });
  try {
    await app.openTriage('work');
    app.click(app.$('[data-t-pause="work"]'));
    await app.until(() => app.calls.some(c => c.kind === 'triggers.update'), 'trigger update');
    assert.deepEqual(app.calls.filter(c => c.kind === 'triggers.update').map(u => [u.id, u.patch]), [['trg-work', { paused: true }]]);
  } finally { await app.close(); }
});

test('pause all pauses every account but never the on-demand trigger', async () => {
  const app = await boot();
  try {
    await app.openTriage('all');
    app.click(app.$('[data-t-pause-all]'));
    const w1 = await app.until(() => app.writes()[0], 'write');
    const cfg = JSON.parse(w1.content);
    for (const n of Object.keys(cfg.accounts)) assert.equal(cfg.accounts[n].paused, true, n);
    await app.until(() => app.calls.filter(c => c.kind === 'triggers.update').length === 3, 'three trigger updates');
    const ids = app.calls.filter(c => c.kind === 'triggers.update').map(u => u.id).sort();
    assert.deepEqual(ids, ['trg-mailhost-work', 'trg-personal', 'trg-work']);
  } finally { await app.close(); }
});

test('a refused trigger update warns and keeps the config pause', async () => {
  const app = await boot({ failTrigger: true });
  try {
    await app.openTriage('personal');
    app.click(app.$('[data-t-pause="personal"]'));
    await app.until(() => app.toasts.some(t => t.kind === 'warning' && /couldn't pause the schedule for Personal/.test(t.m)), 'warning toast');
    assert.equal(JSON.parse(app.writes()[0].content).accounts['Gmail - Personal'].paused, true);
  } finally { await app.close(); }
});

test('pause re-reads config.json and keeps keys another writer added since load', async () => {
  const app = await boot();
  try {
    await app.openTriage('mailhost-work');
    const changed = JSON.parse(CONFIG);
    changed.accounts['Gmail - Personal'].added_elsewhere = 'keep me';
    app.files.set(CFG, app.w.Triage.serializeLike(CONFIG, changed));
    app.click(app.$('[data-t-pause="mailhost-work"]'));
    const w1 = await app.until(() => app.writes()[0], 'write');
    const cfg = JSON.parse(w1.content);
    assert.equal(cfg.accounts['Gmail - Personal'].added_elsewhere, 'keep me');
    assert.equal(cfg.accounts['Mailhost - Work'].paused, true);
  } finally { await app.close(); }
});

test('Triage now emits EmailTriageRequested with the payload the on-demand trigger matches, and the run releases the button', async () => {
  const app = await boot();
  try {
    await app.openTriage('work');
    app.click(app.$('[data-t-run="work"]'));
    await app.until(() => app.emits('EmailTriageRequested').length, 'emit');
    assert.deepEqual(app.emits('EmailTriageRequested').map(e => e.payload), [{ summary: 'Manual triage run for Work', account: 'Gmail - Work', source: 'inbox-app' }]);
    await app.until(() => app.$('[data-t-run="work"]').disabled, 'button busy');
    const done = EVENTS.find(e => Object.keys(e.payload.account_results || {}).join() === 'Gmail - Work');
    app.fire('EmailTriageCompleted', done.payload);
    await app.until(() => !app.$('[data-t-run="work"]').disabled, 'button released');

    await app.openTriage('mailhost-work');
    app.click(app.$('[data-t-run="mailhost-work"]'));
    await app.until(() => app.emits('EmailTriageRequested').length === 2, 'IMAP account emit');
    assert.deepEqual(app.emits('EmailTriageRequested')[1].payload, { summary: 'Manual triage run for Mailhost - Work', account: 'Mailhost - Work', source: 'inbox-app' });
  } finally { await app.close(); }
});

test('a rule edit saves config.json losslessly: one line changes, escapes and every other byte survive', async () => {
  const app = await boot();
  try {
    await app.openTriage('personal');
    /* A regex rule whose value holds non-ASCII, which the file stores as \u escapes. */
    const i = ruleIndex(CONFIG, 'Gmail - Personal', r => /[^\x00-\x7f]/.test(r.condition.value));
    assert.ok(i >= 0, 'fixture has a rule with non-ASCII in its value');
    assert.match(CONFIG, /\\u00e7/, 'fixture stores it escaped');
    const before = JSON.parse(CONFIG).accounts['Gmail - Personal'].rules[i];
    app.click(app.$(`[data-t-edit="${i}"]`));
    const input = await app.until(() => app.$('#t-ed-value'), 'editor');
    assert.equal(input.value, before.condition.value);
    assert.equal(app.$('#t-ed-action').value, before.action);
    input.value = before.condition.value + '|faktura';
    app.click(app.$('[data-t-save]'));
    const w1 = await app.until(() => app.writes()[0], 'write');

    const diff = changedLines(CONFIG, w1.content);
    assert.equal(diff.length, 1, 'exactly one line changed');
    assert.equal(diff[0][1], diff[0][0].replace(/"$/, '|faktura"'));
    const after = JSON.parse(w1.content).accounts['Gmail - Personal'].rules[i];
    assert.deepEqual(Object.keys(after), Object.keys(before), 'rule keys and their order kept');
    assert.equal(after._comment, before._comment);
    assert.deepEqual(Object.keys(after.condition), ['field', 'operator', 'value']);
    await app.until(() => !app.$('#t-ed-value'), 'editor closes');
  } finally { await app.close(); }
});

test('saving a rule unchanged writes nothing', async () => {
  const app = await boot();
  try {
    await app.openTriage('personal');
    app.click(app.$('[data-t-edit="0"]'));
    await app.until(() => app.$('#t-ed-value'), 'editor');
    app.click(app.$('[data-t-save]'));
    await app.until(() => !app.$('#t-ed-value'), 'editor closes');
    assert.equal(app.writes().length, 0);
  } finally { await app.close(); }
});

test('a new rule lands in sorted key order, and its reason reaches the inbox list without a reload', async () => {
  const app = await boot({ inbox: { 'gmail-work': [gmailThread('t-ci', 'CI Bot <ci@builds.example>', 'Build passed')] } });
  try {
    app.click(app.$('[data-filter="work"]'));
    const row = () => app.$('#list .row[data-key="work:t-ci"]');
    await app.until(row, 'the Work row');
    assert.match(row().textContent, /AI triage will decide/);

    await app.openTriage('work');
    app.click(app.$('[data-t-add]'));
    const input = await app.until(() => app.$('#t-ed-value'), 'editor');
    input.value = 'ci@builds.example';
    app.click(app.$('[data-t-save]'));
    const w1 = await app.until(() => app.writes()[0], 'write');
    const rules = JSON.parse(w1.content).accounts['Gmail - Work'].rules;
    assert.deepEqual(rules[rules.length - 1], { action: 'delete', condition: { field: 'from', operator: 'contains', value: 'ci@builds.example' } });
    assert.equal(JSON.stringify(Object.keys(rules[rules.length - 1])), '["action","condition"]');

    app.click(app.$('[data-filter="work"]'));
    await app.until(() => row() && /Your rules would delete it/.test(row().textContent), 'the new reason on the row');
    assert.equal(app.calls.filter(c => c.kind === 'proxy').length, 0, 'no mail was touched');
  } finally { await app.close(); }
});

/* A cron whose intent names a workspace file that is gone stops running. The app must say so rather than fail
 * silently. */
const banner = app => app.$('#side .tri-engine');
const cronIntent = (id, intent) => list => list.map(t => (t.id === id ? Object.assign(t, { run: { type: 'intent', intent } }) : t));

test('no engine banner when the engine and the on-demand trigger are in place', async () => {
  const app = await boot();
  try { assert.equal(banner(app), null); } finally { await app.close(); }
});

test('a missing engine file shows the banner in the sidebar and the triage pane', async () => {
  const app = await boot({ drop: ['triggers/inbox-triage/intents/triage.md'] });
  try {
    const b = await app.until(() => banner(app), 'the engine banner');
    assert.match(b.textContent, /Triage engine missing\. Run Inbox setup to repair\./);
    assert.match(b.textContent, /triggers\/inbox-triage\/intents\/triage\.md/);
    await app.openTriage('personal');
    assert.ok(app.$('#triage .tri-engine'));
  } finally { await app.close(); }
});

test('a missing on-demand trigger shows the banner', async () => {
  const app = await boot({ triggers: list => list.filter(t => t.id !== 'trg-on-demand') });
  try {
    assert.match((await app.until(() => banner(app), 'the engine banner')).textContent, /No trigger answers Triage now/);
  } finally { await app.close(); }
});

test('an on-demand trigger from another plugin does not count', async () => {
  const app = await boot({ triggers: list => list.map(t => (t.id === 'trg-on-demand' ? Object.assign(t, { name: 'Other \u2014 on demand', slug: 'other-on-demand' }) : t)) });
  try {
    assert.match((await app.until(() => banner(app), 'the engine banner')).textContent, /No trigger answers Triage now/);
  } finally { await app.close(); }
});

test('a cron naming a workspace file that is gone shows the banner for that account', async () => {
  const intent = 'Run the triage intent at data/triggers/old-triage/intents/triage.md for Gmail - Work.';
  const app = await boot({ triggers: cronIntent('trg-work', intent) });
  try {
    const b = await app.until(() => banner(app), 'the engine banner');
    assert.match(b.textContent, /Work's schedule runs triggers\/old-triage\/intents\/triage\.md, which is gone/);
    assert.doesNotMatch(b.textContent, /Personal/);
  } finally { await app.close(); }
});

test('a cron naming only files that exist shows no banner', async () => {
  const intent = 'Execute the email triage intent at triggers/inbox-triage/intents/triage.md for Gmail - Work. Read knowhow/inbox-triage.md, not system-knowhow/x.md.';
  const app = await boot({ triggers: cronIntent('trg-work', intent) });
  try { assert.equal(banner(app), null); } finally { await app.close(); }
});

test('a refused trigger list reports no trigger as missing', async () => {
  const app = await boot({ failList: true });
  try { assert.equal(banner(app), null); } finally { await app.close(); }
});

/* ---------- the triage retro ---------- */
const SETTINGS_PATH = 'artifacts/inbox/settings.json';
const RETRO_CHECK = { id: 'trg-retro-check', name: 'Inbox — triage retro schedule', cron_expressions: ['0 0 20 * * *'], paused: false,
  next_run: '2099-01-01T19:00:00Z', run: { type: 'script', path: 'scripts/inbox-triage/retro_tick.py' } };
const withRetro = (retro, extra = {}) => JSON.stringify(Object.assign(JSON.parse(SETTINGS), { retro }, extra), null, 2);
async function openAll(app) {
  app.click(app.$('[data-triage="all"]'));
  return app.until(() => app.$('#triage [data-t-retro-on]'), 'the Retro section');
}
function change(app, el, value) {
  if (typeof value === 'boolean') el.checked = value; else el.value = value;
  el.dispatchEvent(new app.w.Event('change', { bubbles: true }));
}

test('the Retro section is off by default: nothing to run, no schedule to pick', async () => {
  const app = await boot();
  try {
    const sw = await openAll(app);
    assert.equal(sw.checked, false);
    assert.equal(sw.getAttribute('role'), 'switch');
    assert.ok(app.$('[data-t-retro-schedule]').disabled);
    assert.ok(app.$('[data-t-retro-run]').disabled);
    assert.equal(app.$('[data-t-retro-schedule]').value, 'twice-weekly');
    assert.match(app.$('#triage').textContent, /Re-check what triage cleared/);
    /* Auto-apply is off when the key is absent, and can't be flipped while the retro itself is off. */
    assert.equal(app.$('[data-t-retro-auto]').checked, false);
    assert.ok(app.$('[data-t-retro-auto]').disabled);
    assert.match(app.$('#triage').textContent, /Apply safe rule fixes automatically/);
    /* Only the All accounts view carries it: the retro covers every account at once. */
    await app.openTriage('work');
    assert.equal(app.$('#triage [data-t-retro-on]'), null);
  } finally { await app.close(); }
});

test('turning the retro on writes the setting, keeps every other key, and adds the missing schedule check', async () => {
  const app = await boot();
  try {
    change(app, await openAll(app), true);
    const [w1] = await app.until(() => app.writes(SETTINGS_PATH).length === 1 && app.writes(SETTINGS_PATH), 'settings write');
    const st = JSON.parse(w1.content);
    assert.deepEqual(st.retro, { enabled: true, schedule: 'twice-weekly' }, 'no auto_apply key until the user sets one');
    assert.deepEqual(st.accounts, JSON.parse(SETTINGS).accounts);
    const [made] = await app.until(() => app.calls.filter(c => c.kind === 'triggers.create').length && app.calls.filter(c => c.kind === 'triggers.create'), 'check created');
    assert.deepEqual(made.def, { name: RETRO_CHECK.name, cron_expressions: ['0 0 20 * * *'], run: { type: 'script', path: 'scripts/inbox-triage/retro_tick.py' } });
    await app.until(() => !app.$('[data-t-retro-run]').disabled, 'Retro now enabled');
    assert.ok(!app.$('[data-t-retro-schedule]').disabled);
    assert.ok(!app.$('[data-t-retro-auto]').disabled, 'auto-apply can be set once the retro is on');
    assert.equal(app.$('[data-t-retro-fix]'), null, 'no warning once the check exists');
    assert.match(app.$('#triage').textContent, /Wednesday and Sunday evenings/);
    assert.equal(app.writes().length, 0, 'config.json untouched');
  } finally { await app.close(); }
});

test('with the check in place, the switch and the schedule only write the setting', async () => {
  const app = await boot({ files: { [SETTINGS_PATH]: withRetro({ enabled: true, schedule: 'twice-weekly' }) }, triggers: t => t.concat([RETRO_CHECK]) });
  try {
    const sw = await openAll(app);
    assert.equal(sw.checked, true);
    change(app, app.$('[data-t-retro-schedule]'), 'weekly');
    await app.until(() => app.writes(SETTINGS_PATH).length === 1, 'schedule write');
    assert.deepEqual(JSON.parse(app.writes(SETTINGS_PATH)[0].content).retro, { enabled: true, schedule: 'weekly' });
    await app.until(() => /Sunday evenings/.test(app.$('#triage').textContent) && !/Wednesday/.test(app.$('#triage').textContent), 'hint follows');
    change(app, app.$('[data-t-retro-on]'), false);
    await app.until(() => app.writes(SETTINGS_PATH).length === 2, 'off write');
    const off = app.writes(SETTINGS_PATH)[1].content;
    assert.deepEqual(JSON.parse(off).retro, { enabled: false, schedule: 'weekly' });
    assert.equal(off, withRetro({ enabled: false, schedule: 'weekly' }), 'written in the file\'s own style');
    assert.equal(app.calls.filter(c => c.kind === 'triggers.create' || c.kind === 'triggers.update').length, 0, 'no trigger touched');
    await app.until(() => app.$('[data-t-retro-run]').disabled, 'Retro now off');
  } finally { await app.close(); }
});

test('the auto-apply toggle writes retro.auto_apply, keeps every other key and the file\'s style', async () => {
  const app = await boot({ files: { [SETTINGS_PATH]: withRetro({ enabled: true, schedule: 'weekly' }) }, triggers: t => t.concat([RETRO_CHECK]) });
  try {
    await openAll(app);
    const auto = app.$('[data-t-retro-auto]');
    assert.equal(auto.checked, false);
    assert.ok(!auto.disabled);
    change(app, auto, true);
    await app.until(() => app.writes(SETTINGS_PATH).length === 1, 'auto-apply on');
    const on = app.writes(SETTINGS_PATH)[0].content;
    assert.equal(on, withRetro({ enabled: true, schedule: 'weekly', auto_apply: true }), 'only auto_apply changed, in the file\'s own style');
    await app.until(() => app.$('[data-t-retro-auto]').checked, 'the toggle shows on');
    change(app, app.$('[data-t-retro-auto]'), false);
    await app.until(() => app.writes(SETTINGS_PATH).length === 2, 'auto-apply off');
    assert.deepEqual(JSON.parse(app.writes(SETTINGS_PATH)[1].content).retro, { enabled: true, schedule: 'weekly', auto_apply: false });
    assert.equal(app.writes().length, 0, 'config.json untouched');
    assert.equal(app.calls.filter(c => c.kind === 'triggers.create' || c.kind === 'triggers.update').length, 0, 'no trigger touched');
  } finally { await app.close(); }
});

test('turning the retro off keeps auto-apply as it was, but disables the toggle', async () => {
  const app = await boot({ files: { [SETTINGS_PATH]: withRetro({ enabled: true, schedule: 'twice-weekly', auto_apply: true }) }, triggers: t => t.concat([RETRO_CHECK]) });
  try {
    await openAll(app);
    assert.equal(app.$('[data-t-retro-auto]').checked, true);
    change(app, app.$('[data-t-retro-on]'), false);
    await app.until(() => app.writes(SETTINGS_PATH).length === 1, 'off write');
    assert.deepEqual(JSON.parse(app.writes(SETTINGS_PATH)[0].content).retro, { enabled: false, schedule: 'twice-weekly', auto_apply: true });
    await app.until(() => app.$('[data-t-retro-auto]').disabled, 'toggle disabled');
    assert.equal(app.$('[data-t-retro-auto]').checked, true);
  } finally { await app.close(); }
});

test('a refused check shows the warning, and the button adds it', async () => {
  const app = await boot({ files: { [SETTINGS_PATH]: withRetro({ enabled: true }) }, failCreate: true });
  try {
    await openAll(app);
    const fix = await app.until(() => app.$('[data-t-retro-fix]'), 'the warning');
    assert.match(app.$('#triage').textContent, /No schedule check yet/);
    app.click(fix);
    await app.until(() => app.toasts.some(t => /Run Inbox setup/.test(t.m)), 'a refusal says what to do');
    assert.ok(app.$('[data-t-retro-fix]'), 'still warned');
  } finally { await app.close(); }
});

test('a paused check offers to resume it', async () => {
  const app = await boot({ files: { [SETTINGS_PATH]: withRetro({ enabled: true }) }, triggers: t => t.concat([Object.assign({}, RETRO_CHECK, { paused: true })]) });
  try {
    await openAll(app);
    app.click(await app.until(() => app.$('[data-t-retro-resume]'), 'resume button'));
    await app.until(() => app.calls.some(c => c.kind === 'triggers.update'), 'resume');
    assert.deepEqual(app.calls.filter(c => c.kind === 'triggers.update').map(c => [c.id, c.patch]), [['trg-retro-check', { paused: false }]]);
    await app.until(() => !app.$('[data-t-retro-resume]'), 'warning gone');
  } finally { await app.close(); }
});

test('Retro now emits what the retro trigger answers, and its completion releases the button', async () => {
  const app = await boot({ files: { [SETTINGS_PATH]: withRetro({ enabled: true }) }, triggers: t => t.concat([RETRO_CHECK]) });
  try {
    await openAll(app);
    app.click(app.$('[data-t-retro-run]'));
    const [e] = await app.until(() => app.emits('InboxTriageRetroRequested').length && app.emits('InboxTriageRetroRequested'), 'emit');
    assert.equal(e.payload.source, 'inbox-app');
    assert.ok(e.payload.summary);
    await app.until(() => /Retro running/.test(app.$('[data-t-retro-run]').textContent), 'spinner');
    assert.ok(app.$('[data-t-retro-run]').disabled);
    app.fire('InboxTriageRetroCompleted', { summary: 'Reviewed 3, restored 1', reviewed: 3, restored: 1 });
    await app.until(() => /Retro now/.test(app.$('[data-t-retro-run]').textContent), 'released');
    assert.ok(app.toasts.some(t => /Reviewed 3, restored 1/.test(t.m)));
  } finally { await app.close(); }
});

test('the last retro shows its summary, counts and rule suggestions', async () => {
  const retroEvents = [{ id: 'r1', created: new Date().toISOString(), payload: {
    summary: 'Reviewed 12 cleared mails, restored 1 receipt.', reviewed: 12, restored: 1,
    per_account: { 'Gmail - Work': { reviewed: 12, restored: 1 } },
    suggestions: ['Work: flag from contains billing@example.com, above rule 2'] } }];
  const app = await boot({ files: { [SETTINGS_PATH]: withRetro({ enabled: true }) }, triggers: t => t.concat([RETRO_CHECK]), retroEvents });
  try {
    await openAll(app);
    const text = app.$('#triage').textContent;
    assert.match(text, /Reviewed 12 cleared mails, restored 1 receipt\./);
    assert.match(text, /reviewed 12/);
    assert.match(text, /restored 1/);
    assert.match(text, /flag from contains billing@example\.com/);
    assert.equal([...app.w.document.querySelectorAll('[data-t-retro-applied]')].length, 0, 'nothing marked applied without an applied list');
  } finally { await app.close(); }
});

test('the last retro shows its applied rules, labelled as applied, apart from the suggestions', async () => {
  const retroEvents = [{ id: 'r1', created: new Date().toISOString(), payload: {
    summary: 'Reviewed 12 cleared mails, restored 2. Applied 1 rule.', reviewed: 12, restored: 2,
    per_account: { 'Gmail - Work': { reviewed: 12, restored: 2 } },
    applied: ['Work: flag from contains billing@example.com, at position 2'],
    suggestions: ['Work: notify subject contains "new sign-in", at position 1 (notify action)'] } }];
  const app = await boot({ files: { [SETTINGS_PATH]: withRetro({ enabled: true, auto_apply: true }) }, triggers: t => t.concat([RETRO_CHECK]), retroEvents });
  try {
    await openAll(app);
    const applied = [...app.w.document.querySelectorAll('[data-t-retro-applied]')], sugg = [...app.w.document.querySelectorAll('[data-t-retro-sugg]')];
    assert.equal(applied.length, 1);
    assert.match(applied[0].textContent, /^\s*Applied\s+Work: flag from contains billing@example\.com, at position 2/);
    assert.equal(sugg.length, 1);
    assert.match(sugg[0].textContent, /notify subject contains "new sign-in"/);
    assert.doesNotMatch(sugg[0].textContent, /Applied/);
    assert.ok(applied[0].compareDocumentPosition(sugg[0]) & app.w.Node.DOCUMENT_POSITION_FOLLOWING, 'applied rules come first');
  } finally { await app.close(); }
});

test('a settings file that does not parse is never overwritten', async () => {
  const app = await boot({ files: { [SETTINGS_PATH]: '{ "accounts": ' } });
  try {
    const sw = await openAll(app);
    assert.ok(sw.disabled);
    assert.match(app.$('#triage').textContent, /Can’t read the Retro setting/);
    assert.equal(app.writes(SETTINGS_PATH).length, 0);
  } finally { await app.close(); }
});

/* Mail in every account, newest first: the IMAP account 1h, Work 2h, Personal 3h, Personal 5h. */
const MIXED = {
  inbox: {
    'gmail-personal': [gmailThread('p-new', 'Anna <anna@example.com>', 'Dinner', 3), gmailThread('p-old', 'Bank <no-reply@bank.example>', 'Statement', 5)],
    'gmail-work': [gmailThread('z-1', 'Ops <ops@example.com>', 'Release', 2)],
  },
  imap: [{ id: '42', from: 'Partner <partner@example.com>', to: 'team@example.net', subject: 'Contract', date: Date.now() - 3600e3, seen: false, snippet: 'Contract' }],
};
const ALL_KEYS = ['mailhost-work:42', 'work:z-1', 'personal:p-new', 'personal:p-old'];
const listKeys = app => [...app.w.document.querySelectorAll('#list .row')].map(r => r.dataset.key);

test('All inboxes merges Gmail and IMAP accounts newest first, each row tagged, and remembers the pick', async () => {
  const app = await boot(MIXED);
  try {
    const side = [...app.w.document.querySelectorAll('#side [data-filter]')].map(b => b.dataset.filter);
    assert.deepEqual(side, ['all', ...ACCOUNTS]);
    const pills = [...app.w.document.querySelectorAll('#filters [data-filter]')].map(b => b.dataset.filter);
    assert.deepEqual(pills, ['all', ...ACCOUNTS]);
    /* A fresh open lands on the first account, untagged. */
    await app.until(() => listKeys(app).length === 2, 'the Personal rows');
    assert.equal(app.$('#list .row-acct'), null);

    app.click(app.$('#side [data-filter="all"]'));
    await app.until(() => listKeys(app).length === ALL_KEYS.length, 'the merged list');
    assert.deepEqual([...listKeys(app)].sort(), [...ALL_KEYS].sort());
    for (const sec of app.w.document.querySelectorAll('#list .sec')) {
      const ks = [...sec.querySelectorAll('.row')].map(r => r.dataset.key);
      assert.deepEqual(ks, ALL_KEYS.filter(k => ks.includes(k)), 'newest first within a zone');
    }
    const tag = k => app.$(`#list .row[data-key="${k}"] .row-acct`).textContent;
    assert.deepEqual(ALL_KEYS.map(tag), ['Mailhost - Work', 'Work', 'Personal', 'Personal']);
    assert.match(app.$('#head .eyebrow-text').textContent, /All inboxes/);
    assert.equal(app.$('#filters [data-filter="all"]').getAttribute('aria-pressed'), 'true');
    assert.equal(app.w.lucidos.storage.local.getItem('inbox.filter'), 'all');

    app.click(app.$('#side [data-filter="work"]'));
    await app.until(() => listKeys(app).join() === 'work:z-1', 'the Work list');
    assert.equal(app.$('#list .row-acct'), null);
    assert.equal(app.w.lucidos.storage.local.getItem('inbox.filter'), 'work');
  } finally { await app.close(); }
});

test('the last mailbox picked survives a reopen; one that no longer exists falls back to the first account', async () => {
  const again = await boot(Object.assign({ storage: { 'inbox.filter': 'all' } }, MIXED));
  try {
    await again.until(() => listKeys(again).length === ALL_KEYS.length, 'the merged list');
    assert.ok(again.$('#side .mbx-all .mbx-row.sel'));
  } finally { await again.close(); }
  const gone = await boot(Object.assign({ storage: { 'inbox.filter': 'an-account-since-removed' } }, MIXED));
  try {
    await gone.until(() => listKeys(gone).length === 2, 'the Personal rows');
    assert.ok(gone.$('#side .mbx-row.sel [data-filter="personal"]'));
  } finally { await gone.close(); }
});

test('All inboxes acts through the row\'s own account: an IMAP row goes to the bridge, never a Gmail proxy', async () => {
  const app = await boot(Object.assign({ storage: { 'inbox.filter': 'all' } }, MIXED));
  try {
    await app.until(() => listKeys(app).length === ALL_KEYS.length, 'the merged list');
    app.click(app.$('#list .row[data-key="work:z-1"]'));
    app.click(await app.until(() => app.$('#reader [data-act="done"]'), 'the reader'));
    await app.until(() => app.calls.some(c => c.kind === 'proxy'), 'the archive call');
    assert.deepEqual(app.calls.filter(c => c.kind === 'proxy').map(c => [c.name, c.method, c.path]),
      [['gmail-work', 'POST', '/gmail/v1/users/me/threads/z-1/modify']]);

    app.click(await app.until(() => app.$('#list .row[data-key="mailhost-work:42"]'), 'the IMAP row'));
    app.click(await app.until(() => app.$('#reader [data-act="done"]'), 'the IMAP reader'));
    const [ev] = await app.until(() => app.emits('InboxImapActionRequested').length && app.emits('InboxImapActionRequested'), 'the bridge request');
    assert.equal(ev.payload.op, 'archive');
    assert.deepEqual(ev.payload.ids, ['42']);
    assert.equal(ev.payload.account, 'Mailhost - Work');
    assert.equal(app.calls.filter(c => c.kind === 'proxy').length, 1, 'no Gmail call for the IMAP row');
  } finally { await app.close(); }
});

test('one failing account leaves the rest of All inboxes; all failing says so', async () => {
  const app = await boot(Object.assign({ storage: { 'inbox.filter': 'all' } }, MIXED));
  try {
    await app.until(() => listKeys(app).length === ALL_KEYS.length, 'the merged list');
    app.fail.add('gmail-work');
    app.click(app.$('[data-act="refresh"]'));
    await app.until(() => /Work: not loaded/.test(app.$('#fresh').textContent), 'the quiet error');
    assert.match(app.$('#side .mbx-all .mbx-err').dataset.tooltip, /Not loaded: Work/);
    assert.ok(app.$('#list .row[data-key="personal:p-new"]'));
    assert.ok(app.$('#list .row[data-key="mailhost-work:42"]'));
  } finally { await app.close(); }

  const dead = await boot({ fail: ['gmail-personal', 'gmail-work'], failImap: true, storage: { 'inbox.filter': 'all' } });
  try {
    await dead.until(() => /Mailhost - Work: not loaded/.test(dead.$('#fresh').textContent), 'the IMAP error');
    dead.click(dead.$('#side [data-filter="all"]'));
    await dead.until(() => /Couldn't load any mailbox/.test(dead.$('#list').textContent), 'the all-failed state');
    assert.ok(dead.$('#list [data-act="refresh"]'));
  } finally { await dead.close(); }
});

test('pane count follows the room in theme rems, so a larger ui-scale drops panes', async () => {
  const app = await boot();
  try {
    const root = app.w.document.documentElement, body = app.w.document.body.classList;
    let width = 1280;
    Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => width });
    const panes = () => [body.contains('split'), body.contains('tri')];
    root.style.fontSize = '16px';
    app.w.dispatchEvent(new app.w.Event('resize'));
    assert.deepEqual(panes(), [true, true], '80rem: mailboxes, list and reader');
    width = 1000;
    app.w.dispatchEvent(new app.w.Event('resize'));
    assert.deepEqual(panes(), [true, false], '62.5rem: list and reader');
    /* The same window at a larger ui-scale: the root grows, the room in rems shrinks. No resize event fires. */
    root.style.fontSize = '20px';
    await app.until(() => !body.contains('split'), 'the phone layout');
    assert.deepEqual(panes(), [false, false], '50rem: one pane');
  } finally { await app.close(); }
});

test('reason lines name the label and archive actions, and a label rule keeps the mail', async () => {
  const cfg = JSON.parse(CONFIG);
  cfg.accounts['Gmail - Work'].rules.unshift(
    { action: 'label', condition: { field: 'from', operator: 'contains', value: 'ci@builds.example' }, label: 'Builds' },
    { action: 'archive', condition: { field: 'subject', operator: 'contains', value: 'Weekly digest' } });
  const app = await boot({
    config: JSON.stringify(cfg, null, 2),
    inbox: { 'gmail-work': [gmailThread('t-ci', 'CI Bot <ci@builds.example>', 'Build passed'), gmailThread('t-dg', 'News <news@example.com>', 'Weekly digest')] },
  });
  try {
    app.click(app.$('[data-filter="work"]'));
    const row = k => app.$(`#list .row[data-key="${k}"]`);
    await app.until(() => row('work:t-ci') && row('work:t-dg'), 'the Work rows');
    assert.match(row('work:t-ci').textContent, /Your rules would label it “Builds”/);
    assert.match(row('work:t-dg').textContent, /Your rules would archive it/);
  } finally { await app.close(); }
});

test('a new rule offers only actions the engine carries out; a rule using another action keeps it', async () => {
  const cfg = JSON.parse(CONFIG);
  cfg.accounts['Gmail - Work'].rules.unshift({ action: 'calendar', condition: { field: 'subject', operator: 'contains', value: 'Invitation' } });
  const app = await boot({ config: JSON.stringify(cfg, null, 2) });
  try {
    const options = () => [...app.$('#t-ed-action').options].map(o => o.value);
    await app.openTriage('work');
    app.click(app.$('[data-t-add]'));
    await app.until(() => app.$('#t-ed-action'), 'the new-rule editor');
    for (const a of ['archive', 'label', 'read', 'delete', 'triage']) assert.ok(options().includes(a), a);
    for (const a of ['calendar', 'notion']) assert.ok(!options().includes(a), a);
    app.click(app.$('[data-t-cancel]') || app.$('[data-t-add]'));
    await app.until(() => !app.$('#t-ed-action'), 'the editor closes');

    app.click(await app.until(() => app.$('[data-t-edit="0"]'), 'the calendar rule'));
    await app.until(() => app.$('#t-ed-action'), 'the editor');
    assert.equal(app.$('#t-ed-action').value, 'calendar');
    assert.ok(options().includes('calendar'));
  } finally { await app.close(); }
});
