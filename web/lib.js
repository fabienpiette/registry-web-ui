/* Pure helpers of the UI (no DOM). Loaded before app.js as window.RegistryUILib,
   and by tests/web/lib.test.mjs through module.exports. */
(function (root) {
  'use strict';

  const naturalCmp = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });

  function parseDate(iso) {
    if (!iso) return null;
    const d = new Date(iso);
    // Reproducible builds often set the epoch as creation date: treat it as unknown.
    return isNaN(d) || d.getFullYear() < 1980 ? null : d;
  }

  function splitRepo(repo) {
    const i = repo.lastIndexOf('/');
    return i < 0 ? { ns: '', name: repo } : { ns: repo.slice(0, i), name: repo.slice(i + 1) };
  }

  function repoInitial(repo) {
    const c = splitRepo(repo).name.charAt(0);
    return c ? c.toUpperCase() : '?';
  }

  /** FNV-1a 32-bit hash of the full name, modulo the 8 icon colors. */
  function iconColor(repo) {
    let h = 0x811c9dc5;
    for (let i = 0; i < repo.length; i++) {
      h ^= repo.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h % 8;
  }

  function namespaceCounts(repos) {
    const m = new Map();
    for (const r of repos) {
      const ns = splitRepo(r).ns;
      m.set(ns, (m.get(ns) || 0) + 1);
    }
    return [...m].sort(([a], [b]) => (a === '' ? 1 : b === '' ? -1 : naturalCmp(a, b)));
  }

  const STATES = ['all', 'tagged', 'empty'];
  const SORTS = ['name', 'tags'];
  const NO_NS = '_'; // the empty namespace in the URL

  function parseListQuery(query) {
    const p = new URLSearchParams(query || '');
    const ns = p.get('ns');
    return {
      q: p.get('q') || '',
      ns: ns ? ns.split(',').map((x) => (x === NO_NS ? '' : x)) : [],
      state: STATES.includes(p.get('state')) ? p.get('state') : 'all',
      sort: SORTS.includes(p.get('sort')) ? p.get('sort') : 'name',
    };
  }

  function buildListQuery(f) {
    const p = new URLSearchParams();
    if (f.q) p.set('q', f.q);
    if (f.ns && f.ns.length) p.set('ns', f.ns.map((x) => (x === '' ? NO_NS : x)).join(','));
    if (f.state && f.state !== 'all') p.set('state', f.state);
    if (f.sort && f.sort !== 'name') p.set('sort', f.sort);
    const s = p.toString();
    return s ? `?${s}` : '';
  }

  function filterRepos(repos, f, tagCounts) {
    const q = (f.q || '').trim().toLowerCase();
    const ns = f.ns && f.ns.length ? new Set(f.ns) : null;
    return repos.filter((r) => {
      if (q && !r.toLowerCase().includes(q)) return false;
      if (ns && !ns.has(splitRepo(r).ns)) return false;
      if (f.state === 'tagged' || f.state === 'empty') {
        const c = tagCounts.get(r);
        if (c == null) return false;
        if (f.state === 'tagged' ? c === 0 : c !== 0) return false;
      }
      return true;
    });
  }

  // tagCounts: repo -> number of tags, or null when counting failed (unknown, never "empty").
  function sortRepos(repos, by, tagCounts) {
    const count = (r) => (tagCounts.get(r) ?? -1);
    return [...repos].sort((a, b) => (by === 'tags' ? count(b) - count(a) : 0) || naturalCmp(a, b));
  }

  /** Total tags of the given repos; null while one of them is not counted yet. Failed counts add 0. */
  function totalTags(repos, tagCounts) {
    let total = 0;
    for (const r of repos) {
      if (!tagCounts.has(r)) return null;
      total += tagCounts.get(r) || 0;
    }
    return total;
  }

  const valid = (i) => i && !(i instanceof Error);

  function referenceTag(tags, infos) {
    if (!tags || !tags.length) return null;
    if (tags.includes('latest')) return 'latest';
    let best = null;
    let bestTime = -Infinity;
    for (const t of tags) {
      const i = infos.get(t);
      const d = valid(i) ? parseDate(i.created) : null;
      if (d && d.getTime() > bestTime) { best = t; bestTime = d.getTime(); }
    }
    return best || [...tags].sort(naturalCmp)[0];
  }

  function latestCreated(infos) {
    let best = null;
    let bestTime = -Infinity;
    for (const i of infos.values()) {
      const d = valid(i) ? parseDate(i.created) : null;
      if (d && d.getTime() > bestTime) { best = i.created; bestTime = d.getTime(); }
    }
    return best;
  }

  const OCI = 'org.opencontainers.image.';
  const OCI_ROWS = [
    ['source', 'Source'], ['documentation', 'Documentation'], ['url', 'Website'], ['version', 'Version'],
    ['revision', 'Revision'], ['licenses', 'License'], ['authors', 'Authors'], ['vendor', 'Vendor'], ['created', 'Created'],
  ];
  const LINK_KEYS = new Set(['source', 'documentation', 'url']);

  function ociInfo(labels) {
    const l = labels || {};
    const get = (k) => (l[OCI + k] || '').trim() || null;
    const rows = [];
    for (const [key, label] of OCI_ROWS) {
      const value = get(key);
      if (!value) continue;
      let kind = 'text';
      if (key === 'revision') kind = 'revision';
      else if (LINK_KEYS.has(key) && /^https?:\/\//i.test(value)) kind = 'link';
      rows.push({ key, label, value, kind });
    }
    return { title: get('title'), description: get('description'), rows };
  }

  const VIEW_KEY = 'registry-ui.tagView';
  const defaultStorage = () => { try { return root.localStorage; } catch { return undefined; } };

  function loadTagView(storage = defaultStorage()) {
    try {
      const v = storage && storage.getItem(VIEW_KEY);
      return v === 'compact' ? 'compact' : 'cards';
    } catch {
      return 'cards';
    }
  }

  function saveTagView(v, storage = defaultStorage()) {
    try { if (storage) storage.setItem(VIEW_KEY, v); } catch { /* storage blocked: keep the default */ }
  }

  const api = {
    naturalCmp, parseDate, splitRepo, repoInitial, iconColor, namespaceCounts,
    parseListQuery, buildListQuery, filterRepos, sortRepos, totalTags, referenceTag, latestCreated,
    ociInfo, loadTagView, saveTagView,
  };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.RegistryUILib = api;
})(typeof window !== 'undefined' ? window : globalThis);
