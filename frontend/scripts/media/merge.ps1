<#
.SYNOPSIS
  Merges the recorded walk and the Polly clips into docs/media/nightline-demo.mp4
  and writes docs/media/nightline-demo.srt.

.DESCRIPTION
  Inputs (all in scripts/media/out/, gitignored):
    timeline.json   written by record.spec.ts: segment start offsets and clips
    clips/*.mp3     written by synthesize.ps1
    test-results/   Playwright output with the recorded video.webm
  Each clip is delayed to its measured segment start with adelay and mixed
  with amix; the result is padded to the video length and muxed as
  H.264 (CRF 28) + AAC at 1280x800. ffprobe then checks duration < 180 s and
  that both a video and an audio stream exist. No AWS calls.

.EXAMPLE
  # from frontend/
  .\scripts\media\merge.ps1 -FfmpegBin "C:\path\to\ffmpeg\bin"
#>
[CmdletBinding()]
param(
  [string]$FfmpegBin = $env:NIGHTLINE_FFMPEG_BIN,
  [int]$Crf = 28,
  [double]$MaxSeconds = 180,
  [double]$MaxMegabytes = 25
)
$ErrorActionPreference = "Stop"

if (-not $FfmpegBin) { throw "Pass -FfmpegBin or set NIGHTLINE_FFMPEG_BIN to the folder that holds ffmpeg.exe and ffprobe.exe." }
$ffmpeg = Join-Path $FfmpegBin "ffmpeg.exe"
$ffprobe = Join-Path $FfmpegBin "ffprobe.exe"
foreach ($tool in @($ffmpeg, $ffprobe)) { if (-not (Test-Path $tool)) { throw "$tool not found" } }

$here = $PSScriptRoot
$out = Join-Path $here "out"
$docs = [System.IO.Path]::GetFullPath((Join-Path $here "..\..\..\docs\media"))
New-Item -ItemType Directory -Force -Path $docs | Out-Null
$utf8 = New-Object System.Text.UTF8Encoding($false)

$timelinePath = Join-Path $out "timeline.json"
if (-not (Test-Path $timelinePath)) { throw "timeline.json missing; run the recording first." }
$timeline = Get-Content -Raw -Encoding UTF8 $timelinePath | ConvertFrom-Json
$video = Get-ChildItem -Path (Join-Path $out "test-results") -Recurse -Filter "*.webm" |
  Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $video) { throw "No recorded .webm under out/test-results." }
Write-Host "Video: $($video.FullName)"

# ffmpeg arguments: input 0 is the video, inputs 1..N are the clips.
$arguments = @("-y", "-hide_banner", "-loglevel", "error", "-i", $video.FullName)
$filters = @()
$labels = ""
$index = 1
foreach ($entry in $timeline.timeline) {
  $clip = Join-Path $out "clips\$($entry.clip).mp3"
  if (-not (Test-Path $clip)) { throw "Missing clip $clip; run synthesize.ps1." }
  $arguments += @("-i", $clip)
  $filters += "[${index}:a]aresample=48000,adelay=$([int]$entry.startMs):all=1[a$index]"
  $labels += "[a$index]"
  $index++
}
$count = $index - 1
$filters += "${labels}amix=inputs=${count}:normalize=0:dropout_transition=0,apad[aout]"
$mp4 = Join-Path $docs "nightline-demo.mp4"
$arguments += @(
  "-filter_complex", ($filters -join ";"),
  "-map", "0:v:0", "-map", "[aout]",
  "-vf", "scale=1280:800,fps=25,format=yuv420p",
  "-c:v", "libx264", "-preset", "medium", "-crf", "$Crf",
  "-c:a", "aac", "-b:a", "96k", "-ac", "2",
  # Playwright keeps recording until the context closes; cut 1 s after the last segment.
  "-t", ("{0:F3}" -f ($timeline.totalMs / 1000 + 1.0)),
  "-shortest", "-movflags", "+faststart", $mp4
)
& $ffmpeg @arguments
if ($LASTEXITCODE -ne 0) { throw "ffmpeg failed with exit code $LASTEXITCODE" }

# Captions: one cue per sentence, timed by character share of the clip.
function Format-SrtTime([double]$ms) {
  $t = [TimeSpan]::FromMilliseconds([math]::Max(0, [math]::Round($ms)))
  return "{0:00}:{1:00}:{2:00},{3:000}" -f [math]::Floor($t.TotalHours), $t.Minutes, $t.Seconds, $t.Milliseconds
}
$srt = New-Object System.Text.StringBuilder
$cue = 1
foreach ($entry in $timeline.timeline) {
  $sentences = [regex]::Split($entry.text.Trim(), "(?<=[.?!:])\s+") | Where-Object { $_ }
  $total = ($sentences | Measure-Object -Property Length -Sum).Sum
  $cursor = [double]$entry.startMs
  foreach ($sentence in $sentences) {
    $span = [double]$entry.audioMs * $sentence.Length / $total
    [void]$srt.AppendLine("$cue")
    [void]$srt.AppendLine("$(Format-SrtTime $cursor) --> $(Format-SrtTime ($cursor + $span))")
    [void]$srt.AppendLine($sentence)
    [void]$srt.AppendLine("")
    $cursor += $span
    $cue++
  }
}
$srtPath = Join-Path $docs "nightline-demo.srt"
[System.IO.File]::WriteAllText($srtPath, $srt.ToString(), $utf8)

# Verify the result.
$duration = [double](& $ffprobe -v error -show_entries format=duration -of default=nw=1:nk=1 $mp4)
$streams = (& $ffprobe -v error -show_entries stream=codec_type,codec_name,width,height -of csv=p=0 $mp4)
$megabytes = (Get-Item $mp4).Length / 1MB
Write-Host ("MP4: {0:N1} s, {1:N2} MB" -f $duration, $megabytes)
$streams | ForEach-Object { Write-Host "  stream: $_" }
Write-Host "SRT: $($cue - 1) cues"
$hasVideo = @($streams | Where-Object { $_ -match "video" }).Count -gt 0
$hasAudio = @($streams | Where-Object { $_ -match "audio" }).Count -gt 0
if (-not $hasVideo -or -not $hasAudio) { throw "Expected one video and one audio stream." }
if ($duration -ge $MaxSeconds) { throw "Video is $duration s; limit is $MaxSeconds s." }
if ($megabytes -gt $MaxMegabytes) { throw "Video is $megabytes MB; limit is $MaxMegabytes MB." }
Write-Host "Checks passed: duration < $MaxSeconds s, video and audio streams present, size <= $MaxMegabytes MB."
