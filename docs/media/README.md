# NIGHTLINE demo media

Recorded from the live `dev` deployment at https://main.d27nhzl56ov4vd.amplifyapp.com on **2026-12-04, starting 07:21 UTC**, after the redesigned frontend went live (Amplify job 5). Recorded by `frontend/scripts/media/record.spec.ts` (Chromium, 1280x800, **CRT effects on**). Narration is Amazon Polly (voice Joanna, neural engine, us-east-1).

**Sysop mode observed: `LIVE AI`** on the first request (console indicator `SYSOP LINK: LIVE AI READY`, availability line `Live AI is available.`, 5 sources). No retry was needed, and the narration used the `LIVE AI` wording. This is one observed answer; it does not measure the live success rate. The answer summarized and cited the most recent TECH_TALK posts, which at that moment were earlier demo and smoke-test posts (including the one this take had just written), so the answer reads "posts about demo posts and a smoke test".

An earlier take at 07:19 UTC (handle `demo_mx8nl98m`) was discarded: its first `LIVE AI` answer said "No matching NIGHTLINE information was found in the bounded retrieval." with no sources, and the script stopped. The script now asks once more when the first answer is FALLBACK or has no sources.

Posts written to the live site by these takes: two TECH_TALK root posts (`Demo post 2026-12-04 07:19 UTC` by `demo_mx8nl98m`, `Demo post 2026-12-04 07:22 UTC` by `demo_mx8noakp`) and one reply on each, all marked "Safe to ignore".

## What changed since the 2026-12-03 recording

- Recorded against the redesigned UI with CRT effects on (scanlines, grid, phosphor glow). A frame from the compressed video was checked and the text stays readable.
- New steps: the connection BootSequence plays out before the screenshot; the guest logs on through the logon card, opens the terminal main menu, and picks Boards from it; the Sysop console boots, its `SYSOP LINK` indicator settles, and the question is sent with the `TRENDING` shortcut; the citation is opened from the `SOURCES` list; status rows show `[ OK ]` / `[WARN]` indicators; CODEBREAKER is shown in its door frame.
- New screenshot `10-sysop-console.png`.
- Narration changed for `guest-entry` (main menu), `thread` (indented replies), `sysop-ask` (link indicator, TRENDING shortcut), `citation` (sources), and `status` (OK and warning indicators). Only those clips were re-synthesized (`synthesize.ps1 -Only ...`). The slides use the current palette colours.

## Files

| File | Shows |
|---|---|
| `nightline-demo.mp4` | Full narrated walk, 165.3 s, H.264 1280x800 (CRF 28) + AAC, 4.2 MB. Published on YouTube: https://youtu.be/KbhVosdG-io |
| `nightline-demo.srt` | Captions for the video, 40 cues, generated from the narration text and the measured segment timings. |
| `01-connection.png` | Connection screen after the modem BootSequence: ASCII logo, connection log, `BBS ONLINE`, no `LOCAL MODE` badge. |
| `02-boards.png` | The five boards with their `[BOARD_ID]` tags after guest entry; header shows `<handle> [guest]`. |
| `03-thread.png` | A seeded TECH_TALK thread (`Mechanical keyboards: is hot-swap worth it?`): root post and flat replies indented one level, in posting order. |
| `04-compose.png` | The new-discussion form on Tech Talk, filled with the demo post before it was submitted. |
| `05-sysop-answer.png` | Sysop answer to the `TRENDING` shortcut ("What is everyone discussing today?") with the `LIVE AI` badge and 5 sources. |
| `06-terminal-commands.png` | `SEARCH serverless` results and the shell transcript with the `BOARDS` and `SEARCH serverless` commands. |
| `07-status.png` | Status screen: 5 boards, 19 threads, 45 messages, AI `LIVE`, `BACKEND ONLINE` (all `[ OK ]`), version `UNAVAILABLE` (`[WARN]`). |
| `08-codebreaker.png` | The NIGHTLINE CODEBREAKER door game in its frame with 10 of 10 attempts. |
| `09-file-library.png` | FILE AREA with the 5 curated files shown `AVAILABLE`. |
| `10-sysop-console.png` | Sysop console before asking: boot lines, `SYSOP LINK: LIVE AI READY`, empty transcript, question field, shortcut buttons. |

The last two video segments (architecture and Kiro workflow) are static slides rendered in the browser, labelled "slide, not the live site". Moderation is not shown; it is off in the dev deployment.

Known limits:
- The narration may trail the picture by about 0.5-1 s, because Playwright's video start is not exactly the test's start time (measured on the 2026-12-03 recording; not re-measured).
- Polly characters: a full synthesis run is 2,613 characters (both Sysop wordings are synthesized; only one is used). This update synthesized 1,309 characters: 852 for the five changed segments, then 457 to re-synthesize three of them after shortening.

## Regenerate

Needs Node and the frontend dev dependencies (`npm ci` in `frontend/`), Playwright Chromium, ffmpeg/ffprobe, and AWS CLI credentials allowed to call `polly:SynthesizeSpeech`. Polly is the only AWS call; it creates no resources. Each recording writes one more marked post and reply to the live site. From `frontend/`:

```powershell
$env:AWS_REGION = "us-east-1"
$env:NIGHTLINE_FFMPEG_BIN = "C:\path\to\ffmpeg\bin"   # folder with ffmpeg.exe and ffprobe.exe
$env:NIGHTLINE_LIVE_URL = "https://main.d27nhzl56ov4vd.amplifyapp.com"

# 1. Narration clips and durations -> scripts/media/out/clips, out/durations.json
#    Add -Only id1,id2 to re-synthesize only changed segments (keeps the other clips and durations).
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\media\synthesize.ps1

# 2. Recording -> scripts/media/out/test-results/**/video.webm, out/timeline.json, docs/media/*.png
npx playwright test -c scripts/media/playwright.media.config.ts

# 3. Merge -> docs/media/nightline-demo.mp4 and .srt, then ffprobe checks (< 180 s, video + audio, <= 25 MB)
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\media\merge.ps1
```

The narration text and the action for each segment live in `frontend/scripts/media/narration.json`. The `sysop-answer` segment has a FALLBACK wording (`text`) and a LIVE AI wording (`liveText`); the recording picks the one that matches the badge it showed, after asking a second time if the first answer was FALLBACK or cited nothing. CRT effects are on by default; set `NIGHTLINE_MEDIA_CRT=off` to record without them.
