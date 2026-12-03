"""Bedrock model verification job (design 10.2, 10.7; Requirements 8.3-8.5).

``ModelVerificationJob.run`` checks ``BEDROCK_MODEL_ID`` against the target
account and Region with read-only Bedrock control-plane calls through an
injected ``bedrock`` client, then writes the AI health record through
``StatusRepository.put_ai_health``:

* Foundation-model identifier or ARN: ``GetFoundationModel`` must return the
  exact identifier, ``ACTIVE`` lifecycle, ``TEXT`` output, and ``ON_DEMAND``
  inference (direct invocation by identifier).
* Inference-profile identifier or ARN (``us.``/``eu.``/``apac.``/``global.``
  style IDs, ``inference-profile/`` or ``application-inference-profile/`` ARNs):
  ``GetInferenceProfile`` must return the exact identifier with ``ACTIVE``
  status, and every referenced foundation model in the client Region must pass
  ``GetFoundationModel`` with ``ACTIVE`` lifecycle and ``TEXT`` output. At least
  one referenced model must be in the client Region.
* The client Region must equal the target Region, and an ARN's Region must
  match too. No similarly named model is ever substituted.

Success writes ``status="live"`` with a non-secret fingerprint of identifier and
Region as ``reason`` (``strands_adapter.live_ai_ready`` compares it). Anything
else writes ``status="fallback"`` with a safe reason code. Provider messages,
the model identifier, and the account are never logged.

Not covered here: the optional billable Converse health check (design 10.2 step
4), tool-use support (not exposed by the control plane), and writing the
``AI_VERIFICATION_PARAMETER`` SSM value.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from enum import StrEnum
from typing import Any, Mapping

from agents.strands_adapter import model_fingerprint
from repositories.ports import AiHealth, StatusRepository
from shared.clock import Clock, SystemClock, now_timestamp
from shared.config import AiConfig
from shared.logging import StructuredLogger

_PROFILE_PREFIX_RE = re.compile(r"^(us|eu|apac|us-gov|ca|jp|au|global)\.[A-Za-z0-9]")
_ARN_RE = re.compile(r"^arn:aws[a-z-]*:bedrock:(?P<region>[a-z0-9-]*):(?P<account>\d{12})?:"
                     r"(?P<kind>foundation-model|inference-profile|application-inference-profile)/"
                     r"(?P<resource>.+)$")


class VerificationReason(StrEnum):
    LIVE_AI_DISABLED = "LIVE_AI_DISABLED"
    MODEL_NOT_CONFIGURED = "MODEL_NOT_CONFIGURED"
    REGION_NOT_CONFIGURED = "REGION_NOT_CONFIGURED"
    REGION_MISMATCH = "REGION_MISMATCH"
    MODEL_NOT_FOUND = "MODEL_NOT_FOUND"
    MODEL_IDENTIFIER_MISMATCH = "MODEL_IDENTIFIER_MISMATCH"
    MODEL_NOT_ACTIVE = "MODEL_NOT_ACTIVE"
    MODEL_UNSUPPORTED = "MODEL_UNSUPPORTED"
    ACCESS_DENIED = "ACCESS_DENIED"
    THROTTLED = "VERIFICATION_THROTTLED"
    VERIFICATION_FAILED = "VERIFICATION_FAILED"


class VerificationFailed(Exception):
    def __init__(self, reason: VerificationReason) -> None:
        self.reason = VerificationReason(reason)
        super().__init__(self.reason.value)


@dataclass(frozen=True)
class VerificationResult:
    status: str          # "live" or "fallback"
    reason: str | None   # safe code for fallback; None for live
    checked_at: str


def is_inference_profile(model_id: str) -> bool:
    arn = _ARN_RE.match(model_id)
    if arn is not None:
        return arn.group("kind") != "foundation-model"
    return bool(_PROFILE_PREFIX_RE.match(model_id))


def _client_error_reason(exc: BaseException) -> VerificationReason:
    response = getattr(exc, "response", None)
    code = ""
    if isinstance(response, Mapping):
        error = response.get("Error")
        if isinstance(error, Mapping):
            code = str(error.get("Code") or "")
    if code in ("AccessDeniedException", "UnauthorizedException", "UnrecognizedClientException"):
        return VerificationReason.ACCESS_DENIED
    if code in ("ResourceNotFoundException", "ValidationException"):
        return VerificationReason.MODEL_NOT_FOUND
    if code in ("ThrottlingException", "TooManyRequestsException"):
        return VerificationReason.THROTTLED
    return VerificationReason.VERIFICATION_FAILED


class ModelVerificationJob:
    def __init__(self, ai_config: AiConfig, bedrock_client: Any, status_repo: StatusRepository, *,
                 region: str | None, clock: Clock | None = None,
                 logger: StructuredLogger | None = None) -> None:
        self._config = ai_config
        self._client = bedrock_client
        self._repo = status_repo
        self._region = region
        self._clock = clock or SystemClock()
        self._logger = logger or StructuredLogger()

    # ---------------------------------------------------------------- checks

    def _check_region(self, model_id: str) -> None:
        if not self._region:
            raise VerificationFailed(VerificationReason.REGION_NOT_CONFIGURED)
        client_region = getattr(getattr(self._client, "meta", None), "region_name", None)
        if client_region != self._region:
            raise VerificationFailed(VerificationReason.REGION_MISMATCH)
        arn = _ARN_RE.match(model_id)
        if arn is not None and arn.group("region") and arn.group("region") != self._region:
            raise VerificationFailed(VerificationReason.REGION_MISMATCH)

    def _foundation_model(self, identifier: str) -> Mapping[str, Any]:
        details = self._client.get_foundation_model(modelIdentifier=identifier).get("modelDetails")
        if not isinstance(details, Mapping):
            raise VerificationFailed(VerificationReason.VERIFICATION_FAILED)
        lifecycle = details.get("modelLifecycle") or {}
        if lifecycle.get("status") != "ACTIVE":
            raise VerificationFailed(VerificationReason.MODEL_NOT_ACTIVE)
        if "TEXT" not in (details.get("outputModalities") or []):
            raise VerificationFailed(VerificationReason.MODEL_UNSUPPORTED)
        return details

    def _verify_foundation(self, model_id: str) -> None:
        details = self._foundation_model(model_id)
        if model_id not in (details.get("modelId"), details.get("modelArn")):
            raise VerificationFailed(VerificationReason.MODEL_IDENTIFIER_MISMATCH)
        if "ON_DEMAND" not in (details.get("inferenceTypesSupported") or []):
            raise VerificationFailed(VerificationReason.MODEL_UNSUPPORTED)

    def _verify_profile(self, model_id: str) -> None:
        profile = self._client.get_inference_profile(inferenceProfileIdentifier=model_id)
        if model_id not in (profile.get("inferenceProfileId"), profile.get("inferenceProfileArn")):
            raise VerificationFailed(VerificationReason.MODEL_IDENTIFIER_MISMATCH)
        if profile.get("status") != "ACTIVE":
            raise VerificationFailed(VerificationReason.MODEL_NOT_ACTIVE)
        local = []
        for model in profile.get("models") or []:
            arn = _ARN_RE.match(str(model.get("modelArn") or "")) if isinstance(model, Mapping) else None
            if arn is None or arn.group("kind") != "foundation-model":
                raise VerificationFailed(VerificationReason.MODEL_UNSUPPORTED)
            if arn.group("region") == self._region:
                local.append(arn.group("resource"))
        if not local:
            raise VerificationFailed(VerificationReason.MODEL_UNSUPPORTED)
        for foundation_id in local:
            details = self._foundation_model(foundation_id)
            if details.get("modelId") != foundation_id:
                raise VerificationFailed(VerificationReason.MODEL_IDENTIFIER_MISMATCH)

    def verify(self) -> None:
        """Raise ``VerificationFailed`` unless the configured identifier is usable."""
        if not self._config.live_ai_enabled:
            raise VerificationFailed(VerificationReason.LIVE_AI_DISABLED)
        model_id = self._config.bedrock_model_id
        if not self._config.live_ai_configured or model_id is None:
            raise VerificationFailed(VerificationReason.MODEL_NOT_CONFIGURED)
        self._check_region(model_id)
        try:
            if is_inference_profile(model_id):
                self._verify_profile(model_id)
            else:
                self._verify_foundation(model_id)
        except VerificationFailed:
            raise
        except Exception as exc:  # botocore ClientError, endpoint, or parse errors
            raise VerificationFailed(_client_error_reason(exc)) from None

    # ---------------------------------------------------------------- job

    def run(self) -> VerificationResult:
        checked_at = now_timestamp(self._clock)
        try:
            self.verify()
        except VerificationFailed as exc:
            result = VerificationResult("fallback", exc.reason.value, checked_at)
            stored_reason: str | None = exc.reason.value
        else:
            result = VerificationResult("live", None, checked_at)
            stored_reason = model_fingerprint(self._config.bedrock_model_id or "", self._region or "")
        try:
            self._repo.put_ai_health(AiHealth(result.status, checked_at, stored_reason))
            outcome = "ok"
        except Exception:
            outcome = "health_write_failed"
        self._logger.info("model_verification", mode=result.status, outcome=outcome,
                          reasonCategory=result.reason)
        return result
