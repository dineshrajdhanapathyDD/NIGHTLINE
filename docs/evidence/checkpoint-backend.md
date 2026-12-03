# Checkpoint: backend core (task 9)

Result: **passed**. 366 passed, 0 failed, 0 skipped, 0 errors, in 3.05 s.

## Run details

| Item | Value |
| --- | --- |
| Date/time | 2026-12-03 13:50:39 +05:30 (local machine clock) |
| Working directory | `backend/` |
| Command | `.\.venv\Scripts\python.exe -m pytest -q -p no:cacheprovider -rA` |
| Python | 3.13.15 (`backend\.venv`) |
| pytest | 9.2.0 |
| Passed | 366 |
| Failed | 0 |
| Skipped | 0 |
| Errors | 0 |
| Duration | 3.05 s |

## AWS credentials

No AWS credentials were available to the run:

- Before the run, the shell had no `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, or `AWS_PROFILE`. The only `AWS_*` variables present were `AWS_PAGER` and `AWS_SDK_UA_APP_ID`, which hold no credentials.
- For the run, the shell removed `AWS_*` variables and set `AWS_SHARED_CREDENTIALS_FILE` and `AWS_CONFIG_FILE` to nonexistent paths and `AWS_EC2_METADATA_DISABLED=true`.
- A check in the same shell, `boto3.Session().get_credentials()`, returned `None` (printed `boto3 credentials resolved: False`).

All 366 tests passed under these conditions, so none of them needs AWS access.

## Coverage by file

| Test file | Tests | Area |
| --- | --- | --- |
| `tests/unit/test_shared.py` | 52 | Shared: config loader, Safe_Error catalog, request IDs, structured logging |
| `tests/unit/test_cursors.py` | 62 | Shared: IDs, UTC time, signed opaque cursors |
| `tests/unit/test_models.py` | 37 | Models: entities, validators, allowlisted public serializers |
| `tests/unit/test_sample_data.py` | 5 | Deterministic sample-data fixtures |
| `tests/unit/test_memory_repo.py` | 21 | Repositories: in-memory adapter |
| `tests/unit/test_dynamo_repo.py` | 23 | Repositories: DynamoDB single-table adapter (no live AWS) |
| `tests/unit/test_search_repo.py` | 21 | Repositories: bounded search and snapshot cursor |
| `tests/unit/test_identity.py` | 39 | Identity service, secret provider, demo policy, sessions |
| `tests/unit/test_community_services.py` | 24 | Community services: boards, threads, posts, search, idempotency |
| `tests/unit/test_rate_limit.py` | 7 | Per-session fixed-window rate limiter |
| `tests/unit/test_status_maintenance.py` | 25 | StatusService, MaintenanceService seed and bounded reconciliation |
| `tests/unit/test_pipeline.py` | 36 | Shared HTTP pipeline |
| `tests/unit/test_handlers.py` | 12 | Session, community-read, community-write, and maintenance handlers |
| `tests/unit/test_smoke.py` | 2 | Smoke |
| **Total** | **366** | |

## Optional test tasks not yet written (not run)

These optional tasks (`*` in `tasks.md`) have no tests yet, so they were not run and are not part of the 366:

- 2.3 Unit tests for safe error mapping and log redaction
- 3.2 Property test for root and reply invariants
- 3.3 Property test for community text as data in serializers
- 5.4 Property test for board and thread traversal
- 5.5 Property test for search work bounds and relevance order
- 5.6 Property test for search snapshot traversal and current-state exclusion
- 5.7 DynamoDB Local integration tests for keys, conditions, GSIs, and TTL
- 6.2 Property test for guest identity and claim forcing
- 6.3 Property test for non-revealing demo configuration
- 7.2 Property test for reply target derivation
- 7.3 Property test for idempotent creates
- 7.5 Property test for rate windows
- 7.7 Property test for counter honesty and reconciliation
- 8.3 P0 API contract tests

## Known limitations reported by earlier tasks

This checkpoint did not change any code. These items are still open:

- Logout returns 204 even without a valid session.
- `GET /boards/{boardId}` and `GET /system/status` responses include extra `unavailable` and `observedAt` members.
- Demo login allows one session per demo handle at a time.
- `DynamoRepository(table)` by default writes no search entries. Application code must use `create_dynamo_repository`.
- Stale search entries get no best-effort cleanup.
- Seed reads `sample-data/` from the repository path by default.
