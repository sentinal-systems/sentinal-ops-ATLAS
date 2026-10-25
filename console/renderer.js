// Atlas renderer — draws snapshot truth. Engine is Invoke-AtlasScan.ps1.
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const LANE_COLORS = { product: '#3ddc97', pipeline: '#4da3ff', infra: '#c0a0ff', 'private-rd': '#ff9f43', archived: '#556' };
const fmtBytes = b => b >= 1e9 ? (b/1e9).toFixed(1)+' GB' : b >= 1e6 ? (b/1e6).toFixed(1)+' MB' : b >= 1e3 ? (b/1e3).toFixed(0)+' KB' : (b||0)+' B';
const fmtDate = s => s ? String(s).slice(0, 10) : '—';

let currentAtlas = null;   // latest.json payload
let currentState = null;   // full getAtlas() state
const drillPath = [];      // entity ids — drill-down stack
let selectedId = null;     // entity shown in the detail pane
let flatMode = false;      // treemap: grouped vs flat-all-entities
let tmZoom = 1;            // treemap layout zoom — inner canvas grows, scrollbox scrolls

function byId(rows, id) { return rows.find(r => r.id === id); }
function kidsOf(rows, id) { return rows.filter(r => r.parent === id); }
function topRows(rows)  { return rows.filter(r => !r.parent || !rows.some(o => o.id === r.parent)); }

// squarified treemap — textbook version working in pixel AREAS.
// items: [{value, ...payload}] sorted desc by caller; out: [{item,x,y,w,h}]
function squarify(items, x, y, w, h, out) {
  if (!items.length || w < 1 || h < 1) return;
  const total = items.reduce((s, i) => s + i.value, 0);
  if (total <= 0) return;
  const scale = (w * h) / total;
  const q = items.map(i => ({ item: i, area: Math.max(i.value, 0) * scale }));
  const side = Math.min(w, h);              // row always runs along the short side
  const aspect = (sum, mx, mn) => Math.max((side * side * mx) / (sum * sum), (sum * sum) / (side * side * mn));

  // greedy row packing: extend while worst aspect improves
  const row = [];
  let rowArea = 0, rowMax = 0, rowMin = Infinity;
  while (q.length) {
    const a = q[0].area;
    if (row.length && aspect(rowArea + a, Math.max(rowMax, a), Math.min(rowMin, a)) > aspect(rowArea, rowMax, rowMin)) break;
    row.push(q.shift()); rowArea += a; rowMax = Math.max(rowMax, a); rowMin = Math.min(rowMin, a);
  }
  if (w >= h) {                             // vertical column on the left
    const thick = rowArea / h;
    let off = y;
    for (const c of row) { const ch = c.area / thick; out.push({ item: c.item, x, y: off, w: thick, h: ch }); off += ch; }
    squarify(q.map(c => c.item), x + thick, y, w - thick, h, out);
  } else {                                  // horizontal band on top
    const thick = rowArea / w;
    let off = x;
    for (const c of row) { const cw = c.area / thick; out.push({ item: c.item, x: off, y, w: cw, h: thick }); off += cw; }
    squarify(q.map(c => c.item), x, y + thick, w, h - thick, out);
  }
}

function renderBreadcrumb(a) {
  const bc = document.getElementById('breadcrumb');
  const crumbs = [{ id: null, label: 'ATLAS' }]
    .concat(drillPath.map(id => ({ id, label: (byId(a.rows, id) || {}).name || id })));
  bc.innerHTML = crumbs.map((c, i) =>
    `<span class="crumb ${i === crumbs.length - 1 ? 'cur' : ''}" data-i="${i}">${esc(c.label)}</span>`).join('<span class="sep">/</span>')
    + `<span class="tm-ctl" id="zoomOut">−</span><span class="tm-ctl" id="zoomFit">${Math.round(tmZoom * 100)}%</span><span class="tm-ctl" id="zoomIn">+</span>`
    + `<span class="flat-toggle" id="flatToggle">${flatMode ? '◈ grouped' : '□ flat'}</span>`;
  bc.querySelectorAll('.crumb').forEach(el => el.onclick = () => {
    drillPath.length = +el.dataset.i;
    selectedId = drillPath[drillPath.length - 1] || null;
    render(currentState);
  });
  document.getElementById('flatToggle').onclick = () => {
    flatMode = !flatMode;
    if (flatMode) tmZoom = autoZoom(currentState.atlas); // 128 cells need room
    render(currentState);
  };
  document.getElementById('zoomIn').onclick  = () => { tmZoom = Math.min(8, tmZoom * 1.3); render(currentState); };
  document.getElementById('zoomOut').onclick = () => { tmZoom = Math.max(1, tmZoom / 1.3); render(currentState); };
  document.getElementById('zoomFit').onclick = () => { tmZoom = flatMode ? autoZoom(currentState.atlas) : 1; render(currentState); };
}

// zoom that keeps ~flat cells legible: target ~90px average cell height
function autoZoom(a) {
  const sc = document.getElementById('tmScroll');
  const W = sc.clientWidth || 900, H = sc.clientHeight || 400;
  const n = (a && a.rows ? a.rows.length : 128) || 128;
  const cellsPerRow = Math.max(1, Math.floor(W / 110));
  const rowsNeeded = Math.ceil(n / cellsPerRow);
  return Math.min(8, Math.max(1, (rowsNeeded * 60) / H));
}

// ---- proper nested treemap ------------------------------------------------
// Tree: group entity → child entities (registry `parent`) → scanned top-level
// dirs. A parent's value is its own scanned bytes; children tile INSIDE it and
// a "(rest)" leaf absorbs whatever the children don't account for — so nothing
// is skipped and nothing double-counts.
function buildNode(e, rows) {
  const kids = kidsOf(rows, e.id).map(k => buildNode(k, rows));
  const dirKids = (e.children || []).map(c =>
    ({ name: c.name === '(root)' ? '(files at root)' : c.name, value: c.bytes || 0, lane: e.lane, isDir: true, owner: e.id }));
  let children, value;
  if (kids.length) {
    const childBytes = kids.reduce((s, k) => s + k.value, 0);
    children = [...kids];
    const rest = (e.bytes || 0) - childBytes;
    if (rest > 0) children.push({ name: '(unregistered content)', value: rest, lane: e.lane, isDir: true, owner: e.id });
    value = Math.max(e.bytes || 0, childBytes); // kids may live outside parent's scanned path
  } else {
    children = dirKids;
    value = Math.max(e.bytes || 0, children.reduce((s, c) => s + c.value, 0));
  }
  return { e, id: e.id, name: e.name || e.id, lane: e.lane, value, children, isDir: false };
}

// recursive layout: node rect = border + header strip; children squarify inside
function layoutNode(node, x, y, w, h, depth, out) {
  if (w < 1 || h < 1) return;
  out.push({ node, x, y, w, h, depth });
  if (!node.children || !node.children.length) return;
  const headerH = (w > 70 && h > 30) ? 14 : 0;
  const ix = x + 1, iy = y + headerH + 1, iw = w - 2, ih = h - headerH - 2;
  if (iw < 4 || ih < 4) return;
  const items = node.children.map(c => ({ c, value: c.value || 1 })).sort((a, b) => b.value - a.value);
  const rects = [];
  squarify(items, 0, 0, iw, ih, rects);
  for (const r of rects) layoutNode(r.item.c, ix + r.x, iy + r.y, r.w, r.h, depth + 1, out);
}

function renderTreemap(a) {
  const tm = document.getElementById('treemap');
  const rows = a.rows || [];
  let roots;
  if (flatMode) {
    roots = rows.map(r => ({ e: r, id: r.id, name: r.name || r.id, lane: r.lane, value: r.bytes || 1, children: [] }));
  } else {
    const parentId = drillPath[drillPath.length - 1] || null;
    const level = parentId ? kidsOf(rows, parentId) : topRows(rows);
    roots = level.map(e => buildNode(e, rows));
  }
  roots.sort((x, y) => y.value - x.value);

  const sc = document.getElementById('tmScroll');
  const W = (sc.clientWidth || 900) - 2;
  const H = Math.max(sc.clientHeight || 400, Math.round((sc.clientHeight || 400) * tmZoom));
  tm.style.width = W + 'px';
  tm.style.height = H + 'px';
  const rects = [];
  squarify(roots.map(n => ({ n, value: n.value || 1 })), 0, 0, W, H, rects);

  tm.innerHTML = '';
  const frag = document.createDocumentFragment();
  for (const r of rects) {
    const all = [];
    layoutNode(r.item.n, r.x, r.y, r.w, r.h, 0, all);
    for (const c of all) {
      if (c.w < 2 || c.h < 2) continue;
      const n = c.node;
      const color = LANE_COLORS[n.lane] || '#456';
      const d = document.createElement('div');
      d.className = 'tm-cell' + (n.isDir ? ' dir' : ' ent') + (n.id === selectedId ? ' sel' : '');
      d.title = `${n.name}\n${fmtBytes(n.value)}${n.isDir ? '' : ` · ${n.e.files ?? '?'} files\n${n.e.local_path || ''}`}`;
      d.style.cssText = `left:${c.x}px;top:${c.y}px;width:${c.w}px;height:${c.h}px;border-color:${color};z-index:${c.depth}`;
      if (!n.isDir && c.w > 70 && c.h > 30) {
        d.innerHTML = `<div class="tm-head" style="background:${color}22"><b>${esc(n.name)}</b><span>${fmtBytes(n.value)}</span></div>`;
      } else if (c.w > 34 && c.h > 14) {
        d.innerHTML = `<div class="tm-mini">${esc(n.name)}</div>`;
      }
      const entityId = n.isDir ? n.owner : n.id;
      d.onclick = () => { selectedId = entityId; render(currentState); };
      d.ondblclick = () => {
        if (!n.isDir && kidsOf(rows, n.id).length && !flatMode) { drillPath.push(n.id); selectedId = n.id; render(currentState); }
      };
      frag.appendChild(d);
    }
  }
  tm.appendChild(frag);
  if (!roots.length) tm.innerHTML = '<div class="tm-empty">nothing at this level</div>';
}

function renderDetail(a) {
  const dl = document.getElementById('detail');
  const e = selectedId && byId(a.rows, selectedId);
  if (!e) { dl.classList.add('hidden'); dl.innerHTML = ''; return; }
  dl.classList.remove('hidden');
  const g = e.git || {};
  const exts = (e.top_ext || []).slice(0, 6);
  const extMax = exts.length ? exts[0].bytes : 1;
  const dirs = (e.children || []).filter(c => c.name !== '(root)').slice(0, 12);
  const dirMax = dirs.length ? Math.max(...dirs.map(c => c.bytes)) : 1;
  dl.innerHTML = `
    <div class="d-head"><b style="color:${LANE_COLORS[e.lane] || '#456'}">${esc(e.name || e.id)}</b>
      <span class="d-path">${esc(e.local_path || 'no local path')}</span>
      <span class="d-meta">${e.lane} · ${e.state} · ${fmtBytes(e.bytes)} · ${e.files ?? '?'} files · ${e.dirs ?? '?'} dirs · newest ${fmtDate(e.newest_utc)}${g.is_repo ? ` · git:${esc(g.branch || '?')}${g.dirty ? ` (${g.dirty} dirty)` : ''}` : ''}</span>
    </div>
    <div class="d-cols">
      <div class="d-col"><h3>TOP DIRS</h3>${dirs.map(c =>
        `<div class="d-row"><div class="d-bar" style="width:${Math.round(c.bytes * 100 / dirMax)}%"></div><span class="d-label">${esc(c.name)}</span><i>${fmtBytes(c.bytes)}</i></div>`).join('') || '<div class="d-row">none</div>'}</div>
      <div class="d-col"><h3>TOP EXTENSIONS</h3>${exts.map(x =>
        `<div class="d-row"><div class="d-bar ext" style="width:${Math.round(x.bytes * 100 / extMax)}%"></div><span class="d-label">${esc(x.ext)}</span><i>${fmtBytes(x.bytes)}</i></div>`).join('') || '<div class="d-row">none</div>'}</div>
    </div>`;
}

function renderList(a) {
  const el = document.getElementById('entityList');
  const rows = [...(a.rows || [])].sort((x, y) => (y.bytes || 0) - (x.bytes || 0));
  el.innerHTML = rows.map(r =>
    `<div class="e-row ${r.id === selectedId ? 'sel' : ''}" data-id="${esc(r.id)}">
      <span class="lh-name"><i class="dot" style="background:${LANE_COLORS[r.lane] || '#456'}"></i>${esc(r.name || r.id)}</span>
      <span class="lh-lane">${esc(r.lane)}</span><span class="lh-state">${esc(r.state)}</span>
      <span class="lh-size">${fmtBytes(r.bytes)}</span><span class="lh-files">${r.files ?? '—'}</span><span class="lh-new">${fmtDate(r.newest_utc)}</span>
    </div>`).join('');
  el.querySelectorAll('.e-row').forEach(row => {
    row.onclick = () => { selectedId = row.dataset.id; render(currentState); };
    row.ondblclick = () => {
      const id = row.dataset.id;
      if (kidsOf(a.rows, id).length) {
        drillPath.length = 0; // rebuild path from root to id
        let cur = id, chain = [];
        while (cur) { chain.unshift(cur); cur = (byId(a.rows, cur) || {}).parent; }
        drillPath.push(...chain); selectedId = id;
      } else selectedId = id;
      render(currentState);
    };
  });
}

function renderRail(a, st) {
  document.getElementById('edgeList').innerHTML = (a.edges || [])
    .map(e => `<div class="edge">${esc(e.from)} → ${esc(e.to)}<span class="sub">${esc(e.contract)}</span></div>`)
    .join('') || 'no contract edges declared yet';

  document.getElementById('snapList').innerHTML = (st.atlasSnapshots || []).slice(-8).reverse()
    .map(s => `<div class="p">◈ ${esc(s)}</div>`).join('') || 'none';

  const dl = document.getElementById('deltaList');
  const prev = st.atlasPrev;
  if (prev && prev.rows) {
    const prevById = {};
    prev.rows.forEach(r => { prevById[r.id] = r; });
    const deltas = a.rows.map(r => ({
      name: r.name || r.id, d: r.bytes - ((prevById[r.id] || {}).bytes || 0), isNew: !prevById[r.id]
    })).filter(x => x.d !== 0 || x.isNew).sort((x, y) => Math.abs(y.d) - Math.abs(x.d)).slice(0, 10);
    dl.innerHTML = deltas.map(x =>
      `<div class="edge">${esc(x.name)}<span class="sub">${x.isNew ? 'NEW · ' : ''}${x.d > 0 ? '+' : ''}${fmtBytes(Math.abs(x.d))}</span></div>`).join('')
      || 'no change vs previous snapshot';
  } else {
    dl.innerHTML = 'need ≥2 snapshots for deltas';
  }
}

function render(st) {
  currentState = st;
  const a = st.atlas;
  const m = document.getElementById('atlasMeta');
  if (!a) {
    m.textContent = 'no snapshot — click RUN ATLAS SCAN';
    document.getElementById('treemap').innerHTML = '';
    document.getElementById('entityList').innerHTML = '';
    return;
  }
  currentAtlas = a;
  m.textContent = `${a.generated_utc} · ${a.entities} entities · ${fmtBytes(a.total_bytes)} · ${(a.edges||[]).length} contract edges · ops: ${a.ops_repo || '?'}`;
  renderBreadcrumb(a);
  renderTreemap(a);
  renderDetail(a);
  renderList(a);
  renderRail(a, st);
}

async function refresh() { render(await atlas.getAtlas()); }

document.getElementById('runAtlas').onclick = async () => {
  const m = document.getElementById('atlasMeta');
  const wrap = document.getElementById('atlasProgress');
  const bar = document.getElementById('atlasBar');
  const lbl = document.getElementById('atlasScanLabel');
  m.textContent = 'scanning declared roots…';
  wrap.classList.remove('hidden');
  bar.style.width = '0%'; lbl.textContent = 'starting…';
  const r = await atlas.runAtlas();
  wrap.classList.add('hidden');
  const lines = (r.stdout || '').split('\n').filter(l => l && !l.startsWith('PROGRESS'));
  m.textContent = r.ok ? (lines.find(l => l.startsWith('atlas-scan')) || `exit ${r.code}`)
                       : `scan failed: ${(r.stderr || '').split('\n')[0] || 'spawn error'}`;
  refresh();
};

document.getElementById('exportBtn').onclick = async () => {
  const m = document.getElementById('atlasMeta');
  m.textContent = 'exporting…';
  const r = await atlas.exportReport();
  m.textContent = r.ok ? `exported → ${r.dir}` : `export failed: ${r.error}`;
};

atlas.onAtlasProgress(p => {
  document.getElementById('atlasBar').style.width = `${Math.round(p.i * 100 / p.total)}%`;
  document.getElementById('atlasScanLabel').textContent = `${p.i}/${p.total} — ${p.id}`;
});

// wheel scrolls the treemap box (native overflow); ctrl+wheel zooms the layout
document.getElementById('tmScroll').addEventListener('wheel', e => {
  if (!e.ctrlKey) return; // plain wheel = scroll the box
  e.preventDefault();
  tmZoom = Math.min(8, Math.max(1, tmZoom * (e.deltaY < 0 ? 1.2 : 1 / 1.2)));
  if (currentState) render(currentState);
}, { passive: false });

window.addEventListener('resize', () => { if (currentState) renderTreemap(currentState.atlas); });

// open on whatever latest.json holds, then always run a fresh scan —
// Atlas on stale truth is worse than Atlas on a 2-minute-old scan.
// readonly (web/VPS surface): render the published bundle; scans run
// on the estate, not here.
refresh().then(() => { if (!window.atlas?.readonly) document.getElementById('runAtlas').click(); });
