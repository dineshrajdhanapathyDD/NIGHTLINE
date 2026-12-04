<#
.SYNOPSIS
  Synthesizes each narration segment with Amazon Polly and measures each clip.

.DESCRIPTION
  Reads narration.json, calls `aws polly synthesize-speech` (neural engine,
  voice Joanna, MP3) once per clip, and writes the clips plus durations.json
  to scripts/media/out/ (gitignored). Segments with a liveText get a second
  clip named <id>-live.mp3. Durations come from ffprobe.

  Polly synthesize-speech is the only AWS call. It creates no resources.
  Plain text is passed as --text file://... so no shell quoting touches it.

  -Only limits synthesis to the listed segment ids (a segment's -live clip is
  included with it). Durations for the other clips are kept from the existing
  durations.json, and their clips must already exist in out/clips.

.EXAMPLE
  # from frontend/
  $env:AWS_REGION = "us-east-1"
  .\scripts\media\synthesize.ps1 -FfmpegBin "C:\path\to\ffmpeg\bin"
  .\scripts\media\synthesize.ps1 -Only guest-entry,status
#>
[CmdletBinding()]
param(
  [string]$FfmpegBin = $env:NIGHTLINE_FFMPEG_BIN,
  [string]$Region = $(if ($env:AWS_REGION) { $env:AWS_REGION } else { "" }),
  [string[]]$Only = @()
)
$ErrorActionPreference = "Stop"

if (-not $Region) { throw "Set AWS_REGION (or pass -Region). The demo media pipeline does not assume a Region." }
if (-not $FfmpegBin) { throw "Pass -FfmpegBin or set NIGHTLINE_FFMPEG_BIN to the folder that holds ffprobe.exe." }
$ffprobe = Join-Path $FfmpegBin "ffprobe.exe"
if (-not (Test-Path $ffprobe)) { throw "ffprobe.exe not found in $FfmpegBin" }

$here = $PSScriptRoot
$out = Join-Path $here "out"
$clips = Join-Path $out "clips"
New-Item -ItemType Directory -Force -Path $clips | Out-Null

$narration = Get-Content -Raw -Encoding UTF8 (Join-Path $here "narration.json") | ConvertFrom-Json
$voice = $narration.voice
$utf8 = New-Object System.Text.UTF8Encoding($false)

# `powershell -File` passes "a,b" as one string; accept both forms.
$Only = @($Only | ForEach-Object { $_ -split "," } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
$known = @($narration.segments | ForEach-Object { $_.id })
foreach ($id in $Only) { if ($known -notcontains $id) { throw "narration.json has no segment $id" } }

$jobs = @()
foreach ($segment in $narration.segments) {
  if ($Only.Count -gt 0 -and $Only -notcontains $segment.id) { continue }
  $jobs += [pscustomobject]@{ Clip = $segment.id; Text = $segment.text }
  if ($segment.PSObject.Properties.Name -contains "liveText") {
    $jobs += [pscustomobject]@{ Clip = "$($segment.id)-live"; Text = $segment.liveText }
  }
}

$durations = [ordered]@{}
$previousPath = Join-Path $out "durations.json"
if ($Only.Count -gt 0) {
  # Keep the measured durations of clips that are not re-synthesized.
  if (-not (Test-Path $previousPath)) { throw "-Only needs an existing durations.json; run a full synthesis first." }
  $previous = (Get-Content -Raw -Encoding UTF8 $previousPath | ConvertFrom-Json).durations
  foreach ($segment in $narration.segments) {
    $clipIds = @($segment.id)
    if ($segment.PSObject.Properties.Name -contains "liveText") { $clipIds += "$($segment.id)-live" }
    foreach ($clipId in $clipIds) {
      if ($Only -contains $segment.id) { $durations[$clipId] = $null; continue }
      if (-not (Test-Path (Join-Path $clips "$clipId.mp3"))) { throw "Missing clip $clipId.mp3; synthesize it too." }
      $durations[$clipId] = $previous.$clipId
    }
  }
}
$characters = 0
foreach ($job in $jobs) {
  $mp3 = Join-Path $clips "$($job.Clip).mp3"
  # The text goes through a file:// parameter so no shell quoting touches it.
  $request = Join-Path $out "polly-$($job.Clip).txt"
  [System.IO.File]::WriteAllText($request, $job.Text, $utf8)

  & aws polly synthesize-speech --region $Region --engine $voice.engine --voice-id $voice.voiceId `
    --output-format $voice.outputFormat --text-type text --text "file://$request" $mp3 | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Polly synthesis failed for $($job.Clip)" }
  Remove-Item $request

  $seconds = [double](& $ffprobe -v error -show_entries format=duration -of default=nw=1:nk=1 $mp3)
  $durations[$job.Clip] = [math]::Round($seconds, 3)
  $characters += $job.Text.Length
  Write-Host ("{0,-20} {1,7:N2} s {2,5} chars" -f $job.Clip, $seconds, $job.Text.Length)
}

$result = [ordered]@{
  generatedAt = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
  voice       = "$($voice.voiceId) ($($voice.engine))"
  characters  = $characters
  durations   = $durations
}
[System.IO.File]::WriteAllText((Join-Path $out "durations.json"), ($result | ConvertTo-Json -Depth 4), $utf8)

$main = 0.0
foreach ($segment in $narration.segments) { $main += $durations[$segment.id] }
Write-Host ("Polly characters: {0}. Spoken length with FALLBACK wording: {1:N1} s" -f $characters, $main)
