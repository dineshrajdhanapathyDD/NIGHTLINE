"""Maintenance handler (design 3.2, 3.3, 4.4 AP25/AP26, 14.2).

Invoked only by direct Lambda invocation or an EventBridge rule with constant
input. It has no public route. The event must be exactly ``{"action": "seed"}``
or ``{"action": "reconcile"}``; anything else, including any API Gateway
event, is rejected without touching the repository. Results contain counts and
categories only.
"""

from __future__ import annotations

from dataclasses import asdict
from typing import Any, Mapping

from handlers.composition import Dependencies, get_dependencies
from services.maintenance import MaintenanceService
from shared.logging import StructuredLogger

ACTIONS = frozenset({"seed", "reconcile"})


def _rejected() -> dict[str, Any]:
    return {"ok": False, "error": "UNSUPPORTED_ACTION"}


def allowed_action(event: Any) -> str | None:
    """The allowlisted action of a well-formed event, else None."""
    if not isinstance(event, Mapping) or len(event) != 1:
        return None
    action = event.get("action")
    return action if isinstance(action, str) and action in ACTIONS else None


def run(event: Any, deps: Dependencies) -> dict[str, Any]:
    action = allowed_action(event)
    if action is None:
        deps.logger.warning("maintenance.rejected", reasonCategory="unsupported_action")
        return _rejected()
    service = MaintenanceService(deps.repository, clock=deps.clock, logger=deps.logger)
    result = service.seed() if action == "seed" else service.reconcile()
    return {"ok": True, "action": action, "result": asdict(result)}


def handler(event: Any, context: object = None) -> dict[str, Any]:
    # Reject before composing dependencies so a stray event costs nothing.
    if allowed_action(event) is None:
        StructuredLogger().warning("maintenance.rejected", reasonCategory="unsupported_action")
        return _rejected()
    return run(event, get_dependencies())
