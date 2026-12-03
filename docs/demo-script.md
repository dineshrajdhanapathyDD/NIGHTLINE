# NIGHTLINE three-minute demo script

Status: script only. The P0 path below is the same walk that `frontend/e2e/p0-local.spec.ts` automates, and that walk passed against a Local_Mode production build (`docs/evidence/checkpoint-p0.md`). Nothing has been deployed to AWS and no live Bedrock call has been made. Unless an evidence file in `docs/evidence/` says otherwise, present the demo in Local_Mode and say so.

Requirements: 18.9, 23.5, 23.7. Product rules: `.kiro/steering/product.md` (demo path, honesty rules).

## Pre-demo checklist

Do these in order, about 10 minutes before recording or presenting.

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
3. **Start from clean local data.** Use a fresh browser profile or a private window. Otherwise open DevTools > Application > Local Storage > `http://localhost:4173` and delete the key `nightline:local:v1` (posts written in earlier rehearsals). The UI has no reset button. Keep `nightline:ui:crt` if you want to keep your CRT preference. The guest session is held in memory only, so a page reload logs you out. After entering, navigate only with links, nav items, and terminal commands, and do not reload the page.
4. **Decide on CRT effects now.** The header button reads `CRT effects: on` or `CRT effects: off`. Turn it off if the recording looks noisy (see the recording tips).
5. **Prepare the text you will type** (copy into a scratch file):
   - Handle: `NightCaller` (3-20 characters, letters, digits, `_`, `-`, starting with a letter or digit)
   - Root title: `Demo night: what keeps you on text interfaces?`
   - Root message: `Posting live from the NIGHTLINE demo. Which text-only tools do you still use every day?`
   - Reply: `Replying to my own thread to show flat replies.`
6. **Check the mode labels before you start.** The header shows the `LOCAL MODE` badge. If you are presenting against a deployed backend instead, the badge must be absent and you need evidence for that deployment in `docs/evidence/` (see "Presenting against a deployed backend").

## P0 script (under three minutes)

The "Point at" column lists the exact text on screen. Labels in **bold** are buttons or links to click.

| Time | Do | Point at | Say |
|---|---|---|---|
| 0:00-0:25 | Open `/`. Wait for the connection lines (they finish in about one second; Enter BBS works at once). Click **Enter BBS**. On `/enter`, type the handle into the `Handle` field and click **Enter as guest**. | ASCII logo and heading `NIGHTLINE BBS`; lines `INITIALIZING CONNECTION...`, `CONNECTION ESTABLISHED`, `WELCOME TO NIGHTLINE`; status `BBS ONLINE`; header badge `LOCAL MODE`. After entry: heading `Boards` and the header identity `NightCaller [guest]`. | "NIGHTLINE resurrects a dial-up bulletin board in the browser. Guests pick a handle, no password. This run is Local_Mode: sample data in the browser, no server." |
| 0:25-0:55 | Click **Tech Talk** on the board list. On `/boards/TECH_TALK`, click the thread **Preserving a terminal workflow** (second in the list; the newest root, `Mechanical keyboards: is hot-swap worth it?`, is first). Scroll through the root post and its replies. | Board heading `Tech Talk`; threads listed newest first by creation time. Thread heading `Preserving a terminal workflow`, root post by `NightOwl_7`, replies by `ByteMason` and `carrier_lost` in chronological order. Timestamps in `YYYY-MM-DD HH:mm:ss UTC`. | "Five fixed boards. Threads are chronological with flat replies: no likes, no ranking, no feed." |
| 0:55-1:20 | Click **Back to board**, then **Start a new discussion**. Fill `Title` and `Message` from the checklist, click **Post message**. Click **Open your new thread**, then **Reply to this thread**, fill `Reply`, click **Post reply**, then **View your reply in the thread**. | `Message posted.`; the new thread with your handle; the reply context showing your title; `Reply posted.`; the reply under the root post. | "Posting is real, not a mock. In Local_Mode it goes through the same validation limits and error codes as the backend and is saved in this browser." |
| 1:20-2:10 | Click **Sysop** in the Primary nav. Click the example button **What is everyone discussing today?** (or type it into `Question` and click **Ask the Sysop**). Wait for `Sysop answer`. Click the first link under `Citations`. | Mode badge `FALLBACK (real posts, no generative AI)`; badge `LOCAL MODE - SAMPLE DATA`; availability line `Local mode: answers come from the deterministic fallback over sample data and posts saved in this browser.`; answer starting `Recent retrieved NIGHTLINE activity includes ...`; `Citations` list with entries like `TECH_TALK: <title>`. After the click: the cited thread opens. | See the presenter note below. Then: "Every citation links to a real post. The Sysop can only cite posts it retrieved in this request." |
| 2:10-2:40 | In the `Command` field (prompt `>`), type `SEARCH serverless` and press Enter. Then type `HELP` and press Enter. Optionally run `READ CLOUD_LAB` or `BOARDS`. | `/search?q=serverless`, heading `Search`, results that contain "serverless" (for example `Serverless cold starts in practice` on `CLOUD_LAB`). The HELP listing of every command with syntax and an example. | "Every command has a visible control and the other way round: SEARCH is also the Search nav item. Search is bounded: a fixed number of index queries per page, no full-table scan, and it says when results may be incomplete instead of showing a total." |
| 2:40-3:00 | Switch to the repository (editor or slide). Show `.kiro/specs/nightline/` (requirements, design, tasks), `.kiro/steering/` (product, architecture, security, coding standards, UI design), `.kiro/hooks/`, `.kiro/agents/nightline-specialist.md`, and `docs/evidence/checkpoint-p0.md`. | The checkpoint table: backend, frontend, infrastructure, and E2E commands with pass counts; the "Not run" list. | "Built spec-first in Kiro: requirements, design, and tasks; steering files for product, security, and architecture rules; hooks that run tests and guard protected files; a NIGHTLINE specialist agent; and checkpoints that record what actually ran. The architecture is React on Amplify, an HTTP API, Python Lambdas, one DynamoDB table, and a Strands/Bedrock Sysop with a deterministic fallback. It is synthesized with CDK, not deployed yet." |

### Presenter note for the Sysop step (required wording)

In Local_Mode, and on any answer whose badge reads `FALLBACK`, say this or an equivalent:

> "This answer is extractive. It lists real posts retrieved from the boards, including the ones we just wrote, with no generative AI involved. You can see that on the `FALLBACK` badge and the `LOCAL MODE - SAMPLE DATA` label. When live AI is configured and verified, the badge reads `LIVE AI`, and the same citation checks apply."

Do not say "the AI thinks", "the model summarized", or anything that implies a language model produced the text. Do not describe the deployment as live, and do not show a `LIVE AI` badge from a screenshot or another run.

Expected behaviour: the fallback lists the most recent posts first. Sample posts are dated March 2025, so the post and reply you just published are usually the first citations. That shows that the answer reads current data.

### If something goes wrong on stage

| Symptom | What to do |
|---|---|
| `BBS UNAVAILABLE` on the connection screen | Click **Retry**. In Local_Mode, **Continue in Local Mode** also appears; use it and say so. |
| You reloaded the page and the header no longer shows your handle | The in-memory guest session is gone. Click **Enter as a guest** (or go to `/enter`) and enter again. Posts you wrote are still in local storage. |
| `That handle is not available. Choose a different handle.` | Pick another handle. |
| Command shows an error with `Syntax:` | Retype it. The error suggests the closest command. `STATUS` and `GAME` report `... is not enabled on this node.` in a P0 build; that is expected. |
| A post or reply shows an error | Read the message aloud, fix the highlighted field, and submit again. Against a deployed backend the notice also shows a `Request ID`, and more than 10 posts and replies per minute per session return a rate-limit error. |

## Optional P1 extension (+30-60 seconds)

Only show this if the P1 features are on in the build you are presenting. It does not belong in the three-minute P0 cut.

Requirements and current limits:

- The build needs `VITE_MODERATION_ENABLED=true`, and a backend deployment needs `-c moderationEnabled=true` so the moderation routes exist.
- The **Moderation** nav item and the queue appear only for a session with role `moderator`.
- **Local_Mode has no moderator session.** Its client accepts guest entry only and rejects demo accounts with `DEMO_ACCESS_DENIED`. In Local_Mode you can show the reporting step but not the queue.
- The queue step needs a deployed backend with demo moderator access. That is **not configurable in CDK yet**: `infrastructure/lib/backend-stack.ts` sets `DEMO_AUTH_ENABLED`, `DEMO_NON_PRIVILEGED_ENABLED`, and `DEMO_PRIVILEGED_ENABLED` to `"false"` with no context override, and the Amplify branch sets `VITE_MODERATION_ENABLED=false`. Until that changes and a deployment is recorded in `docs/evidence/`, do not present the queue.

Steps:

1. **Report a post** (Local_Mode or deployed). On any thread, click **Report post** under a post, type a reason of 10-500 characters into `Reason for report`, and click **Submit report**. Point at `Report received. A moderator will review it; the post is unchanged.` and the `Report ID`. Say: "Reporting creates a report and nothing else. The post stays visible."
2. **Sysop flag (deployed backend only).** Ask the Sysop `FLAG POST <postId> REASON <reason of 10-500 characters>`. The Sysop can only create a report; it never edits or hides posts. The Local_Mode fallback has no flag handling.
3. **Human review (deployed backend with a demo moderator only).** Open **Moderation**, find the report in `Moderation queue`, click **Mark reviewed**, then **Confirm mark reviewed**. Point at `Reviewing a report never edits or hides the post.`
4. If any Sysop answer about moderation shows `AI recommendation - human review required`, point at it: AI moderation output is advisory only.

## Presenting against a deployed backend

Only when `docs/evidence/` has a deployment record with a passing `npm run readback` (see `docs/deployment.md` section 7):

- The header has no `LOCAL MODE` badge, and Sysop answers have no `LOCAL MODE - SAMPLE DATA` label.
- If the Sysop badge reads `FALLBACK (real posts, no generative AI)`, use the presenter note above. The availability line explains why (for example `Live AI is turned off for this deployment.`).
- Say "live AI" only when the badge reads `LIVE AI` in this run and the evidence includes a `live` model verification for the deployed model and Region (`docs/deployment.md` section 10).

## Recording tips (YouTube video)

- Record at 1920x1080, 30 fps or higher, browser window maximized, browser zoom 125%. The layout is designed for 320 to 1440 CSS px and 200% zoom, so 125% keeps text readable without horizontal scrolling. Check one full rehearsal take at that zoom before recording.
- Hide bookmarks and extensions, and close DevTools before recording. Use a clean profile so autofill does not show earlier handles.
- CRT effects: the scanline overlay can produce moiré after video compression. Record one short take with `CRT effects: on` for the intro shot, and switch to `CRT effects: off` for the rest if the text blurs. The toggle never changes layout. With the OS "reduce motion" setting on, animations are already disabled.
- Paste the prepared text instead of typing to keep within the timer. Pause about one second on each label you point at (`LOCAL MODE`, `FALLBACK (real posts, no generative AI)`, `LOCAL MODE - SAMPLE DATA`, the citations).
- Keep the voice-over honest: no claims about deployment, live AI, users, or performance numbers that are not in `docs/evidence/`.
