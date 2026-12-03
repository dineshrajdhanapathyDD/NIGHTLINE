# NIGHTLINE three-minute demo script

Status: NIGHTLINE is deployed as `dev` in AWS us-east-1 at https://main.d27nhzl56ov4vd.amplifyapp.com (`docs/evidence/deployment-live.md`). Live Sysop answers from Amazon Bedrock (`amazon.nova-lite-v1:0`) have been observed there, and a cold start has also fallen back to the deterministic `FALLBACK` answer in the same request. Present against the live site by default and name whichever Sysop badge appears in your run. Moderation and demo access are off on the live site. Local_Mode (sample data in the browser, no server) remains the backup if the site or network is unavailable.

A narrated recording of this walk already exists: `docs/media/nightline-demo.mp4` (155 s), with captions in `docs/media/nightline-demo.srt`.

The P0 path below is the same walk that `frontend/e2e/p0-local.spec.ts` automates against a Local_Mode production build (`docs/evidence/checkpoint-p0.md`) and that `frontend/e2e/live-smoke.spec.ts` runs against the deployed site (`docs/evidence/deployment-live.md`).

Requirements: 18.9, 23.5, 23.7. Product rules: `.kiro/steering/product.md` (demo path, honesty rules).

## Pre-demo checklist

Do these in order, about 10 minutes before recording or presenting.

### Live site (default)

1. **Open the site in a clean browser.** Use a fresh profile or a private window and open https://main.d27nhzl56ov4vd.amplifyapp.com/. The connection screen should show `BBS ONLINE` and no `LOCAL MODE` badge. If it does not, switch to the Local_Mode backup below.
2. **Know that posts are public and permanent.** Anything you post on the live site is stored in DynamoDB and visible to every visitor. P0 has no delete path. Use the prepared text below and nothing personal.
3. **Know the limits.** Each session can create 10 posts and replies per minute and ask the Sysop 30 questions per hour; more returns a rate-limit error. The session is a cookie, so a page reload keeps you logged in.
4. **Decide on CRT effects now.** The header button reads `CRT effects: on` or `CRT effects: off`. Turn it off if the recording looks noisy (see the recording tips).
5. **Prepare the text you will type** (copy into a scratch file):
   - Handle: `NightCaller` (3-20 characters, letters, digits, `_`, `-`, starting with a letter or digit). If the live site says the handle is taken, add a suffix such as `NightCaller_2`.
   - Root title: `Demo night: what keeps you on text interfaces?`
   - Root message: `Posting live from the NIGHTLINE demo. Which text-only tools do you still use every day?`
   - Reply: `Replying to my own thread to show flat replies.`

### Local_Mode backup

Use this only if the live site is unreachable or you are presenting offline. Say that the run is Local_Mode.

1. **Rehearse with the automated walk.** From `frontend/`, with no `VITE_*` variables set:

   ```powershell
   npm ci
   npm run test:e2e -- e2e/p0-local.spec.ts
   ```

   It builds the app, serves it on port 4173, runs all 12 steps, and stops the server. Do not present if it fails. The walk runs in its own Playwright browser context, so it does not leave posts in your presenting browser.
2. **Build and serve the demo copy** (Local_Mode, production build):

   ```powershell
   npm run build
   npm run preview -- --port 4173 --strictPort
   ```

   Open `http://localhost:4173/`. Leave the terminal running until the demo ends.
3. **Start from clean local data.** Use a fresh browser profile or a private window. Otherwise open DevTools > Application > Local Storage > `http://localhost:4173` and delete the key `nightline:local:v1` (posts written in earlier rehearsals). The UI has no reset button. Keep `nightline:ui:crt` if you want to keep your CRT preference. The Local_Mode guest session is held in memory only, so a page reload logs you out. After entering, navigate only with links, nav items, and terminal commands, and do not reload the page.
4. **Check the mode label.** The header shows the `LOCAL MODE` badge, and Sysop answers show `LOCAL MODE - SAMPLE DATA` with the `FALLBACK` badge.

## P0 script (under three minutes)

The "Point at" column lists the exact text on screen. Labels in **bold** are buttons or links to click. Where Local_Mode differs, the difference is noted in the cell.

| Time | Do | Point at | Say |
|---|---|---|---|
| 0:00-0:25 | Open `/`. Wait for the connection lines (they finish in about one second; Enter BBS works at once). Click **Enter BBS**. On `/enter`, type the handle into the `Handle` field and click **Enter as guest**. | ASCII logo and heading `NIGHTLINE BBS`; lines `INITIALIZING CONNECTION...`, `CONNECTION ESTABLISHED`, `WELCOME TO NIGHTLINE`; status `BBS ONLINE`; no `LOCAL MODE` badge (Local_Mode: badge `LOCAL MODE`). After entry: heading `Boards` and the header identity `NightCaller [guest]`. | "NIGHTLINE resurrects a dial-up bulletin board in the browser. Guests pick a handle, no password. This is the live deployment on AWS." (Local_Mode: "This run is Local_Mode: sample data in the browser, no server.") |
| 0:25-0:55 | Click **Tech Talk** on the board list. On `/boards/TECH_TALK`, click the thread **Preserving a terminal workflow**. Find it by title: on the live site, newer posts from visitors and smoke tests may be listed above it (in Local_Mode it is second, after `Mechanical keyboards: is hot-swap worth it?`). Scroll through the root post and its replies. | Board heading `Tech Talk`; threads listed newest first by creation time. Thread heading `Preserving a terminal workflow`, root post by `NightOwl_7`, replies by `ByteMason` and `carrier_lost` in chronological order. Timestamps in `YYYY-MM-DD HH:mm:ss UTC`. | "Five fixed boards. Threads are chronological with flat replies: no likes, no ranking, no feed." |
| 0:55-1:20 | Click **Back to board**, then **Start a new discussion**. Fill `Title` and `Message` from the checklist, click **Post message**. Click **Open your new thread**, then **Reply to this thread**, fill `Reply`, click **Post reply**, then **View your reply in the thread**. | `Message posted.`; the new thread with your handle; the reply context showing your title; `Reply posted.`; the reply under the root post. | "Posting is real, not a mock. The post goes through the API and Lambda into DynamoDB in one transaction." (Local_Mode: "In Local_Mode it goes through the same validation limits and error codes as the backend and is saved in this browser.") |
| 1:20-2:10 | Click **Sysop** in the Primary nav. Click the example button **What is everyone discussing today?** (or type it into `Question` and click **Ask the Sysop**). Wait for `Sysop answer`. Read the mode badge before you speak. Click the first link under `Citations`. | The mode badge: either `LIVE AI` with availability `Live AI is available.`, or `FALLBACK (real posts, no generative AI)` with an availability line giving the reason (for example `The live AI did not respond in time.`). Local_Mode adds `LOCAL MODE - SAMPLE DATA` and its own availability line. The `Citations` list with entries like `TECH_TALK: <title>`. After the click: the cited thread opens. | Name the badge on screen, using the presenter note below. Then: "Every citation links to a real post. The Sysop can only cite posts it retrieved in this request." |
| 2:10-2:40 | In the `Command` field (prompt `>`), type `SEARCH serverless` and press Enter. Then type `HELP` and press Enter. Optionally run `READ CLOUD_LAB` or `BOARDS`. | `/search?q=serverless`, heading `Search`, results that contain "serverless" (for example `Serverless cold starts in practice` on `CLOUD_LAB`). The HELP listing of every command with syntax and an example. | "Every command has a visible control and the other way round: SEARCH is also the Search nav item. Search is bounded: a fixed number of index queries per page, no full-table scan, and it says when results may be incomplete instead of showing a total." |
| 2:40-3:00 | Switch to the repository (editor or slide). Show `.kiro/specs/nightline/` (requirements, design, tasks), `.kiro/steering/` (product, architecture, security, coding standards, UI design), `.kiro/hooks/`, `.kiro/agents/nightline-specialist.md`, `docs/evidence/checkpoint-p0.md`, and `docs/evidence/deployment-live.md`. | The checkpoint table: backend, frontend, infrastructure, and E2E commands with pass counts; the "Not run" list. The live deployment record and its "Not verified" lists. | "Built spec-first in Kiro: requirements, design, and tasks; steering files for product, security, and architecture rules; hooks that run tests and guard protected files; a NIGHTLINE specialist agent; and evidence files that record what actually ran. The architecture is React on Amplify, an HTTP API, Python Lambdas, one DynamoDB table, and a Strands/Bedrock Sysop with a deterministic fallback, deployed with CDK to us-east-1." |

### Presenter note for the Sysop step (required wording)

Read the badge in this run and describe that one. Do not decide in advance which badge you will get: a cold start can fall back even when warm requests answer live.

When the badge reads `LIVE AI`, say this or an equivalent:

> "This answer was written by Amazon Bedrock, using the Nova Lite model, from posts the Sysop retrieved in this request. Every citation is checked against those retrieved posts before the answer is returned."

When the badge reads `FALLBACK`, on the live site or in Local_Mode, say this or an equivalent:

> "This answer is extractive. It lists real posts retrieved from the boards, including the ones we just wrote, with no generative AI involved. You can see that on the `FALLBACK` badge. The live AI did not answer this time, so the fallback answered in the same request, and the same citation checks apply."

In Local_Mode, also point at the `LOCAL MODE - SAMPLE DATA` label and say the answer comes from sample data and posts saved in this browser.

On a `FALLBACK` answer, do not say "the AI thinks", "the model summarized", or anything that implies a language model produced the text. Never show a `LIVE AI` badge from a screenshot or another run, and do not quote a live success rate: none has been measured.

Expected behaviour: the fallback lists the most recent posts first, so the post and reply you just published are usually the first citations. That shows that the answer reads current data. A live answer may cite different posts.

### If something goes wrong on stage

| Symptom | What to do |
|---|---|
| `BBS UNAVAILABLE` on the connection screen | Click **Retry**. If the live site stays unavailable, switch to the Local_Mode backup and say so. In a Local_Mode build, **Continue in Local Mode** also appears. |
| The header no longer shows your handle | On the live site, the session may have expired; enter again. In Local_Mode, a reload clears the in-memory guest session. Click **Enter as a guest** (or go to `/enter`) and enter again. Posts you wrote are still stored. |
| `That handle is not available. Choose a different handle.` | Pick another handle (for example add a suffix). |
| Command shows an error with `Syntax:` | Retype it. The error suggests the closest command. On the live site `STATUS` and `GAME` work; in a Local_Mode P0 build they report `... is not enabled on this node.`, which is expected. |
| A post or reply shows an error | Read the message aloud, fix the highlighted field, and submit again. On the live site the notice also shows a `Request ID`, and more than 10 posts and replies per minute per session return a rate-limit error. |
| The Sysop answer reads `FALLBACK` on the live site | Expected on a cold start. Use the `FALLBACK` wording above; do not ask again just to get `LIVE AI` on camera unless you then describe the new badge. |

## Optional P1 extension (+30-60 seconds)

Only show this if the P1 features are on in the build you are presenting. It does not belong in the three-minute P0 cut. **Moderation is off on the live site**, so none of these steps can be shown there.

Requirements and current limits:

- The build needs `VITE_MODERATION_ENABLED=true`, and a backend deployment needs `-c moderationEnabled=true` so the moderation routes exist. The live `dev` deployment has neither.
- The **Moderation** nav item and the queue appear only for a session with role `moderator`.
- **Local_Mode has no moderator session.** Its client accepts guest entry only and rejects demo accounts with `DEMO_ACCESS_DENIED`. In Local_Mode you can show the reporting step but not the queue.
- The queue step needs a deployed backend with demo moderator access. That is **not configurable in CDK yet**: `infrastructure/lib/backend-stack.ts` sets `DEMO_AUTH_ENABLED`, `DEMO_NON_PRIVILEGED_ENABLED`, and `DEMO_PRIVILEGED_ENABLED` to `"false"` with no context override, and the Amplify branch sets `VITE_MODERATION_ENABLED=false`. Until that changes and a deployment is recorded in `docs/evidence/`, do not present the queue.

Steps:

1. **Report a post** (Local_Mode build with `VITE_MODERATION_ENABLED=true`; not on the live site). On any thread, click **Report post** under a post, type a reason of 10-500 characters into `Reason for report`, and click **Submit report**. Point at `Report received. A moderator will review it; the post is unchanged.` and the `Report ID`. Say: "Reporting creates a report and nothing else. The post stays visible."
2. **Sysop flag (deployed backend with moderation on only).** Ask the Sysop `FLAG POST <postId> REASON <reason of 10-500 characters>`. The Sysop can only create a report; it never edits or hides posts. The Local_Mode fallback has no flag handling.
3. **Human review (deployed backend with a demo moderator only).** Open **Moderation**, find the report in `Moderation queue`, click **Mark reviewed**, then **Confirm mark reviewed**. Point at `Reviewing a report never edits or hides the post.`
4. If any Sysop answer about moderation shows `AI recommendation - human review required`, point at it: AI moderation output is advisory only.

## Presenting against the deployed backend

The live `dev` deployment is recorded in `docs/evidence/deployment-live.md`: live smoke walks passed, and `npm run readback` after the fix deploy is listed there as not recorded. On that site:

- The header has no `LOCAL MODE` badge, and Sysop answers have no `LOCAL MODE - SAMPLE DATA` label.
- `/status`, `/game` (CODEBREAKER), and `/library` are on; moderation and demo access are off.
- If the Sysop badge reads `FALLBACK (real posts, no generative AI)`, use the `FALLBACK` wording above. The availability line explains why (for example `The live AI did not respond in time.`).
- Say "live AI" only when the badge reads `LIVE AI` in this run. The model verification for `amazon.nova-lite-v1:0` in us-east-1 is recorded as `live` in the evidence file.

## Recording tips (YouTube video)

- A finished narrated recording exists: `docs/media/nightline-demo.mp4` (155 s) with captions `docs/media/nightline-demo.srt`. Re-record only if the UI or deployment changes, and keep the voice-over matched to the badges visible in the new take.
- Record at 1920x1080, 30 fps or higher, browser window maximized, browser zoom 125%. The layout is designed for 320 to 1440 CSS px and 200% zoom, so 125% keeps text readable without horizontal scrolling. Check one full rehearsal take at that zoom before recording.
- Hide bookmarks and extensions, and close DevTools before recording. Use a clean profile so autofill does not show earlier handles.
- CRT effects: the scanline overlay can produce moiré after video compression. Record one short take with `CRT effects: on` for the intro shot, and switch to `CRT effects: off` for the rest if the text blurs. The toggle never changes layout. With the OS "reduce motion" setting on, animations are already disabled.
- Paste the prepared text instead of typing to keep within the timer. Pause about one second on each label you point at (the Sysop mode badge, the availability line, the citations, and `LOCAL MODE` / `LOCAL MODE - SAMPLE DATA` in a Local_Mode take).
- Keep the voice-over honest: name the Sysop badge that is on screen, and make no claims about live AI success rates, users, or performance numbers that are not in `docs/evidence/`.
