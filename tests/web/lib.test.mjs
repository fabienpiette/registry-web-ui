import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const L = createRequire(import.meta.url)('../../web/lib.js');

test('splitRepo splits on the last slash', () => {
  assert.deepEqual(L.splitRepo('a/b/c'), { ns: 'a/b', name: 'c' });
  assert.deepEqual(L.splitRepo('busybox'), { ns: '', name: 'busybox' });
});

test('repoInitial is the uppercased first letter of the name', () => {
  assert.equal(L.repoInitial('tools/multiarch-demo'), 'M');
  assert.equal(L.repoInitial('a/b/deep'), 'D');
  assert.equal(L.repoInitial('ns/'), '?');
});

test('iconColor is stable, in 0..7 and spread', () => {
  assert.equal(L.iconColor('x'), L.iconColor('x'));
  const vals = 'abcdefghij'.split('').map(L.iconColor);
  for (const v of vals) assert.ok(Number.isInteger(v) && v >= 0 && v <= 7, `${v}`);
  assert.ok(new Set(vals).size >= 3);
});

test('namespaceCounts sorts names and puts the empty namespace last', () => {
  assert.deepEqual(L.namespaceCounts(['b/x', 'a/y', 'a/z', 'solo']), [['a', 2], ['b', 1], ['', 1]]);
  assert.deepEqual(L.namespaceCounts(['a/b/c', 'a/b/d', 'a/e']), [['a', 1], ['a/b', 2]]);
});

test('parseListQuery reads values and falls back to defaults', () => {
  assert.deepEqual(L.parseListQuery('q=rom&ns=a,_&state=empty&sort=tags'), { q: 'rom', ns: ['a', ''], state: 'empty', sort: 'tags' });
  assert.equal(L.parseListQuery('state=zzz').state, 'all');
  assert.equal(L.parseListQuery('sort=zzz').sort, 'name');
  assert.deepEqual(L.parseListQuery(''), { q: '', ns: [], state: 'all', sort: 'name' });
});

test('buildListQuery omits defaults and round-trips', () => {
  assert.equal(L.buildListQuery({ q: '', ns: [], state: 'all', sort: 'name' }), '');
  const f = { q: 'a b&c', ns: ['a/b', ''], state: 'tagged', sort: 'tags' };
  const s = L.buildListQuery(f);
  assert.ok(s.startsWith('?'));
  assert.deepEqual(L.parseListQuery(s.slice(1)), f);
});

test('filterRepos combines q, ns and state', () => {
  const repos = ['a/x', 'a/y', 'solo'];
  const counts = new Map([['a/x', 2], ['a/y', 0]]);
  const f = (o) => L.filterRepos(repos, { q: '', ns: [], state: 'all', sort: 'name', ...o }, counts);
  assert.deepEqual(f({}), repos);
  assert.deepEqual(f({ state: 'empty' }), ['a/y']);
  assert.deepEqual(f({ state: 'tagged' }), ['a/x']);
  assert.deepEqual(f({ ns: [''] }), ['solo']);
  assert.deepEqual(f({ ns: ['a', ''] }), repos);
  assert.deepEqual(f({ q: 'X' }), ['a/x']);
  assert.deepEqual(f({ q: 'a/', state: 'empty' }), ['a/y']);
});

test('sortRepos by tags then name, without mutating', () => {
  const list = ['b', 'a', 'c'];
  assert.deepEqual(L.sortRepos(list, 'tags', new Map([['a', 1], ['b', 5]])), ['b', 'a', 'c']);
  assert.deepEqual(L.sortRepos(['b10', 'b2', 'a'], 'name', new Map()), ['a', 'b2', 'b10']);
  assert.deepEqual(list, ['b', 'a', 'c']);
});

test('referenceTag prefers latest, then most recent, then natural order', () => {
  assert.equal(L.referenceTag(['1.0', 'latest'], new Map()), 'latest');
  const infos = new Map([['1.0', { created: '2026-01-01T00:00:00Z' }], ['2.0', { created: '2026-02-01T00:00:00Z' }], ['3.0', new Error('x')]]);
  assert.equal(L.referenceTag(['1.0', '2.0', '3.0'], infos), '2.0');
  assert.equal(L.referenceTag(['b10', 'b2'], new Map()), 'b2');
  assert.equal(L.referenceTag(null, new Map()), null);
  assert.equal(L.referenceTag([], new Map()), null);
});

test('latestCreated returns the most recent valid date', () => {
  const infos = new Map([['a', { created: '2026-01-01T00:00:00Z' }], ['b', { created: '2026-03-01T00:00:00Z' }], ['c', new Error('x')], ['d', { created: '1970-01-01T00:00:00Z' }]]);
  assert.equal(L.latestCreated(infos), '2026-03-01T00:00:00Z');
  assert.equal(L.latestCreated(new Map()), null);
});

test('ociInfo extracts title, description and ordered rows', () => {
  const p = 'org.opencontainers.image.';
  const r = L.ociInfo({ [`${p}title`]: 'T', [`${p}description`]: '<b>D</b>', [`${p}licenses`]: 'MIT', [`${p}source`]: 'https://github.com/x', [`${p}revision`]: 'abc', [`${p}vendor`]: '', other: 'x' });
  assert.equal(r.title, 'T');
  assert.equal(r.description, '<b>D</b>');
  assert.deepEqual(r.rows.map((x) => [x.label, x.kind]), [['Source', 'link'], ['Revision', 'revision'], ['License', 'text']]);
  assert.deepEqual(L.ociInfo(undefined), { title: null, description: null, rows: [] });
});

test('ociInfo never links non-http values', () => {
  const r = L.ociInfo({ 'org.opencontainers.image.source': 'javascript:alert(1)', 'org.opencontainers.image.url': 'HTTPS://ok.example' });
  assert.equal(r.rows[0].kind, 'text');
  assert.equal(r.rows[1].kind, 'link');
});

test('loadTagView falls back to cards on bad or throwing storage', () => {
  assert.equal(L.loadTagView({ getItem() { throw new Error('blocked'); } }), 'cards');
  assert.equal(L.loadTagView({ getItem: () => 'compact' }), 'compact');
  assert.equal(L.loadTagView({ getItem: () => 'zzz' }), 'cards');
  assert.equal(L.loadTagView(undefined), 'cards');
});

test('saveTagView stores under registry-ui.tagView and never throws', () => {
  const store = {};
  L.saveTagView('compact', { setItem: (k, v) => { store[k] = v; } });
  assert.deepEqual(store, { 'registry-ui.tagView': 'compact' });
  assert.doesNotThrow(() => L.saveTagView('cards', { setItem() { throw new Error('quota'); } }));
});

test('parseDate treats pre-1980 dates as unknown', () => {
  assert.equal(L.parseDate('1970-01-01T00:00:00Z'), null);
  assert.equal(L.parseDate('nope'), null);
  assert.equal(L.parseDate('2026-01-01T00:00:00Z').getUTCFullYear(), 2026);
});

test('totalTags sums the given repos only, null until all are known', () => {
  const counts = new Map([['a/x', 2], ['a/y', 3], ['b/z', 40], ['err', null]]);
  assert.equal(L.totalTags(['a/x', 'a/y'], counts), 5);
  assert.equal(L.totalTags(['a/x', 'unknown'], counts), null);
  assert.equal(L.totalTags(['a/x', 'err'], counts), 2);
  assert.equal(L.totalTags([], counts), 0);
});

test('a failed count (null) is neither tagged nor empty, and sorts last', () => {
  const counts = new Map([['x', 0], ['b', 3], ['err', null]]);
  const f = (state) => L.filterRepos(['x', 'b', 'err'], { q: '', ns: [], state, sort: 'name' }, counts);
  assert.deepEqual(f('empty'), ['x']);
  assert.deepEqual(f('tagged'), ['b']);
  // 'err' < 'x' by name: a failed count must still sort after a known 0.
  assert.deepEqual(L.sortRepos(['err', 'x', 'b'], 'tags', counts), ['b', 'x', 'err']);
});
