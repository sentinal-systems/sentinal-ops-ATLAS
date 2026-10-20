// Sentinal Atlas — Electron main.
// Renders atlas snapshots produced by checks/Invoke-AtlasScan.ps1.
// Engine/surface split: this app never produces truth, only reads it.
const { app, BrowserWindow, ipcMain } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const REPO = path.resolve(__dirname, '..');

function loadJson(p, fallback) {
  // PowerShell may emit a UTF-8 BOM (\uFEFF); JSON.parse throws on it.
  try { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); }
  catch { return fallback; }
}
function listDir(d) { try { return fs.readdirSync(d).filter(n => n.endsWith('.json')).sort(); } catch { return []; } }

function collectAtlas() {
  const snaps = listDir(path.join(REPO, 'snapshots'));
  return {
    atlas: loadJson(path.join(REPO, 'latest.json'), null),
    atlasSnapshots: snaps,
    atlasPrev: snaps.length >= 2 ? loadJson(path.join(REPO, 'snapshots', snaps[snaps.length - 2]), null) : null,
  };
}

function runAtlas(win) {
  const script = path.join(REPO, 'checks', 'Invoke-AtlasScan.ps1');
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-RepoRoot', REPO];
  return new Promise(resolve => {
    const ps = spawn('powershell', args, { cwd: REPO });
    let stdout = '', stderr = '', buf = '';
    ps.stdout.on('data', d => {
      stdout += d; buf += d;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);
        const m = line.match(/^PROGRESS (\d+)\/(\d+) (.+)$/);
        if (m && win && !win.isDestroyed())
          win.webContents.send('atlas-progress', { i: +m[1], total: +m[2], id: m[3] });
      }
    });
    ps.stderr.on('data', d => { stderr += d; });
    const timer = setTimeout(() => { try { ps.kill(); } catch {} }, 600000);
    ps.on('close', code => { clearTimeout(timer); resolve({ code, ok: code === 0, stdout, stderr }); });
    ps.on('error', e => { clearTimeout(timer); resolve({ code: -1, ok: false, stdout, stderr: String(e) }); });
  });
}

let mainWin = null;
app.whenReady().then(() => {
  const win = new BrowserWindow({
    width: 1500, height: 950,
    backgroundColor: '#0a0d12',
    title: 'Sentinal Atlas',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true },
  });
  win.loadFile('index.html');
  win.removeMenu();
  mainWin = win;
});

function exportReport() {
  const st = collectAtlas();
  const a = st.atlas;
  if (!a) return { ok: false, error: 'no snapshot to export — run a scan first' };
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const dir = path.join(REPO, 'exports', ts);
  fs.mkdirSync(dir, { recursive: true });

  const fmt = b => b >= 1e9 ? (b / 1e9).toFixed(1) + ' GB' : b >= 1e6 ? (b / 1e6).toFixed(1) + ' MB' : b >= 1e3 ? (b / 1e3).toFixed(0) + ' KB' : (b || 0) + ' B';
  const rows = [...(a.rows || [])].sort((x, y) => (y.bytes || 0) - (x.bytes || 0));
  const prev = st.atlasPrev;
  let deltaLines = ['need ≥2 snapshots'];
  if (prev && prev.rows) {
    const prevById = {}; prev.rows.forEach(r => { prevById[r.id] = r; });
    deltaLines = rows.map(r => ({ id: r.id, d: r.bytes - ((prevById[r.id] || {}).bytes || 0), isNew: !prevById[r.id] }))
      .filter(x => x.d !== 0 || x.isNew).sort((x, y) => Math.abs(y.d) - Math.abs(x.d)).slice(0, 25)
      .map(x => `- ${x.id}: ${x.isNew ? 'NEW · ' : ''}${x.d > 0 ? '+' : ''}${fmt(Math.abs(x.d))}`);
    if (!deltaLines.length) deltaLines = ['no change vs previous snapshot'];
  }

  const md = [
    `# Sentinal Atlas — export ${ts}`,
    ``,
    `scan: ${a.generated_utc} | entities: ${a.entities} | total: ${fmt(a.total_bytes)} | edges: ${(a.edges || []).length} | skipped: ${a.skipped ?? 0} | errors: ${a.errors ?? 0}`,
    `ops repo: ${a.ops_repo || '?'}`,
    ``,
    `## Entities by footprint`,
    ...rows.map(r => `- **${r.name || r.id}** — ${fmt(r.bytes)} · ${r.files ?? '?'} files · ${r.lane}/${r.state} · \`${r.local_path || 'none'}\``),
    ``,
    `## Contract edges`,
    ...((a.edges || []).length ? a.edges.map(e => `- ${e.from} → ${e.to} [${e.contract}]`) : ['none']),
    ``,
    `## Delta vs previous snapshot`,
    ...deltaLines,
  ].join('\n');

  fs.writeFileSync(path.join(dir, 'REPORT.md'), md, 'utf8');
  fs.writeFileSync(path.join(dir, 'latest.json'), JSON.stringify(a, null, 2), 'utf8');
  return { ok: true, dir };
}

ipcMain.handle('get-atlas', () => collectAtlas());
ipcMain.handle('run-atlas', () => runAtlas(mainWin));
ipcMain.handle('export-report', () => {
  try { return exportReport(); }
  catch (e) { return { ok: false, error: String(e) }; }
});
