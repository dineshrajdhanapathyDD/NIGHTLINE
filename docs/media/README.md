# NIGHTLINE demo media

Recorded from the live `dev` deployment at https://main.d27nhzl56ov4vd.amplifyapp.com on **2026-12-03, starting 20:26:18 UTC**, by `frontend/scripts/media/record.spec.ts` (Chromium, 1280x800, CRT effects off). Narration is Amazon Polly (voice Joanna, neural engine, us-east-1).

**Sysop mode observed: `LIVE AI`** on the first request (availability line `Live AI is available.`, 5 citations). No retry was needed, and the narration used the `LIVE AI` wording. This is one observed answer; it does not measure the live success rate.

The recording wrote one TECH_TALK root post titled `Demo post 2026-12-03 20:26 UTC` and one reply, both by the guest handle `demo_mx80901t` and both marked "Safe to ignore". An earlier take at 20:19 UTC (handle `demo_mx7zzwgq`) wrote the same kind of post and reply; it was discarded because the slides rendered unstyled.

## Files

| File | Shows |
|---|---|
| `nightline-demo.mp4` | Full narrated walk, 155.4 s, H.264 1280x800 (CRF 28) + AAC, 3.1 MB. Demo video for YouTube (link still TODO). |
| `nightline-demo.srt` | Captions for the video, 39 cues, generated from the narration text and the measured segment timings. |
| `01-connection.png` | Connection screen: ASCII logo, connection log, `BBS ONLINE`, no `LOCAL MODE` badge. |
| `02-boards.png` | The five boards after guest entry, header shows `<handle> [guest]`. |
| `03-thread.png` | A seeded TECH_TALK thread (`Mechanical keyboards: is hot-swap worth it?`): root post and flat replies in posting order. |
| `04-compose.png` | The new-discussion form on Tech Talk, filled with the demo post before it was submitted. |
| `05-sysop-answer.png` | Sysop answer to "What is everyone discussing today?" with the `LIVE AI` badge and its 5 citations. |
| `06-terminal-commands.png` | `SEARCH serverless` results and the transcript with the `BOARDS` and `SEARCH serverless` commands. |
| `07-status.png` | Status screen: 5 boards, thread and message counts, AI `LIVE`, `BACKEND ONLINE`, version `UNAVAILABLE`. |
| `08-codebreaker.png` | The NIGHTLINE CODEBREAKER door game with 10 of 10 attempts. |
| `09-file-library.png` | FILE AREA with the curated files shown `AVAILABLE`. |

The last two video segments (architecture and Kiro workflow) are static slides rendered in the browser, labelled "slide, not the live site". Moderation is not shown; it is off in the dev deployment.

Known limits:
- The narration trails the picture by about 0.5-1 s (checked at the logout-to-slide cut: the slide appears at about 114.0 s in the video, the segment offset is 114.4 s). Playwright's video start is not exactly the test's start time.
- Polly characters for this build: 2,453 per synthesis run (both Sysop wordings are synthesized; only one is used).

## Regenerate

Needs Node and the frontend dev dependencies (`npm ci` in `frontend/`), Playwright Chromium, ffmpeg/ffprobe, and AWS CLI credentials allowed to call `polly:SynthesizeSpeech`. Polly is the only AWS call; it creates no resources. Each recording writes one more marked post and reply to the live site. From `frontend/`:

```powershell
$env:AWS_REGION = "us-east-1"
$env:NIGHTLINE_FFMPEG_BIN = "C:\path\to\ffmpeg\bin"   # folder with ffmpeg.exe and ffprobe.exe
$env:NIGHTLINE_LIVE_URL = "https://main.d27nhzl56ov4vd.amplifyapp.com"

# 1. Narration clips and durations -> scripts/media/out/clips, out/durations.json
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\media\synthesize.ps1

# 2. Recording -> scripts/media/out/test-results/**/video.webm, out/timeline.json, docs/media/*.png
npx playwright test -c scripts/media/playwright.media.config.ts

# 3. Merge -> docs/media/nightline-demo.mp4 and .srt, then ffprobe checks (< 180 s, video + audio, <= 25 MB)
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\media\merge.ps1
```

The narration text and the action for each segment live in `frontend/scripts/media/narration.json`. The `sysop-answer` segment has a FALLBACK wording (`text`) and a LIVE AI wording (`liveText`); the recording picks the one that matches the badge it showed, after asking a second time if the first answer was FALLBACK. Set `NIGHTLINE_MEDIA_CRT=on` to record with CRT effects on.
