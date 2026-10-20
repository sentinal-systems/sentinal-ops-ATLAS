// Atlas renderer — draws snapshot truth. Engine is Invoke-AtlasScan.ps1.
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const LANE_COLORS = { product: '#3ddc97', pipeline: '#4da3ff', infra: '#c0a0ff', 'private-rd': '#ff9f43', archived: '#556' };
const fmtBytes = b => b >= 1e9 ? (b/1e9).toFixed(1)+' GB' : b >= 1e6 ? (b/1e6).toFixed(1)+' MB' : b >= 1e3 ? (b/1e3).toFixed(0)+' KB' : (b||0)+' B';

function squarify(items, x, y, w, h, out) {
  const total = items.reduce((s, i) => s + i.value, 0);
  if (!items.length || total <= 0 || w <= 0 || h <= 0) return;
  const row = [items[0]];
  let rest = items.slice(1);
  const worst = r => {
    const s = r.reduce((a, i) => a + i.value, 0);
    const side = Math.min(w, h);
    let mx = 0;
    for (const i of r) { const ar = Math.max((side * side * i.value * total) / (s * s), (s * s) / (side * side * i.value * total || 1)); mx = Math.max(mx, ar); }
    return mx;
  };
  while (rest.length && worst([...row, rest[0]]) <= worst(row)) { row.push(rest[0]); rest = rest.slice(1); }
  const horiz = w >= h;
  const rowSum = row.reduce((s, i) => s + i.value, 0);
  const frac = rowSum / total;
  let off = 0;
  for (const it of row) {
    const f = it.value / rowSum;
    const rw = horiz ? w * frac : w * f;
    const rh = horiz ? h * f : h * frac;
    out.push({ item: it, x: horiz ? x : x + off, y: horiz ? y + off : y, w: rw, h: rh });
    off += horiz ? rh : rw;
  }
  const nx = horiz ? x + w * frac : x, ny = horiz ? y : y + h * frac;
  squarify(rest, nx, ny, horiz ? w - w * frac : w, horiz ? h : h - h * frac, out);
}

async function refresh() {
  const st = await atlas.getAtlas();
  const a = st.atlas;
  const m = document.getElementById('atlasMeta');
  const tm = document.getElementById('treemap');
  if (!a) { m.textContent = 'no snapshot — click RUN ATLAS SCAN'; tm.innerHTML = ''; return; }
  m.textContent = `${a.generated_utc} · ${a.entities} entities · ${fmtBytes(a.total_bytes)} · ${(a.edges||[]).length} contract edges · ops: ${a.ops_repo || '?'}`;

  const rows = a.rows || [];
  const byParent = {};
  rows.forEach(r => { const p = r.parent || '_top'; (byParent[p] = byParent[p] || []).push(r); });
  const tops = rows.filter(r => !r.parent || !rows.some(o => o.id === r.parent));
  const groups = tops.map(t => {
    const kids = byParent[t.id] || [];
    const kidBytes = kids.reduce((s, k) => s + k.bytes, 0);
    // group entities share roots with children — member bytes only, or
    // the shared root double-counts into the rect.
    return { label: t.name || t.id, lane: t.lane, bytes: kids.length ? kidBytes : t.bytes,
             kids: [{ ...t, isSelf: true }, ...kids] };
  }).sort((x, y) => y.bytes - x.bytes);

  const W = tm.clientWidth || 900, H = tm.clientHeight || 600;
  const rects = [];
  squarify(groups.map(g => ({ value: g.bytes || 1, g })), 0, 0, W, H, rects);
  tm.innerHTML = '';
  for (const r of rects) {
    const g = r.item.g;
    if (r.w < 4 || r.h < 4) continue;
    const d = document.createElement('div');
    d.className = 'tm-cell';
    d.style.cssText = `left:${r.x}px;top:${r.y}px;width:${r.w}px;height:${r.h}px;border-color:${LANE_COLORS[g.lane] || '#456'}`;
    const kids = (g.kids || []).filter(k => !k.isSelf && k.bytes > 0).sort((x, y) => y.bytes - x.bytes).slice(0, 5);
    d.innerHTML = `<div class="tm-head" style="background:${LANE_COLORS[g.lane] || '#456'}22">
        <b>${esc(g.label)}</b> <span>${fmtBytes(g.bytes)}</span></div>
      ${r.w > 130 && r.h > 60 ? `<div class="tm-kids">${kids.map(k => `<div>${esc(k.name || k.id)} <i>${fmtBytes(k.bytes)}</i></div>`).join('')}</div>` : ''}`;
    tm.appendChild(d);
  }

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

atlas.onAtlasProgress(p => {
  document.getElementById('atlasBar').style.width = `${Math.round(p.i * 100 / p.total)}%`;
  document.getElementById('atlasScanLabel').textContent = `${p.i}/${p.total} — ${p.id}`;
});

refresh();
