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

ipcMain.handle('get-atlas', () => collectAtlas());
ipcMain.handle('run-atlas', () => runAtlas(mainWin));
