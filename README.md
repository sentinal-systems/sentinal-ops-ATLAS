# Sentinal Ops — ATLAS

Ecosystem cartographer. WinDirStat-for-the-estate: treemap of every
registered entity's on-disk footprint, contract-edge graph (how
entities interweave), and snapshot diffs for change over time.

## How it works

```
sentinal-ops registry (source of truth, read-only)
        ↓  checks/Invoke-AtlasScan.ps1 — pruned root walk
snapshots/<utc>.json + latest.json   (in THIS repo)
        ↓
console/ — Electron treemap surface
```

- **Engine:** `checks/Invoke-AtlasScan.ps1` — walks each entity's
  `local_path`, measures bytes/files/ext-mix/git-state/newest-mtime.
  Emits `PROGRESS i/n <id>` lines for the UI.
- **Ops repo:** `ops.config.json` → path to the sentinal-ops checkout.
- **Doctrine:** reads the record; never writes back into it. Meta-layer
  only — no product may depend on Atlas at runtime.

## Run

```
cd console && npm install && npm start
```

## Snapshot diffs

Every scan writes a timestamped `snapshots/*.json`. The console's
DELTA panel compares latest vs previous — committed snapshots give the
"over time" axis through git history.
