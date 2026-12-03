# sample-data

Deterministic, original NIGHTLINE fixtures. The AWS seed job (MaintenanceService) and the frontend Local_Mode adapter both read these files, so the two modes start from the same community data. All content was written for this project.

## Files

| File | Contents |
|---|---|
| `boards.json` | The five boards `TECH_TALK`, `CLOUD_LAB`, `AI_FRONTIER`, `RETRO_CORNER`, `COMMUNITY` with name, description, `status`, and `createdAt` |
| `discussions.json` | 29 posts: 12 root posts and 17 replies by 9 handles, dated 2025-03-03 to 2025-03-09 UTC |

Both files carry `schemaVersion: 1`.

## Post shape and invariants

Each post has `postId`, `boardId`, `threadId`, `kind` (`root` or `reply`), `handle`, `title`, `content`, `createdAt`, `updatedAt`, and `status`. `kind` is a seed hint for building internal records; the public Post representation omits it.

- Root: `threadId == postId`, trimmed title of 3-120 characters.
- Reply: `threadId` is a root `postId`, same `boardId` as that root, `title` is `null`. Replies never point at other replies.
- Content is trimmed and 1-5,000 characters. Handles match `^[A-Za-z0-9][A-Za-z0-9_-]{2,19}$`.
- Timestamps are fixed RFC 3339 UTC values with milliseconds (for example `2025-03-03T21:14:08.120Z`). They are not relative to the current time, so ordering and output stay reproducible.

## Stable seed IDs

Post IDs are UUID-formatted values `5eed0000-0000-4000-8000-<12-digit sequence>`. The seed writes each post with a conditional put keyed by this ID, so re-running the seed skips existing items and never overwrites user-created posts. Do not renumber or reuse IDs. To add a post, append a new sequence number (next free: `...000000000030`) and update `backend/tests/unit/test_sample_data.py`.

## Demo coverage

Several posts mention serverless (the `CLOUD_LAB` root "Serverless cold starts in practice" plus replies in `AI_FRONTIER` and `COMMUNITY`), so a Sysop request such as "find discussions about serverless" returns real citations. `TECH_TALK` contains the "Preserving a terminal workflow" thread used in the P0 demo path.

## Validation

From `backend/`:

```powershell
.\.venv\Scripts\python.exe -m pytest tests/unit/test_sample_data.py -q
```

The test checks board IDs, post ID stability, root/reply invariants, per-board counts, handle count, the seven-day spread, and the serverless demo content.

## Rollback

Revert these files with git. Seeding is idempotent by stable ID, so an environment that was already seeded keeps its posts.
