# docs

Architecture, API, operations, and demo evidence for NIGHTLINE. Populated in later tasks.

## Local toolchain

| Package | Install | Validate |
|---|---|---|
| `frontend/` | `npm ci` | `npm run typecheck && npm run test:unit:ci` |
| `backend/` | `python -m venv .venv` then `.venv\Scripts\python -m pip install --require-hashes -r requirements.lock` | `.venv\Scripts\python -m pytest -q` |
| `infrastructure/` | `npm ci` | `npx tsc --noEmit` |

`backend/requirements.lock` is generated from `requirements.in` with `uv pip compile requirements.in --generate-hashes --universal --python-version 3.13 -o requirements.lock`.
