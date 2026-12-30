// Workspace tab logos: resolution and render. Run with `node tests/logo.test.mjs`.
//
// Loads the app's inline script into a Node vm with `lucidos.data` stubbed by an
// in-memory config and avatar index, then checks wsLogoSrc() and wsTabsHtml().
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const start = html.indexOf('<script>\n') + '<script>\n'.length;
const end = html.indexOf('(async function boot() {', start);
assert.ok(start > 8 && end > start, 'could not find the app script and its boot()');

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

const AV = 'artifacts/review-cockpit/avatars';
const LOGO_URL = 'https://example.com/acme.png';

const baseIndex = () => ({
  schema: 'review-cockpit/avatars/v1',
  avatars: { octo: `${AV}/octo.jpg` },
  owners: { acme: `${AV}/acme.png`, globex: `${AV}/globex.jpg` },
  logos: { [LOGO_URL]: `${AV}/logo-abc.png` },
});

async function load({ groups, index = baseIndex() }) {
  const files = {
    'artifacts/review-cockpit/config.json': JSON.stringify({ schema: 'pulls/config/v1', me: ['octo'], groups }),
    [`${AV}/index.json`]: index === null ? undefined : JSON.stringify(index),
  };
  const lucidos = {
    data: {
      read: async p => {
        if (files[p] !== undefined) return files[p];
        throw Object.assign(new Error('not found'), { httpCode: 404 });
      },
      url: p => `/data/${p}`,
    },
    utils: { escapeHtml: s => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') },
  };
  const ctx = {
    lucidos: new Proxy(lucidos, { get: (t, k) => (k in t ? t[k] : anything()) }),
    document: anything(), window: anything(), navigator: anything(), localStorage: anything(),
    sessionStorage: anything(), location: anything(), history: anything(), matchMedia: anything(),
    requestAnimationFrame: () => 0, cancelAnimationFrame: () => {}, IntersectionObserver: anything(),
    ResizeObserver: anything(), MutationObserver: anything(), getComputedStyle: anything(),
    HTMLElement: function () {}, Element: function () {}, Node: function () {}, CSS: { escape: s => s },
    console, URL, URLSearchParams, Intl, TextEncoder, TextDecoder, AbortController, structuredClone,
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
  };
  vm.createContext(ctx);
  vm.runInContext(html.slice(start, end) + `
    ;globalThis.__go = async () => {
      await loadConfig();
      await loadAvatars();
      return {
        src: Object.fromEntries(WORKSPACES.map(w => [w.id, wsLogoSrc(w)])),
        tabs: wsTabsHtml(),
      };
    };`, ctx, { filename: 'index.html' });
  return ctx.__go();
}

const g = (owner, extra = {}) => ({ owner, repos: ['app'], ...extra });
/* The <button> for one tab, by its data-ws. */
const tab = (tabs, id) => {
  const m = tabs.match(new RegExp(`<button[^>]*data-ws="${id}"[\\s\\S]*?</button>`));
  assert.ok(m, `no tab ${id}`);
  return m[0];
};

const cases = [];
const test = (name, fn) => cases.push({ name, fn });

test('unset logo falls back to the cached owner avatar', async () => {
  const r = await load({ groups: [g('acme'), g('globex')] });
  assert.equal(r.src.acme, `${AV}/acme.png`);
  assert.equal(r.src.globex, `${AV}/globex.jpg`);
});

test('owner lookup is case-insensitive', async () => {
  const r = await load({ groups: [g('ACME'), g('globex')] });
  assert.equal(r.src.acme, `${AV}/acme.png`);
});

test('a workspace path is used as is', async () => {
  const r = await load({ groups: [g('acme', { logo: 'artifacts/review-cockpit/logos/acme.svg' }), g('globex')] });
  assert.equal(r.src.acme, 'artifacts/review-cockpit/logos/acme.svg');
});

test('an https logo uses its cached copy', async () => {
  const r = await load({ groups: [g('acme', { logo: LOGO_URL }), g('globex')] });
  assert.equal(r.src.acme, `${AV}/logo-abc.png`);
});

test('an https logo not cached yet falls back to the owner avatar', async () => {
  const r = await load({ groups: [g('acme', { logo: 'https://example.com/new.png' }), g('globex')] });
  assert.equal(r.src.acme, `${AV}/acme.png`);
});

test('logo: false turns the logo off', async () => {
  const r = await load({ groups: [g('acme', { logo: false }), g('globex')] });
  assert.equal(r.src.acme, null);
  assert.doesNotMatch(tab(r.tabs, 'acme'), /<img/);
});

for (const bad of ['http://example.com/a.png', '/etc/passwd', '~/logo.png', '../secret.png',
  'artifacts/../config/x.png', 'javascript:alert(1)', 'data:image/png;base64,AA', 'a\\b.png', '', 42]) {
  test(`unusable logo ${JSON.stringify(bad)} falls back to the owner avatar`, async () => {
    const r = await load({ groups: [g('acme', { logo: bad }), g('globex')] });
    assert.equal(r.src.acme, `${AV}/acme.png`);
  });
}

test('no index and no logo: text-only tab', async () => {
  const r = await load({ groups: [g('acme'), g('globex')], index: null });
  assert.equal(r.src.acme, null);
  assert.doesNotMatch(tab(r.tabs, 'acme'), /<img/);
});

test('an index with another schema is ignored', async () => {
  const r = await load({ groups: [g('acme'), g('globex')], index: { ...baseIndex(), schema: 'nope' } });
  assert.equal(r.src.acme, null);
});

test('a tab draws a decorative logo before its label; All has none', async () => {
  const r = await load({ groups: [g('acme', { label: 'Acme' }), g('globex')] });
  const acme = tab(r.tabs, 'acme');
  assert.match(acme, /<img class="ws-logo" src="\/data\/artifacts\/review-cockpit\/avatars\/acme\.png" alt="" aria-hidden="true"/);
  assert.ok(acme.indexOf('<img') < acme.indexOf('Acme<'), 'logo comes before the label');
  assert.match(acme, /aria-label="Acme, /);
  assert.doesNotMatch(tab(r.tabs, 'all'), /<img/);
});

test('a logo path is escaped into the src attribute', async () => {
  const r = await load({ groups: [g('acme', { logo: 'artifacts/x" onload="alert(1).png' }), g('globex')] });
  assert.doesNotMatch(tab(r.tabs, 'acme'), /" onload="/);
});

test('one workspace draws no tab bar at all', async () => {
  const r = await load({ groups: [g('acme')] });
  assert.equal(r.tabs, '');
});

let failed = 0;
for (const c of cases) {
  try {
    await c.fn();
    console.log(`ok   ${c.name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${c.name}\n     ${e.message}`);
  }
}
console.log(`\n${cases.length - failed}/${cases.length} passed`);
process.exit(failed ? 1 : 0);
