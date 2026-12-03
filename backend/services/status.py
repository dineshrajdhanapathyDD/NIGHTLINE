"""StatusService: observed community counts, AI state, and backend state.

Design 3.3, 4.4 AP19, 4.6, 8.2 (``GET /system/status``); Requirements 13.2, 13.3.

* Counts come from the maintained board counters (one BatchGet of the five
  board records). A metric whose inputs cannot all be read or verified is
  ``None`` and is named in ``unavailable``; it is never reported as 0. True
  zeroes come only from initialized counters.
* ``ai.status`` is ``live`` only when ``agents.strands_adapter.live_ai_ready``
  (the same decision the Sysop orchestrator uses) accepts the stored health
  record for the configured model and Region and it is at most 7 days old;
  otherwise ``fallback`` (the deterministic Sysop path) or ``unavailable``.
* The body is built from an allowlist: no table names, keys, account IDs,
  model identifiers, provider details, health reasons, or addresses.
"""

from __future__ import annotations

import os
from typing import Any, Mapping

from agents.strands_adapter import live_ai_ready
from models.validation import Board
from repositories.ports import AiHealth, BoardRecord
from shared.clock import Clock, SystemClock, now_timestamp
from shared.config import AiConfig

BBS_NAME = "NIGHTLINE"
VERSION_ENV = "NIGHTLINE_VERSION"
AI_STATES = frozenset({"live", "fallback", "unavailable"})


def _count(value: Any) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else None


def version_from_env(environ: Mapping[str, str] | None = None) -> str | None:
    """Public application version (``NIGHTLINE_VERSION``), or None when unset."""
    raw = ((os.environ if environ is None else environ).get(VERSION_ENV) or "").strip()
    return raw[:40] if raw and raw.isprintable() else None


class StatusService:
    """``repo`` implements ``BoardRepository`` and ``StatusRepository``.

    ``ai_config`` is ``AppConfig.ai`` and ``region`` the runtime Region; together
    with the stored health they decide ``live`` through ``live_ai_ready``.
    """

    def __init__(self, repo: Any, *, ai_config: AiConfig | None = None, region: str | None = None,
                 version: str | None = None, clock: Clock | None = None) -> None:
        self._repo = repo
        self._ai_config = ai_config or AiConfig()
        self._region = region
        self._version = version
        self._clock = clock or SystemClock()

    # ---------------------------------------------------------------- counts

    def _counts(self) -> tuple[dict[str, int | None], list[str], bool]:
        """Returns (counts, unavailable, storage_ok)."""
        ids = list(Board)
        try:
            records: dict[Board, BoardRecord] = {b.board_id: b for b in self._repo.get_boards(ids)}
        except Exception:  # unreadable dependency: report it, never fabricate
            return ({"boards": None, "threads": None, "messages": None},
                    ["counts.boards", "counts.threads", "counts.messages"], False)
        if any(b not in records for b in ids):
            # A missing board record means the totals cannot be verified.
            return ({"boards": None, "threads": None, "messages": None},
                    ["counts.boards", "counts.threads", "counts.messages"], True)
        active = [records[b] for b in ids if records[b].is_active]
        threads = [_count(b.thread_count) for b in active]
        messages = [_count(b.message_count) for b in active]
        counts: dict[str, int | None] = {
            "boards": len(active),
            "threads": None if None in threads else sum(threads),  # type: ignore[arg-type]
            "messages": None if None in messages else sum(messages),  # type: ignore[arg-type]
        }
        unavailable = [f"counts.{k}" for k, v in counts.items() if v is None]
        return counts, unavailable, True

    # ---------------------------------------------------------------- AI

    def _ai(self) -> tuple[dict[str, Any], list[str]]:
        try:
            health: AiHealth | None = self._repo.get_ai_health()
        except Exception:
            return {"status": "unavailable", "checkedAt": None}, ["ai"]
        if health is None:
            # No verification recorded: live is not claimed; fallback still answers.
            return {"status": "fallback", "checkedAt": None}, []
        status = health.status if health.status in AI_STATES else None
        if status is None:
            return {"status": "unavailable", "checkedAt": None}, ["ai"]
        if status == "live" and not live_ai_ready(self._ai_config, health, region=self._region,
                                                  now=self._clock.now()):
            status = "fallback"  # the Sysop would not use the live planner
        return {"status": status, "checkedAt": health.checked_at}, []

    # ---------------------------------------------------------------- status

    def status(self, *, session_handle: str | None = None) -> dict[str, Any]:
        """Body for ``GET /system/status``. ``session_handle`` is the
        server-resolved session handle, or None for a caller without a session."""
        counts, unavailable, storage_ok = self._counts()
        observed_at = now_timestamp(self._clock)
        ai, ai_unavailable = self._ai()
        unavailable.extend(ai_unavailable)
        if self._version is None:
            unavailable.append("version")
        return {
            "bbsName": BBS_NAME,
            "sessionHandle": session_handle if isinstance(session_handle, str) and session_handle else None,
            "counts": counts,
            "ai": ai,
            "backend": {"status": "online" if storage_ok else "degraded"},
            "serverTime": now_timestamp(self._clock),
            "version": self._version,
            "observedAt": observed_at,
            "unavailable": unavailable,
        }
