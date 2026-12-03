"""Maintenance handler (design 3.2, 3.3, 4.4 AP25/AP26, 10.2, 14.2).

Invoked only by direct Lambda invocation or an EventBridge rule with constant
input. It has no public route. The event must be exactly ``{"action": "seed"}``,
``{"action": "reconcile"}``, or ``{"action": "verify-model"}``; anything else,
including any API Gateway event, is rejected without touching the repository.
Results contain counts, states, and safe reason codes only.

``verify-model`` runs ``services.model_verification.ModelVerificationJob`` with a
``bedrock`` control-plane client created lazily for the runtime Region
(``AWS_REGION``, which Lambda sets to the Region the function is deployed in),
and writes the AI health record that ``live_ai_ready`` reads. The result never
contains the model identifier, account, or provider messages.
"""

from __future__ import annotations

from dataclasses import asdict
from typing import Any, Mapping

from handlers.composition import Dependencies, get_dependencies
from services.maintenance import MaintenanceService
from shared.logging import StructuredLogger

VERIFY_MODEL = "verify-model"
ACTIONS = frozenset({"seed", "reconcile", VERIFY_MODEL})


def _rejected() -> dict[str, Any]:
    return {"ok": False, "error": "UNSUPPORTED_ACTION"}


def allowed_action(event: Any) -> str | None:
    """The allowlisted action of a well-formed event, else None."""
    if not isinstance(event, Mapping) or len(event) != 1:
        return None
    action = event.get("action")
    return action if isinstance(action, str) and action in ACTIONS else None


def bedrock_control_client(region: str) -> Any:
    """Bedrock control-plane client (GetFoundationModel / GetInferenceProfile). Lazy boto3 import."""
    import boto3  # noqa: PLC0415 - deliberately lazy
    from botocore.config import Config

    return boto3.client("bedrock", region_name=region,
                        config=Config(connect_timeout=5, read_timeout=10,
                                      retries={"max_attempts": 2, "mode": "standard"}))


def _verify_model(deps: Dependencies) -> dict[str, Any]:
    from services.model_verification import ModelVerificationJob

    factory = deps.bedrock_client_factory or bedrock_control_client
    # Without a Region the job records REGION_NOT_CONFIGURED before using the client.
    client = factory(deps.region) if deps.region else None
    job = ModelVerificationJob(deps.config.ai, client, deps.repository, region=deps.region,
                               clock=deps.clock, logger=deps.logger)
    return asdict(job.run())


def run(event: Any, deps: Dependencies) -> dict[str, Any]:
    action = allowed_action(event)
    if action is None:
        deps.logger.warning("maintenance.rejected", reasonCategory="unsupported_action")
        return _rejected()
    if action == VERIFY_MODEL:
        return {"ok": True, "action": action, "result": _verify_model(deps)}
    service = MaintenanceService(deps.repository, clock=deps.clock, logger=deps.logger)
    result = service.seed() if action == "seed" else service.reconcile()
    return {"ok": True, "action": action, "result": asdict(result)}


def handler(event: Any, context: object = None) -> dict[str, Any]:
    # Reject before composing dependencies so a stray event costs nothing.
    if allowed_action(event) is None:
        StructuredLogger().warning("maintenance.rejected", reasonCategory="unsupported_action")
        return _rejected()
    return run(event, get_dependencies())
