// Web bridge — when a console is served over HTTP instead of Electron,
// window.ops / window.atlas don't exist (no preload). This defines
// fetch()-backed versions exposing the read-only VPS surface.
// Mutating actions (run scans/checks, exports) are stubbed honestly:
// the remote surface views the published estate state, it does not
// act on the estate.
(function () {
  const q = new URLSearchParams(location.search);
  let code = q.get('code') || sessionStorage.getItem('opsAdminCode') || '';
  if (code) sessionStorage.setItem('opsAdminCode', code);
  const base = location.pathname.replace(/\/(sentinal-(ops|atlas))\/.*/, '');
  const api = (p) =>
    fetch(base + p + (p.includes('?') ? '&' : '?') + 'code=' + encodeURIComponent(code))
      .then(r => r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)));

  if (!window.ops) {
    window.ops = {
      readonly: true,
      getState: () => api('/api/state'),
      runCheck: () => Promise.resolve({ ok: false, code: -1, stdout: '', stderr: 'view-only remote surface — doctrine checks run locally in Ops' }),
      exportReport: () => Promise.resolve({ ok: false, error: 'view-only remote surface — exports run locally' }),
    };
  }
  if (!window.atlas) {
    window.atlas = {
      readonly: true,
      getAtlas: () => api('/api/atlas'),
      runAtlas: () => Promise.resolve({ ok: false, code: -1, stdout: 'view-only remote surface — Atlas scans run on the estate, not the VPS\n', stderr: '' }),
      onAtlasProgress: () => {},
      exportReport: () => Promise.resolve({ ok: false, error: 'view-only remote surface — exports run locally' }),
    };
  }
})();
