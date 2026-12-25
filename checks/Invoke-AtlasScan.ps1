# Invoke-AtlasScan.ps1 - the Atlas engine.
# Reads the sentinal-ops registry (system of record), walks every
# entity's local_path, measures footprint (bytes, files, extension mix,
# git state, newest mtime), writes snapshots/<utc>.json + latest.json
# in THIS repo. Committed snapshots give "change over time" via diff.
param([string]$RepoRoot, [string]$OpsRepo)

$scriptDir = $PSScriptRoot
if (-not $scriptDir) { $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path }
if (-not $scriptDir) { $scriptDir = Get-Location }
if (-not $RepoRoot)   { $RepoRoot   = Split-Path -Parent $scriptDir }

# ops repo = registry source of truth (config override, else sibling default)
if (-not $OpsRepo) {
  $cfg = Join-Path $RepoRoot 'ops.config.json'
  if (Test-Path $cfg) {
    $c = Get-Content $cfg -Encoding UTF8 -Raw | ConvertFrom-Json
    $OpsRepo = Join-Path $RepoRoot $c.ops_repo
  }
}
if (-not $OpsRepo) { $OpsRepo = Join-Path $RepoRoot '..\sentinal-ops' }
$OpsRepo = [IO.Path]::GetFullPath($OpsRepo)

$regDir = Join-Path $OpsRepo 'registry'
$outDir = Join-Path $RepoRoot 'snapshots'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

# Load deterministically — statement-level foreach unrolls reliably;
# pipeline unrolling of ConvertFrom-Json output proved unreliable.
$entities = @()
foreach ($f in (Get-ChildItem $regDir -Filter *.json | Where-Object Name -ne 'SCHEMA.md')) {
  foreach ($e in (Get-Content $f.FullName -Encoding UTF8 -Raw | ConvertFrom-Json)) { $entities += $e }
}
Write-Host "loaded $($entities.Count) entities from $regDir"

# noise dirs pruned before descent + non-estate content excluded by name
# (007 First Light: third-party AAA install that shares a drive root —
#  never a Sentinal artifact, removed from the registry, kept out of scans)
$script:Prune = @('.git','node_modules','bin','obj','.vs','dist','out','__pycache__','.next','target','007 First Light')


# --- scan throttle (egate-derived, read-side) - 2026-12-25 ----------------
# the scan fleet killed its first run by flooding the seagate external:
# sustained random enumeration across millions of files errored the drive
# layer and both processes died silently. remediation per operator canon:
# smaller batches, do not flood. drive-class aware - c: is nvme and needs
# nothing; everything else gets paced. error-driven backoff: io exceptions
# escalate pacing (aimd shape, inherited from the cookers egate).
$script:PaceMs = 0          # adaptive, grows on io errors, decays on health
$script:WalkTicks = 0       # directories enumerated since last pace check
$script:IoErrors = 0

function Drive-Class([string]$path) {
  try {
    $root = [IO.Path]::GetPathRoot($path)
    $di = [IO.DriveInfo]$root
    if ($root -like 'C:*') { return 'system' }
    if ($di.DriveType -eq 'Fixed') { return 'fixed' }
    return 'external'
  } catch { return 'external' }
}

function Scan-Pace([string]$driveClass) {
  if ($driveClass -eq 'system') { return }
  $script:WalkTicks++
  # batch rhythm: check pacing every 250 directories, not every one -
  # per-directory sleeps would dominate scan time even when healthy
  if (($script:WalkTicks % 250) -ne 0) { return }
  $base = if ($driveClass -eq 'fixed') { 50 } else { 150 }
  $ms = $base + $script:PaceMs
  if ($ms -gt 0) { Start-Sleep -Milliseconds $ms }
}

function Walk-Pruned([string]$path, $acc, [string]$topName) {
  # Manual recursive walk — prunes noise dirs BEFORE descending so
  # node_modules/.git never even get enumerated.
  foreach ($item in [IO.Directory]::EnumerateFileSystemEntries($path)) {
    try {
      # Skip reparse points (symlinks/junctions): [IO.Directory]::Exists
      # FOLLOWS them, which double-counts e.g. Flutter .plugin_symlinks.
      # Copilot's indexer sees Dirent.isDirectory()/isFile() = false for
      # links, so skipping here keeps the two scanners in parity.
      $attr = [IO.File]::GetAttributes($item)
      if ($attr -band [IO.FileAttributes]::ReparsePoint) { continue }
      if ([IO.Directory]::Exists($item)) {
        $name = [IO.Path]::GetFileName($item)
        if ($script:Prune -contains $name) { continue }
        $acc.dirs++
        Scan-Pace $acc.driveClass
        Walk-Pruned $item $acc $(if ($null -eq $topName) { $name } else { $topName })
      } else {
        $fi = [IO.FileInfo]$item
        $acc.bytes += $fi.Length; $acc.files++
        $key = if ($topName) { $topName } else { '(root)' }
        if (-not $acc.top.Contains($key)) { $acc.top[$key] = 0L }
        $acc.top[$key] += $fi.Length
        $ext = if ($fi.Extension) { $fi.Extension.ToLower() } else { '(none)' }
        if (-not $acc.exts.Contains($ext)) { $acc.exts[$ext] = 0L }
        $acc.exts[$ext] += $fi.Length
        if (-not $acc.newest -or $fi.LastWriteTimeUtc -gt $acc.newest) { $acc.newest = $fi.LastWriteTimeUtc }
      }
    } catch {
      $script:IoErrors++
      # aimd backoff: errors escalate pacing hard, ceiling 5s per batch
      $script:PaceMs = [math]::Min($script:PaceMs + 250, 5000)
    }
  }
}

function Measure-Tree($path) {
  $res = [ordered]@{ bytes = 0L; files = 0; dirs = 0; exts = [ordered]@{}; newest = $null; top = [ordered]@{}; children = @(); driveClass = (Drive-Class $path) }
  try { Walk-Pruned $path $res $null } catch {}
  $res.children = @($res.top.GetEnumerator() | Sort-Object Value -Desc | Select-Object -First 12 |
    ForEach-Object { [ordered]@{ name = $_.Key; bytes = [long]$_.Value } })
  $res.Remove('top')
  return $res
}

$rows = [System.Collections.Generic.List[object]]::new()
$skipped = 0; $errs = 0
$total = $entities.Count; $i = 0
foreach ($e in $entities) {
  $i++
  Write-Output ("PROGRESS {0}/{1} {2}" -f $i, $total, $e.id)
  Write-Progress -Activity 'Atlas root scan' -Status "$($e.id) ($i/$total)" -PercentComplete ($i*100/$total)
  try {
    $lp = "$($e.local_path)"
    if ([string]::IsNullOrEmpty($lp) -or -not (Test-Path $lp)) { $skipped++; continue }
    $m = Measure-Tree $lp
    $git = [ordered]@{ is_repo = $false; dirty = 0; branch = $null }
    if (Test-Path (Join-Path $lp '.git')) {
      $git.is_repo = $true
      $git.branch = (git -C $lp rev-parse --abbrev-ref HEAD 2>$null)
      $git.dirty = (git -C $lp status --porcelain 2>$null | Measure-Object).Count
    }
    $topExt = @($m.exts.GetEnumerator() | Sort-Object Value -Desc | Select-Object -First 6 |
      ForEach-Object { [ordered]@{ ext = $_.Key; bytes = $_.Value } })
    # duty-cycle rest at the entity boundary - the batch seam. fixed gets
    # a beat, external gets a real rest so the drive cache can flush. paced
    # DOWN by health: no errors seen means the rest shrinks toward floor
    if ($m.driveClass -eq 'external') { Start-Sleep -Milliseconds (400 + $script:PaceMs) }
    elseif ($m.driveClass -eq 'fixed') { Start-Sleep -Milliseconds 100 }
    if ($script:IoErrors -eq 0 -and $script:PaceMs -gt 0) { $script:PaceMs = [math]::Max($script:PaceMs - 100, 0) }
    $rows.Add([PSCustomObject][ordered]@{
      id = $e.id; name = $e.name; lane = $e.lane; state = $e.state; parent = $e.parent
      local_path = $lp
      bytes = [long]$m.bytes; files = [int]$m.files; dirs = [int]$m.dirs
      newest_utc = if ($m.newest) { $m.newest.ToString('o') } else { $null }
      top_ext = $topExt
      children = @($m.children)
      git = $git
    }) | Out-Null
  } catch { $errs++; Write-Host "  !! $($e.id): $($_.Exception.Message)" }
}

# contract edges for the interweave graph
$edges = @()
foreach ($e in $entities) {
  $ins = @(); try { $ins = @($e.contracts_in) } catch {}
  foreach ($c in $ins) {
    foreach ($o in $entities) {
      $outs = @(); try { $outs = @($o.contracts_out) } catch {}
      if ($o.id -ne $e.id -and $outs -contains $c) {
        $edges += [ordered]@{ from = $o.id; to = $e.id; contract = $c }
      }
    }
  }
}

# deterministic output order: rows follow registry-file order which reshuffles
# on every registry edit — sorted ids make snapshot diffs semantic, not noise
$rows = @($rows | Sort-Object id)
$edges = @($edges | Sort-Object { $_.from }, { $_.to }, { $_.contract })

$totalBytes = ($rows | Measure-Object bytes -Sum).Sum
$snap = [ordered]@{
  generated_utc = (Get-Date).ToUniversalTime().ToString('o')
  ops_repo = $OpsRepo
  entities = $rows.Count; skipped_no_path = $skipped; errors = $errs
  total_bytes = [long]$totalBytes; total_files = ($rows | Measure-Object files -Sum).Sum
  excluded = '.git node_modules bin obj .vs dist out'
  throttle = [ordered]@{ io_errors = $script:IoErrors; final_pace_ms = $script:PaceMs }
  rows = $rows; edges = $edges
}

$json = ConvertTo-Json $snap -Depth 8
[IO.File]::WriteAllText((Join-Path $RepoRoot 'latest.json'), $json, [Text.UTF8Encoding]::new($false))
$stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMdd-HHmmss')
[IO.File]::WriteAllText((Join-Path $outDir "$stamp.json"), $json, [Text.UTF8Encoding]::new($false))

# retention: working tree keeps only the newest snapshot — history lives in
# git (every scan is committed), so old snapshot files are redundant weight.
Get-ChildItem $outDir -Filter '*.json' |
  Sort-Object Name -Descending |
  Select-Object -Skip 1 |
  Remove-Item -Force

$mb = [math]::Round($totalBytes/1MB,1)
"atlas-scan: $($rows.Count) entities | $mb MB | $($edges.Count) contract edges | skipped: $skipped | errors: $errs"
"  -> latest.json + snapshots\$stamp.json"
