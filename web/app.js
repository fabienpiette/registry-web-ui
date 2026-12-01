'use strict';

/* ---------- helpers ---------- */

const {
  parseDate, naturalCmp, splitRepo, repoInitial, iconColor, namespaceCounts,
  parseListQuery, buildListQuery, filterRepos, sortRepos, totalTags, latestCreated,
  loadTagView, saveTagView, referenceTag, ociInfo,
} = RegistryUILib;

const $ = (sel, el = document) => el.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const ICONS = {
  copy: '<svg viewBox="0 0 24 24"><path d="M16 1H4a2 2 0 0 0-2 2v14h2V3h12V1Zm3 4H8a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2Zm0 16H8V7h11v14Z"/></svg>',
  box: '<svg viewBox="0 0 24 24"><path d="M12 2 3 7v10l9 5 9-5V7l-9-5Zm0 2.3 6.7 3.7L12 11.7 5.3 8 12 4.3ZM5 9.7l6 3.3v6.6l-6-3.3V9.7Zm8 9.9V13l6-3.3v6.6l-6 3.3Z"/></svg>',
  trash: '<svg viewBox="0 0 24 24"><path d="M6 19a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7H6v12ZM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4Z"/></svg>',
  info: '<svg viewBox="0 0 24 24"><path d="M11 7h2v2h-2V7Zm0 4h2v6h-2v-6Zm1-9a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm0 18a8 8 0 1 1 0-16 8 8 0 0 1 0 16Z"/></svg>',
  terminal: '<svg viewBox="0 0 24 24"><path d="M20 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2Zm0 14H4V8h16v10ZM6.5 10.5 9 13l-2.5 2.5L7.9 17l4-4-4-4-1.4 1.5ZM12 15h6v2h-6v-2Z"/></svg>',
  cards: '<svg viewBox="0 0 24 24"><path d="M3 4h18v7H3V4Zm2 2v3h14V6H5Zm-2 7h18v7H3v-7Zm2 2v3h14v-3H5Z"/></svg>',
  rows: '<svg viewBox="0 0 24 24"><path d="M3 5h18v2H3V5Zm0 4h18v2H3V9Zm0 4h18v2H3v-2Zm0 4h18v2H3v-2Z"/></svg>',
  search: '<svg viewBox="0 0 24 24"><path d="M15.5 14h-.79l-.28-.27a6.5 6.5 0 1 0-.7.7l.27.28v.79l5 5 1.5-1.5-5-5Zm-6 0a4.5 4.5 0 1 1 0-9 4.5 4.5 0 0 1 0 9Z"/></svg>',
};

const rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
const dtf = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' });

function ago(iso) {
  const d = parseDate(iso);
  if (!d) return '—';
  const s = (d - Date.now()) / 1000;
  for (const [unit, sec] of [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]]) {
    if (Math.abs(s) >= sec) return rtf.format(Math.round(s / sec), unit);
  }
  return 'just now';
}

function fullDate(iso) {
  const d = parseDate(iso);
  return d ? dtf.format(d) : '—';
}

function size(b) {
  if (b == null) return '—';
  const units = ['B', 'kB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (b >= 1000 && i < units.length - 1) { b /= 1000; i++; }
  return `${b.toLocaleString('en', { maximumFractionDigits: i === 0 ? 0 : b < 10 ? 2 : 1 })} ${units[i]}`;
}

const shortDigest = (d) => (d ? d.replace(/^sha256:/, '').slice(0, 12) : '');
const platformName = (p) => [p.os, p.architecture, p.variant].filter(Boolean).join('/') || 'unknown';

async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { 'X-Requested-With': 'registry-web-ui', ...(opts.headers || {}) } });
  let body = null;
  try { body = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) {
    const err = new Error(body?.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.code = body?.code;
    throw err;
  }
  return body;
}

/** Limits the number of concurrent async tasks. */
function pool(limit) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= limit || !queue.length) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    Promise.resolve().then(fn).then(resolve, reject).finally(() => { active--; next(); });
  };
  return (fn) => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); next(); });
}

function toast(msg, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $('#toasts').append(el);
  setTimeout(() => el.remove(), kind === 'error' ? 7000 : 3500);
}

async function copy(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.className = 'sr-copy';
      document.body.append(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    toast('Copied to clipboard');
  } catch {
    toast('Could not copy', 'error');
  }
}

const copyBtn = (text, title = 'Copy') => `<button class="copy" type="button" data-copy="${esc(text)}" title="${esc(title)}">${ICONS.copy}</button>`;

/* ---------- state ---------- */

const state = {
  info: null,
  gen: 0, // incremented on each navigation to cancel stale async work
  repos: null,
  tagCounts: new Map(),
  manifests: new Map(), // "repo:ref" -> manifest info
};
const tagCountPool = pool(6);
const manifestPool = pool(4);

function pullRef(repo, ref) {
  const host = state.info?.registryHost || location.host;
  return ref.includes(':') ? `${host}/${repo}@${ref}` : `${host}/${repo}:${ref}`;
}

async function loadManifest(repo, ref) {
  const key = `${repo}:${ref}`;
  if (!state.manifests.has(key)) {
    const p = manifestPool(() => api(`/api/manifest?repo=${encodeURIComponent(repo)}&ref=${encodeURIComponent(ref)}`));
    state.manifests.set(key, p);
    p.catch(() => state.manifests.delete(key));
  }
  return state.manifests.get(key);
}

/* ---------- header ---------- */

async function loadInfo() {
  const dot = $('#status-dot');
  try {
    state.info = await api('/api/info');
    $('#registry-host').textContent = state.info.registryHost;
    $('#readonly-badge').hidden = !state.info.readOnly;
    dot.className = `dot ${state.info.reachable ? 'ok' : 'ko'}`;
    dot.title = state.info.reachable ? 'Registry reachable' : `Registry unreachable: ${state.info.error}`;
  } catch (e) {
    dot.className = 'dot ko';
    dot.title = e.message;
  }
}

/* ---------- header search ---------- */

// The current view registers how it reacts to the header search box; route() resets it.
let headerSearch = null;
function onHeaderSearch(handler) { headerSearch = handler; }

{
  const search = $('#search');
  search.addEventListener('input', () => headerSearch?.(search.value, false));
  search.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter') return;
    if (headerSearch) headerSearch(search.value, true);
    else location.hash = `#/${buildListQuery({ q: search.value.trim(), ns: [], state: 'all', sort: 'name' })}`;
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== '/' || ev.ctrlKey || ev.metaKey || ev.altKey) return;
    const a = document.activeElement;
    if (a && (a.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName))) return;
    if (document.querySelector('dialog[open]')) return;
    ev.preventDefault();
    search.focus();
    search.select();
  });
}

/* ---------- views ---------- */

const view = () => $('#view');

function renderError(e, title = 'Error') {
  let hint = '';
  if (e.status === 401 || e.code === 'UNAUTHORIZED') hint = 'Check <code>REGISTRY_USERNAME</code> / <code>REGISTRY_PASSWORD</code>.';
  else if (e.code === 'REGISTRY_UNREACHABLE' || e.status === 502) hint = 'Check <code>REGISTRY_URL</code> and that both containers share a Docker network.';
  view().innerHTML = `<div class="error-box"><strong>${esc(title)}</strong> — ${esc(e.message)}${hint ? `<br>${hint}` : ''}</div>`;
}

/* Repositories list ("Explore") */

const repoPath = (repo) => `${state.info?.registryHost || location.host}/${repo}`;
const plural = (n, one, many) => `${n} ${n > 1 ? many : one}`;

// Below 800px the filters fold into a <details>; above, its <summary> is hidden, so it must stay open.
const narrow = matchMedia('(max-width: 800px)');
narrow.addEventListener('change', (ev) => {
  const filters = $('#filters');
  if (filters) filters.open = !ev.matches;
});

function repoCount(r, count) {
  if (!state.tagCounts.has(r)) return '<span class="skeleton"></span>';
  if (count == null) return '<b title="Could not count the tags of this repository">—</b>tags';
  return `<b>${count}</b>${count > 1 ? 'tags' : 'tag'}`;
}

function repoRow(r) {
  const { ns, name } = splitRepo(r);
  const count = state.tagCounts.get(r);
  return `<a class="repo-row panel" href="#/r/${esc(r)}">
    <span class="ico ico-c${iconColor(r)}" aria-hidden="true">${esc(repoInitial(r))}</span>
    <span class="repo-main">
      <span class="repo-title"><span>${ns ? `<span class="ns">${esc(ns)}/</span>` : ''}${esc(name)}</span>${count === 0 ? '<span class="badge muted">empty</span>' : ''}</span>
      <span class="repo-sub">${esc(repoPath(r))}</span>
    </span>
    <span class="repo-count">${repoCount(r, count)}</span>
  </a>`;
}

async function renderRepos() {
  const gen = state.gen;
  document.title = 'Repositories · Registry UI';
  const f = parseListQuery(location.hash.split('?')[1] || '');
  $('#search').value = f.q;
  view().innerHTML = `
    <div class="explore">
      <details class="filters" id="filters" open>
        <summary>Filters</summary>
        <div class="filter-group"><div class="label">Namespaces</div><div id="ns-list"><span class="skeleton"></span></div></div>
        <div class="filter-group"><div class="label">State</div><div id="state-list"></div></div>
      </details>
      <section class="results">
        <div class="results-head">
          <h1>Repositories</h1>
          <span class="muted" id="results-count"></span>
          <span class="spacer"></span>
          <label class="sort"><span class="muted">Sort by:</span>
            <select id="sort"><option value="name">Name</option><option value="tags">Tag count</option></select>
          </label>
        </div>
        <div class="repo-list" id="repo-list"><div class="repo-row panel"><span class="skeleton"></span></div></div>
      </section>
    </div>`;
  if (narrow.matches) $('#filters').open = false;
  $('#sort').value = f.sort;

  try {
    if (!state.repos) state.repos = (await api('/api/repositories')).repositories.sort(naturalCmp);
  } catch (e) {
    if (gen === state.gen) renderError(e, 'Could not list repositories');
    return;
  }
  if (gen !== state.gen) return;
  const repos = state.repos;
  const counts = state.tagCounts;
  const allKnown = () => repos.every((r) => counts.has(r));

  $('#ns-list').innerHTML = namespaceCounts(repos).map(([ns, n]) => `
    <label class="check-row"><input type="checkbox" data-ns="${esc(ns)}" ${f.ns.includes(ns) ? 'checked' : ''}>
      <span class="name">${ns ? esc(ns) : '<em>no namespace</em>'}</span><span class="n">${n}</span></label>`).join('');
  $('#state-list').innerHTML = [['tagged', 'With tags'], ['empty', 'Empty (0 tags)']].map(([v, l]) => `
    <label class="check-row"><input type="checkbox" data-state="${v}" ${f.state === v ? 'checked' : ''}>
      <span class="name">${l}</span><span class="n" data-state-count="${v}">…</span></label>`).join('');

  const drawCounts = () => {
    const known = allKnown();
    let tagged = 0, empty = 0;
    for (const r of repos) {
      const c = counts.get(r);
      if (c == null) continue; // not counted yet, or counting failed
      if (c > 0) tagged++; else empty++;
    }
    $('[data-state-count="tagged"]').textContent = known ? tagged : '…';
    $('[data-state-count="empty"]').textContent = known ? empty : '…';
  };

  const drawList = () => {
    drawCounts();
    const list = sortRepos(filterRepos(repos, f, counts), f.sort, counts);
    const total = totalTags(list, counts);
    $('#results-count').textContent = plural(list.length, 'result', 'results') + (total == null ? '' : ` · ${plural(total, 'tag', 'tags')}`);
    $('#repo-list').innerHTML = list.length
      ? list.map(repoRow).join('')
      : `<div class="panel"><div class="empty">${ICONS.box}${repos.length ? 'No repository matches the filters.' : 'The registry holds no images.<br>Push one with <code>docker push</code>.'}</div></div>`;
  };

  const update = () => {
    history.replaceState(null, '', `#/${buildListQuery(f)}`);
    drawList();
  };

  $('#ns-list').addEventListener('change', () => {
    f.ns = [...document.querySelectorAll('#ns-list [data-ns]:checked')].map((c) => c.dataset.ns);
    update();
  });
  $('#state-list').addEventListener('change', (ev) => {
    const box = ev.target.closest('[data-state]');
    if (!box) return;
    for (const c of document.querySelectorAll('#state-list [data-state]')) if (c !== box) c.checked = false;
    f.state = box.checked ? box.dataset.state : 'all';
    update();
  });
  $('#sort').addEventListener('change', (ev) => { f.sort = ev.target.value; update(); });
  onHeaderSearch((value) => { f.q = value; update(); });

  drawList();
  let raf = 0;
  for (const r of repos) {
    if (counts.has(r)) continue;
    tagCountPool(async () => {
      if (gen !== state.gen) return;
      try {
        const { tags } = await api(`/api/tags?repo=${encodeURIComponent(r)}`);
        counts.set(r, (tags || []).length);
      } catch {
        counts.set(r, null); // unknown: never shown as an empty repository
      }
      if (gen === state.gen && !raf) raf = requestAnimationFrame(() => { raf = 0; if (gen === state.gen) drawList(); });
    });
  }
}

/* Repository page: header + tabs */

function setRepoMeta(count, infos) {
  const el = $('#repo-meta');
  if (!el) return;
  const lc = latestCreated(infos);
  el.textContent = plural(count, 'tag', 'tags') + (lc ? ` · updated ${ago(lc)}` : '');
  if (lc) el.title = fullDate(lc);
}

function renderRepoShell(repo, tab) {
  const { ns, name } = splitRepo(repo);
  document.title = `${repo} · Registry UI`;
  $('#search').value = '';
  onHeaderSearch((value, enter) => {
    if (enter) location.hash = `#/${buildListQuery({ q: value.trim(), ns: [], state: 'all', sort: 'name' })}`;
  });
  const pull = `docker pull ${repoPath(repo)}`;
  const nsLink = ns ? ` / <a href="#/${esc(buildListQuery({ q: '', ns: [ns], state: 'all', sort: 'name' }))}">${esc(ns)}</a>` : '';
  const current = (t) => (t === tab ? ' aria-current="page"' : '');
  view().innerHTML = `
    <div class="repo-head">
      <nav class="crumbs"><a href="#/">Repositories</a>${nsLink}</nav>
      <div class="repo-top">
        <span class="ico lg ico-c${iconColor(repo)}" aria-hidden="true">${esc(repoInitial(repo))}</span>
        <div class="repo-ident">
          <h1>${ns ? `<span class="ns">${esc(ns)}/</span>` : ''}${esc(name)}</h1>
          <div class="muted" id="repo-meta"><span class="skeleton"></span></div>
        </div>
        <div class="pullbox">
          <div class="label">Pull command</div>
          <div class="pullbox-cmd"><code>${esc(pull)}</code>${copyBtn(pull, 'Copy command')}</div>
        </div>
      </div>
      <nav class="tabs">
        <a href="#/r/${esc(repo)}?tab=overview"${current('overview')}>Overview</a>
        <a href="#/r/${esc(repo)}"${current('tags')}>Tags</a>
      </nav>
    </div>
    <div id="tab-body"></div>`;
  if (tab === 'overview') renderOverview(repo);
  else renderTags(repo);
}

/* Tags tab: cards or compact table */

const tagView = { current: loadTagView() };

function tagBadges(t, i, shared) {
  if (!i || i instanceof Error) return '';
  let b = '';
  const others = (shared.get(i.digest) || []).filter((x) => x !== t);
  if (others.length) b += `<span class="badge accent" title="Same image as: ${esc(others.join(', '))}">= ${esc(others.length > 2 ? `${others.slice(0, 2).join(', ')}…` : others.join(', '))}</span>`;
  if (i.index) b += '<span class="badge muted" title="Multi-platform image (index)">multi-arch</span>';
  return b;
}

function tagActions(readOnly) {
  return `<button class="btn ghost sm icon" type="button" data-details title="Details" aria-label="Details">${ICONS.info}</button>`
    + (readOnly ? '' : `<button class="btn danger-ghost sm icon" type="button" data-delete title="Delete" aria-label="Delete">${ICONS.trash}</button>`);
}

const tagCheck = (t, ctx) => (ctx.readOnly ? '' : `<input type="checkbox" data-sel ${ctx.selected.has(t) ? 'checked' : ''} aria-label="Select ${esc(t)}">`);
const digestCell = (d) => `<span class="digest"><code title="${esc(d)}">${esc(shortDigest(d))}</code>${copyBtn(d, 'Copy digest')}</span>`;

function tagCard(t, i, ctx) {
  const loading = '<span class="skeleton"></span>';
  let when = loading, body;
  if (i instanceof Error) {
    when = '';
    body = `<p class="muted" title="${esc(i.message)}">Could not read this tag: ${esc(i.message)}</p>`;
  } else if (!i) {
    body = `<table class="plat-table"><tbody><tr><td>${loading}</td><td>${loading}</td><td>${loading}</td></tr></tbody></table>`;
  } else {
    when = `<span class="nowrap" title="${esc(fullDate(i.created))}">pushed ${esc(ago(i.created))}</span>`;
    const plats = i.platforms.length ? i.platforms : [{ digest: i.digest, size: i.size }];
    body = `<table class="plat-table">
      <thead><tr><th>Digest</th><th>OS/Arch</th><th class="num">Size</th></tr></thead>
      <tbody>${plats.map((p) => `<tr><td>${digestCell(p.digest)}</td><td>${p.os ? esc(platformName(p)) : '<span class="muted">—</span>'}</td><td class="num">${esc(size(p.size))}</td></tr>`).join('')}</tbody>
    </table>`;
  }
  const pull = `docker pull ${pullRef(ctx.repo, t)}`;
  return `<article class="tag-card panel${ctx.selected.has(t) ? ' selected' : ''}" data-tag="${esc(t)}">
    <div class="tc-head">
      ${tagCheck(t, ctx)}
      <span class="label">Tag</span><span class="tag-name">${esc(t)}</span>${tagBadges(t, i, ctx.shared)}
      <span class="spacer"></span>
      <span class="muted tc-when">${when}</span>
      <span class="tc-actions">${tagActions(ctx.readOnly)}</span>
    </div>
    <div class="tc-body">
      ${body}
      <div class="tc-pull"><code>${esc(pull)}</code>${copyBtn(pull, 'Copy command')}</div>
    </div>
  </article>`;
}

function tagRow(t, i, ctx) {
  const loading = '<span class="skeleton"></span>';
  let digest = loading, plats = loading, sz = loading, created = loading;
  if (i instanceof Error) {
    digest = `<span class="muted" title="${esc(i.message)}">error</span>`;
    plats = sz = created = '<span class="muted">—</span>';
  } else if (i) {
    digest = digestCell(i.digest);
    plats = `<div class="badges">${i.platforms.map((p) => `<span class="badge muted">${esc(platformName(p))}</span>`).join('') || '<span class="muted">—</span>'}</div>`;
    sz = esc(size(i.size));
    created = `<span class="nowrap" title="${esc(fullDate(i.created))}">${esc(ago(i.created))}</span>`;
  }
  return `<tr data-tag="${esc(t)}"${ctx.selected.has(t) ? ' class="selected"' : ''}>
    ${ctx.readOnly ? '' : `<td class="check">${tagCheck(t, ctx)}</td>`}
    <td><span class="tag-line"><span class="tag-name">${esc(t)}</span>${tagBadges(t, i, ctx.shared)}</span></td>
    <td class="hide-sm">${digest}</td>
    <td class="hide-sm">${plats}</td>
    <td class="num">${sz}</td>
    <td>${created}</td>
    <td class="actions"><button class="btn ghost sm icon hide-sm" type="button" data-pull title="Copy docker pull command" aria-label="Copy docker pull command">${ICONS.terminal}</button>${tagActions(ctx.readOnly)}</td>
  </tr>`;
}

async function renderTags(repo) {
  const gen = state.gen;
  const readOnly = !!state.info?.readOnly;
  $('#tab-body').innerHTML = `
    <div class="tag-toolbar">
      ${readOnly ? '' : '<input type="checkbox" id="sel-all" aria-label="Select all" title="Select all">'}
      <input type="search" id="filter" placeholder="Filter tags…" autocomplete="off" aria-label="Filter tags">
      <select id="sort" aria-label="Sort by">
        <option value="created">Newest</option>
        <option value="name">Name</option>
        <option value="size">Size</option>
      </select>
      <span class="spacer"></span>
      <div class="seg" role="group" aria-label="Tag view">
        <button type="button" data-view="cards">${ICONS.cards}<span>Cards</span></button>
        <button type="button" data-view="compact">${ICONS.rows}<span>Compact</span></button>
      </div>
    </div>
    <div class="selbar" id="selbar" hidden>
      <strong id="selcount"></strong>
      <span class="spacer"></span>
      <button class="btn sm" type="button" id="sel-clear">Clear selection</button>
      <button class="btn sm danger" type="button" id="sel-delete">${ICONS.trash} Delete selected</button>
    </div>
    <div id="tag-list"><div class="panel tag-card"><span class="skeleton"></span></div></div>`;

  let tags;
  try {
    tags = (await api(`/api/tags?repo=${encodeURIComponent(repo)}`)).tags || [];
  } catch (e) {
    if (gen === state.gen) renderError(e, 'Could not list tags');
    return;
  }
  if (gen !== state.gen) return;
  state.tagCounts.set(repo, tags.length);

  const infos = new Map(); // tag -> manifest info | Error
  const selected = new Set();
  const filter = $('#filter');
  const sortSel = $('#sort');
  setRepoMeta(tags.length, infos);

  const digestTags = () => {
    const m = new Map();
    for (const [t, i] of infos) {
      if (i && !(i instanceof Error)) m.set(i.digest, [...(m.get(i.digest) || []), t]);
    }
    return m;
  };

  const visible = () => {
    const q = filter.value.trim().toLowerCase();
    return q ? tags.filter((t) => t.toLowerCase().includes(q)) : tags;
  };

  const sorted = (list) => {
    const by = sortSel.value;
    const val = (t) => infos.get(t);
    return [...list].sort((a, b) => {
      if (by === 'name') return naturalCmp(a, b);
      const ia = val(a), ib = val(b);
      if (by === 'size') return (ib?.size || 0) - (ia?.size || 0) || naturalCmp(a, b);
      const da = parseDate(ia?.created)?.getTime() || 0, db = parseDate(ib?.created)?.getTime() || 0;
      return db - da || naturalCmp(a, b);
    });
  };

  let raf = 0;
  const scheduleDraw = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; if (gen === state.gen) draw(); }); };

  const draw = () => {
    const list = sorted(visible());
    const ctx = { repo, readOnly, selected, shared: digestTags() };
    for (const b of document.querySelectorAll('[data-view]')) b.setAttribute('aria-pressed', String(b.dataset.view === tagView.current));
    const box = $('#tag-list');
    if (!list.length) {
      box.innerHTML = `<div class="panel"><div class="empty">${ICONS.box}${tags.length ? 'No tag matches the filter.' : 'This repository has no tags left.'}</div></div>`;
    } else if (tagView.current === 'compact') {
      box.innerHTML = `<div class="panel table-wrap"><table class="tag-table">
        <thead><tr>${readOnly ? '' : '<th class="check"></th>'}<th>Tag</th><th class="hide-sm">Digest</th><th class="hide-sm">OS/Arch</th><th class="num">Size</th><th>Pushed</th><th></th></tr></thead>
        <tbody>${list.map((t) => tagRow(t, infos.get(t), ctx)).join('')}</tbody>
      </table></div>`;
    } else {
      box.innerHTML = `<div class="tag-cards">${list.map((t) => tagCard(t, infos.get(t), ctx)).join('')}</div>`;
    }
    setRepoMeta(tags.length, infos);
    if (!readOnly) {
      for (const t of [...selected]) if (!tags.includes(t)) selected.delete(t);
      $('#selbar').hidden = selected.size === 0;
      $('#selcount').textContent = `${plural(selected.size, 'tag', 'tags')} selected`;
      const all = $('#sel-all');
      all.checked = list.length > 0 && list.every((t) => selected.has(t));
      all.indeterminate = !all.checked && list.some((t) => selected.has(t));
    }
  };

  draw();
  filter.addEventListener('input', draw);
  sortSel.addEventListener('change', draw);
  $('.seg').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-view]');
    if (!b || b.dataset.view === tagView.current) return;
    tagView.current = b.dataset.view;
    saveTagView(tagView.current);
    draw();
  });

  const doDelete = (list) => confirmDelete(repo, list, tags, infos, () => {
    state.repos = null; // the catalog may change
    for (const k of state.manifests.keys()) if (k.startsWith(`${repo}:`)) state.manifests.delete(k);
    route();
  });

  $('#tag-list').addEventListener('click', (ev) => {
    const el = ev.target.closest('[data-tag]');
    if (!el) return;
    const t = el.dataset.tag;
    if (ev.target.matches('[data-sel]')) {
      ev.target.checked ? selected.add(t) : selected.delete(t);
      draw();
    } else if (ev.target.closest('[data-pull]')) {
      copy(`docker pull ${pullRef(repo, t)}`);
    } else if (ev.target.closest('[data-details]')) {
      openDetails(repo, t);
    } else if (ev.target.closest('[data-delete]')) {
      doDelete([t]);
    }
  });

  if (!readOnly) {
    $('#sel-all').addEventListener('change', (ev) => {
      for (const t of visible()) ev.target.checked ? selected.add(t) : selected.delete(t);
      draw();
    });
    $('#sel-clear').addEventListener('click', () => { selected.clear(); draw(); });
    $('#sel-delete').addEventListener('click', () => doDelete([...selected]));
  }

  for (const t of tags) {
    loadManifest(repo, t)
      .then((i) => infos.set(t, i))
      .catch((e) => infos.set(t, e))
      .finally(() => { if (gen === state.gen) scheduleDraw(); });
  }
}

/* Overview tab: what the image says about itself (OCI labels) */

async function imageLabels(repo, info) {
  if (!info.index) return info.config?.config?.Labels;
  if (!info.platforms.length) return undefined;
  const img = await loadManifest(repo, info.platforms[0].digest);
  return img.config?.config?.Labels;
}

function ociRowValue(r) {
  if (r.kind === 'link') return `<a href="${esc(r.value)}" target="_blank" rel="noopener noreferrer">${esc(r.value)}</a>`;
  if (r.kind === 'revision') return `<span class="digest"><code title="${esc(r.value)}">${esc(r.value.slice(0, 12))}</code>${copyBtn(r.value, 'Copy revision')}</span>`;
  if (r.key === 'created' && parseDate(r.value)) return `${esc(fullDate(r.value))} <span class="muted">(${esc(ago(r.value))})</span>`;
  return esc(r.value);
}

async function renderOverview(repo) {
  const gen = state.gen;
  const body = $('#tab-body');
  body.innerHTML = '<div class="panel ov-section"><span class="skeleton"></span></div>';

  let tags;
  try {
    tags = (await api(`/api/tags?repo=${encodeURIComponent(repo)}`)).tags || [];
  } catch (e) {
    if (gen === state.gen) renderError(e, 'Could not list tags');
    return;
  }
  if (gen !== state.gen) return;
  state.tagCounts.set(repo, tags.length);
  const infos = new Map(); // tag -> manifest info | Error
  setRepoMeta(tags.length, infos);
  if (!tags.length) {
    body.innerHTML = `<div class="panel"><div class="empty">${ICONS.box}This repository has no tags left.</div></div>`;
    return;
  }

  body.innerHTML = `
    <div class="ov-toolbar">
      <label for="ref-tag" class="muted">Reference tag</label>
      <select id="ref-tag">${[...tags].sort(naturalCmp).map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join('')}</select>
    </div>
    <div id="ov-content"></div>`;
  const select = $('#ref-tag');
  let chosen = null; // set once the user picks a tag
  let drawn = 0; // guards against an older async draw finishing last

  const draw = async () => {
    const ticket = ++drawn;
    const ref = chosen || referenceTag(tags, infos);
    select.value = ref;
    setRepoMeta(tags.length, infos);
    const i = infos.get(ref);
    const box = $('#ov-content');
    if (!i) { box.innerHTML = '<div class="panel ov-section"><span class="skeleton"></span></div>'; return; }
    if (i instanceof Error) { box.innerHTML = `<div class="error-box">${esc(ref)}: ${esc(i.message)}</div>`; return; }

    let labels;
    try { labels = await imageLabels(repo, i); } catch { labels = undefined; }
    if (gen !== state.gen || ticket !== drawn) return;
    const oci = ociInfo(labels);

    const lc = latestCreated(infos);
    // Several tags can share the newest date (1.4.0 = latest): prefer the explicit version, deterministically.
    const newest = lc ? tags.filter((t) => { const x = infos.get(t); return x && !(x instanceof Error) && x.created === lc; }).sort(naturalCmp) : [];
    const lastTag = newest.find((t) => t !== 'latest') || newest[0] || null;
    const stat = (label, value, sub = '') => `<div class="panel ov-stat"><div class="label">${label}</div><div class="v">${value}</div>${sub ? `<div class="sub">${sub}</div>` : ''}</div>`;
    const plats = i.platforms.map((p) => `<span class="badge muted">${esc(platformName(p))}</span>`).join('') || '<span class="muted">—</span>';
    const pull = `docker pull ${pullRef(repo, ref)}`;

    let about = '', details;
    if (!oci.title && !oci.description && !oci.rows.length) {
      details = `<div class="panel ov-section">
        <div class="section-title">Information</div>
        <p class="muted">This image declares no OCI labels.</p>
        <p class="muted">Add some to its Dockerfile to describe the image here, for example:</p>
        <pre class="pre">LABEL org.opencontainers.image.description="…"
LABEL org.opencontainers.image.source="https://…"</pre>
      </div>`;
    } else {
      if (oci.title || oci.description) about = `<div class="ov-about">${oci.title ? `<h2 class="ov-title">${esc(oci.title)}</h2>` : ''}${oci.description ? `<p class="ov-desc">${esc(oci.description)}</p>` : ''}</div>`;
      details = oci.rows.length ? `<div class="panel ov-section"><div class="section-title">Information</div>${kv(oci.rows.map((r) => [r.label, ociRowValue(r)]))}</div>` : '';
    }

    box.innerHTML = `
      ${about}
      <div class="ov-stats">
        ${stat('Tags', tags.length)}
        ${stat('Last pushed tag', lastTag ? `<span class="tag-name">${esc(lastTag)}</span>` : '—', lc ? `<span title="${esc(fullDate(lc))}">${esc(ago(lc))}</span>` : '')}
        ${stat('Platforms', `<span class="badges">${plats}</span>`, `tag ${esc(ref)}`)}
        ${stat('Size', esc(size(i.size)), `tag ${esc(ref)}, compressed`)}
      </div>
      ${details}
      <div class="panel ov-section">
        <div class="section-title">Pull command</div>
        <div class="pull"><pre class="pre">${esc(pull)}</pre>${copyBtn(pull, 'Copy command')}</div>
      </div>`;
  };

  let raf = 0;
  const scheduleDraw = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; if (gen === state.gen) draw(); }); };
  select.addEventListener('change', () => { chosen = select.value; draw(); });
  draw();
  for (const t of tags) {
    loadManifest(repo, t)
      .then((i) => infos.set(t, i))
      .catch((e) => infos.set(t, e))
      .finally(() => { if (gen === state.gen) scheduleDraw(); });
  }
}

/* ---------- details modal ---------- */

function kv(rows) {
  return `<dl class="kv">${rows.filter(([, v]) => v != null && v !== '').map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join('')}</dl>`;
}

function renderImage(img) {
  const c = img.config;
  let html = '';
  if (!c) return '<p class="muted">Image configuration unavailable.</p>';
  const cfg = c.config || {};
  const fmt = (a) => (a && a.length ? `<code>${esc(a.join(' '))}</code>` : null);
  html += kv([
    ['Created', c.created ? `${esc(fullDate(c.created))} <span class="muted">(${esc(ago(c.created))})</span>` : null],
    ['Platform', esc(platformName(c))],
    ['Size', `${esc(size(img.size))} <span class="muted">(${plural(img.layers?.length || 0, 'layer', 'layers')}, compressed)</span>`],
    ['Digest', `<span class="digest"><code>${esc(img.digest)}</code>${copyBtn(img.digest)}</span>`],
    ['Entrypoint', fmt(cfg.Entrypoint)],
    ['Command', fmt(cfg.Cmd)],
    ['Working dir', cfg.WorkingDir ? `<code>${esc(cfg.WorkingDir)}</code>` : null],
    ['User', cfg.User ? `<code>${esc(cfg.User)}</code>` : null],
    ['Ports', cfg.ExposedPorts ? Object.keys(cfg.ExposedPorts).map((p) => `<span class="badge">${esc(p)}</span>`).join(' ') : null],
    ['Volumes', cfg.Volumes ? Object.keys(cfg.Volumes).map((p) => `<code>${esc(p)}</code>`).join(', ') : null],
    ['Author', c.author ? esc(c.author) : null],
  ]);
  if (cfg.Labels && Object.keys(cfg.Labels).length) {
    html += `<div class="section-title">Labels</div><table class="mini"><tbody>${Object.entries(cfg.Labels).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `<tr><td class="mono">${esc(k)}</td><td>${/^https?:\/\//.test(v) ? `<a href="${esc(v)}" target="_blank" rel="noopener noreferrer">${esc(v)}</a>` : esc(v)}</td></tr>`).join('')}</tbody></table>`;
  }
  if (cfg.Env?.length) {
    html += `<div class="section-title">Environment variables</div><pre class="pre">${esc(cfg.Env.join('\n'))}</pre>`;
  }
  if (c.history?.length) {
    const layers = img.layers || [];
    let li = 0;
    const rows = c.history.map((h) => {
      const layer = h.empty_layer ? null : layers[li++];
      const cmd = (h.created_by || h.comment || '').replace(/^\/bin\/sh -c #\(nop\)\s*/, '').replace(/^\/bin\/sh -c /, 'RUN ');
      return `<tr><td class="cmd">${esc(cmd)}</td><td class="num">${layer ? esc(size(layer.size)) : '<span class="muted">—</span>'}</td></tr>`;
    });
    html += `<div class="section-title">History (${plural(c.history.length, 'step', 'steps')})</div><table class="mini history"><thead><tr><th>Instruction</th><th class="num">Size</th></tr></thead><tbody>${rows.join('')}</tbody></table>`;
  }
  return html;
}

async function openDetails(repo, tag) {
  const dlg = $('#details');
  const body = $('#details-body');
  $('#details-title').textContent = `${repo}:${tag}`;
  body.innerHTML = '<span class="skeleton"></span>';
  dlg.showModal();
  let info;
  try {
    info = await loadManifest(repo, tag);
  } catch (e) {
    body.innerHTML = `<div class="error-box">${esc(e.message)}</div>`;
    return;
  }
  const pull = `docker pull ${pullRef(repo, tag)}`;
  let html = `<div class="pull"><pre class="pre">${esc(pull)}</pre>${copyBtn(pull, 'Copy command')}</div>`;
  html += '<div class="section-title">Manifest</div>';
  html += kv([
    ['Digest', `<span class="digest"><code>${esc(info.digest)}</code>${copyBtn(info.digest)}</span>`],
    ['Type', `<code>${esc(info.mediaType)}</code>`],
    ['Total size', esc(size(info.size))],
    ['Pull by digest', `<span class="digest"><code>${esc(pullRef(repo, info.digest))}</code>${copyBtn(pullRef(repo, info.digest))}</span>`],
  ]);

  if (!info.index) {
    body.innerHTML = `${html}<div class="section-title">Image</div>${renderImage(info)}`;
    return;
  }
  html += `<div class="section-title">Platforms</div><div class="platform-tabs">${info.platforms.map((p, i) => `<button class="btn sm${i === 0 ? ' active' : ''}" type="button" data-plat="${esc(p.digest)}">${esc(platformName(p))} · ${esc(size(p.size))}</button>`).join('')}</div><div id="plat-body"></div>`;
  body.innerHTML = html;
  const showPlat = async (digest) => {
    for (const b of body.querySelectorAll('[data-plat]')) b.classList.toggle('active', b.dataset.plat === digest);
    const pb = $('#plat-body', body);
    pb.innerHTML = '<span class="skeleton"></span>';
    try {
      const img = await loadManifest(repo, digest);
      if ($('[data-plat].active', body)?.dataset.plat === digest) pb.innerHTML = renderImage(img);
    } catch (e) {
      pb.innerHTML = `<div class="error-box">${esc(e.message)}</div>`;
    }
  };
  body.querySelector('.platform-tabs').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-plat]');
    if (b) showPlat(b.dataset.plat);
  });
  if (info.platforms.length) showPlat(info.platforms[0].digest);
}

/* ---------- delete ---------- */

function confirmDelete(repo, selection, allTags, infos, done) {
  // A manifest is deleted by digest: every tag pointing to it disappears too.
  const groups = new Map(); // ref (digest or tag) -> tags affected
  for (const t of selection) {
    const i = infos.get(t);
    const ref = i && !(i instanceof Error) ? i.digest : t;
    if (!groups.has(ref)) {
      const affected = i && !(i instanceof Error)
        ? allTags.filter((x) => infos.get(x)?.digest === i.digest)
        : [t];
      groups.set(ref, affected);
    }
  }
  const affected = [...new Set([...groups.values()].flat())];
  const extra = affected.filter((t) => !selection.includes(t));

  const dlg = $('#confirm');
  $('#confirm-body').innerHTML = `
    <p>Delete ${affected.length > 1 ? `these <strong>${affected.length}</strong> tags` : 'this tag'} from <strong>${esc(repo)}</strong>?</p>
    <ul class="list">${affected.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>
    ${extra.length ? `<div class="notice">⚠ ${extra.map((t) => `<code>${esc(t)}</code>`).join(', ')} ${extra.length > 1 ? 'point' : 'points'} to the same image and will be deleted too (deletion is by digest).</div>` : ''}
    <div class="notice">Disk space is only freed after a registry <em>garbage collect</em> (see the README).</div>`;
  const ok = $('#confirm-ok');
  ok.disabled = false;
  ok.textContent = 'Delete';
  dlg.showModal();

  ok.onclick = async () => {
    ok.disabled = true;
    ok.textContent = 'Deleting…';
    let okCount = 0;
    const errors = [];
    for (const [ref, tags] of groups) {
      try {
        await api(`/api/manifest?repo=${encodeURIComponent(repo)}&ref=${encodeURIComponent(ref)}`, { method: 'DELETE' });
        okCount += tags.length;
      } catch (e) {
        errors.push(e);
        if (e.code === 'DELETE_DISABLED' || e.code === 'READ_ONLY') break;
      }
    }
    dlg.close();
    if (okCount) toast(`${plural(okCount, 'tag', 'tags')} deleted`, 'ok');
    if (errors.length) {
      const e = errors[0];
      toast(e.code === 'DELETE_DISABLED'
        ? 'Deletion is disabled on the registry: set REGISTRY_STORAGE_DELETE_ENABLED=true.'
        : `Delete failed: ${e.message}`, 'error');
    }
    if (okCount) done();
  };
}

/* ---------- router & boot ---------- */

function route() {
  state.gen++;
  headerSearch = null;
  for (const d of document.querySelectorAll('dialog[open]')) d.close();
  const hash = location.hash.slice(1).split('?')[0] || '/';
  if (hash.startsWith('/r/') && hash.length > 3) {
    const tab = new URLSearchParams(location.hash.split('?')[1] || '').get('tab') === 'overview' ? 'overview' : 'tags';
    renderRepoShell(decodeURIComponent(hash.slice(3)), tab);
  }
  else renderRepos();
}

document.addEventListener('click', (ev) => {
  const c = ev.target.closest('[data-copy]');
  if (c) { ev.stopPropagation(); copy(c.dataset.copy); return; }
  if (ev.target.closest('[data-close]')) ev.target.closest('dialog')?.close();
});
for (const dlg of document.querySelectorAll('dialog')) {
  // Close when clicking on the backdrop.
  dlg.addEventListener('click', (ev) => { if (ev.target === dlg) dlg.close(); });
}
$('#refresh').addEventListener('click', () => {
  state.repos = null;
  state.tagCounts.clear();
  state.manifests.clear();
  loadInfo();
  route();
});
window.addEventListener('hashchange', route);

loadInfo().finally(route);
