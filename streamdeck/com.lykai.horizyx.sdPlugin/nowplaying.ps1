# Tells the Horizyx plugin which song Windows says is playing (the same information as the volume flyout).
# Started by plugin.js only while the canvas has a Now playing widget. Prints one line of JSON whenever something changes.
#   -Browser 1   also look at web browsers (off by default: that would show the title of any video in any tab)
param([int]$ParentId = 0, [int]$Browser = 0)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type -AssemblyName System.Runtime.WindowsRuntime
Add-Type -AssemblyName System.Drawing
$null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
$null = [Windows.Storage.Streams.IRandomAccessStreamWithContentType, Windows.Storage.Streams, ContentType = WindowsRuntime]
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1
$asStream = [System.IO.WindowsRuntimeStreamExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsStreamForRead' -and $_.GetParameters().Count -eq 1 } | Select-Object -First 1
function Wait-Op($op, $type) {
  $t = $asTask.MakeGenericMethod($type).Invoke($null, @($op))
  if (-not $t.Wait(4000)) { throw 'timeout' }
  $t.Result
}
# The cover as a small JPEG, so it is quick to send.
function Get-Cover($ref) {
  if (-not $ref) { return '' }
  try {
    $s = Wait-Op ($ref.OpenReadAsync()) ([Windows.Storage.Streams.IRandomAccessStreamWithContentType])
    $net = $asStream.Invoke($null, @($s))
    $img = [System.Drawing.Image]::FromStream($net)
    $k = [Math]::Min(1, 300 / [Math]::Max($img.Width, $img.Height))
    $bmp = New-Object System.Drawing.Bitmap $img, ([int][Math]::Max(1, $img.Width * $k)), ([int][Math]::Max(1, $img.Height * $k))
    $out = New-Object System.IO.MemoryStream
    $bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Jpeg)
    $bmp.Dispose(); $img.Dispose(); $net.Dispose()
    [Convert]::ToBase64String($out.ToArray())
  } catch { '' }
}
$browsers = 'chrome|msedge|edge|firefox|308046B0AF4A39CB|opera|brave|vivaldi|arc|librewolf|waterfox|zen|chromium|iexplore'
$mgr = Wait-Op ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
$last = ''; $song = ''; $cover = ''; $tries = 0
while ($true) {
  if ($ParentId -and -not (Get-Process -Id $ParentId -ErrorAction SilentlyContinue)) { exit }
  $info = $null
  try {
    $all = @($mgr.GetSessions() | Where-Object { $Browser -or $_.SourceAppUserModelId -notmatch $browsers })
    $pick = $all | Where-Object { "$($_.GetPlaybackInfo().PlaybackStatus)" -eq 'Playing' } | Select-Object -First 1
    if (-not $pick) { $pick = $all | Select-Object -First 1 }
    if ($pick) {
      $p = Wait-Op ($pick.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
      if ($p.Title) {
        $id = "$($p.Title)|$($p.Artist)"
        if ($id -ne $song) { $song = $id; $cover = ''; $tries = 0 }
        # Players often hand over the cover a moment after the title.
        if (-not $cover -and $tries -lt 6) { $tries++; $cover = Get-Cover $p.Thumbnail }
        $info = [ordered]@{ title = "$($p.Title)"; artist = "$($p.Artist)"; playing = "$($pick.GetPlaybackInfo().PlaybackStatus)" -eq 'Playing'; cover = $cover }
      }
    }
  } catch { $info = $null }
  $line = if ($info) { $info | ConvertTo-Json -Compress } else { '{"title":""}' }
  if ($line -ne $last) { $last = $line; [Console]::Out.WriteLine($line); [Console]::Out.Flush() }
  Start-Sleep -Milliseconds 1000
}
