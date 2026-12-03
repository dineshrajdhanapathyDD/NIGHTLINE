"""Unit tests for IdentityService and the secret provider (task 6.1).

No AWS calls: secrets come from ``FakeSecretProvider`` or fake boto3-shaped clients.
"""

from __future__ import annotations

import hashlib
import hmac
import io
import json
from dataclasses import replace
from datetime import datetime, timedelta, timezone

import pytest

from repositories.memory import InMemoryRepository
from services.identity import (
    CREDENTIAL_BITS,
    CREDENTIAL_LENGTH,
    IdentityService,
    _unb64,
)
from shared.clock import FixedClock
from shared.config import DemoConfig, load_demo_config
from shared.errors import ErrorCode, SafeError
from shared.logging import StructuredLogger
from shared.secrets import (
    CachingSecretProvider,
    FakeSecretProvider,
    RoutingSecretProvider,
    SecretsManagerProvider,
    SecretUnavailableError,
    SecretValue,
    SsmSecureStringProvider,
)

PEPPER_NAME = "/nightline/dev/session-pepper"
DEMO_NAME = "/nightline/dev/demo-credential"
PEPPER = "p" * 48
DEMO_SECRET = "correct-horse-battery-staple-0001"
START = datetime(2026, 12, 2, 22, 15, 30, 123000, tzinfo=timezone.utc)


def demo_env(**overrides: str) -> DemoConfig:
    env = {
        "DEMO_AUTH_ENABLED": "true",
        "DEMO_NON_PRIVILEGED_ENABLED": "true",
        "DEMO_PRIVILEGED_ENABLED": "true",
        "DEMO_HANDLE_ALLOWLIST": "DemoMember,DemoMod",
        "DEMO_HANDLE_ROLE_MAP": json.dumps({"DemoMember": "member", "DemoMod": "moderator"}),
        "DEMO_CREDENTIAL_PARAMETER": DEMO_NAME,
    }
    env.update(overrides)
    return load_demo_config(env)


class Harness:
    def __init__(self, demo: DemoConfig = DemoConfig(), ttl: int = 43_200) -> None:
        self.repo = InMemoryRepository()
        self.secrets = FakeSecretProvider({PEPPER_NAME: PEPPER, DEMO_NAME: DEMO_SECRET})
        self.clock = FixedClock(START)
        self.log = io.StringIO()
        self.random_sizes: list[int] = []

        def rand(n: int) -> bytes:
            self.random_sizes.append(n)
            import secrets
            return secrets.token_bytes(n)

        self.service = IdentityService(
            self.repo, self.secrets, pepper_parameter=PEPPER_NAME, demo=demo,
            session_ttl_seconds=ttl, clock=self.clock, random_bytes=rand,
            logger=StructuredLogger(self.log),
        )


def code_of(exc: pytest.ExceptionInfo[SafeError]) -> tuple[str, int]:
    return exc.value.code.value, exc.value.status


# --------------------------------------------------------------------------- guest


def test_guest_session_has_guest_role_384_bit_credential_and_only_hash_stored():
    h = Harness()
    issued = h.service.create_session({"handle": "NightOwl_7", "accountType": "guest"})

    assert issued.role == "guest" and issued.handle == "NightOwl_7"
    assert issued.public() == {"handle": "NightOwl_7", "role": "guest", "expiresAt": issued.expires_at}
    assert CREDENTIAL_BITS == 384 and len(issued.credential) == CREDENTIAL_LENGTH
    assert 16 in h.random_sizes and 32 in h.random_sizes
    assert issued.credential not in repr(issued)

    sid, _, secret = issued.credential.partition(".")
    stored = h.repo.get_session(sid)
    expected = hmac.new(PEPPER.encode(), _unb64(sid, 16) + _unb64(secret, 32), hashlib.sha256).hexdigest()
    assert stored is not None and stored.credential_hash == expected
    assert secret not in repr(stored) and issued.credential not in repr(stored)
    assert issued.credential not in h.log.getvalue() and expected not in h.log.getvalue()


def test_client_role_user_id_and_claims_are_ignored():
    h = Harness()
    issued = h.service.create_session({
        "handle": "Sneaky1", "accountType": "guest", "role": "moderator",
        "userId": "admin", "claims": {"role": "moderator"},
    })
    identity = h.service.resolve(issued.credential)
    assert issued.role == identity.role == "guest"
    assert identity.user_id != "admin"


def test_session_expiry_is_bounded_to_24_hours():
    h = Harness(ttl=86_400)
    issued = h.service.create_session({"handle": "LongStay"})
    expires = datetime.strptime(issued.expires_at, "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=timezone.utc)
    assert expires - START <= timedelta(hours=24)
    with pytest.raises(ValueError):
        Harness(ttl=86_401)


@pytest.mark.parametrize("handle", ["ab", "-bad", "has space", "x" * 21, None, 42])
def test_invalid_handle_returns_handle_unavailable_400(handle):
    h = Harness()
    with pytest.raises(SafeError) as exc:
        h.service.create_session({"handle": handle})
    assert code_of(exc) == ("HANDLE_UNAVAILABLE", 400)
    assert "handle" in exc.value.fields


def test_active_handle_is_unique_case_insensitively_and_reclaimable_after_expiry():
    h = Harness(ttl=3_600)
    h.service.create_session({"handle": "NightOwl"})
    with pytest.raises(SafeError) as exc:
        h.service.create_session({"handle": "nightowl"})
    assert code_of(exc) == ("HANDLE_UNAVAILABLE", 409)
    assert "handle" in exc.value.fields

    h.clock.advance(hours=1)
    assert h.service.create_session({"handle": "NIGHTOWL"}).handle == "NIGHTOWL"


def test_guest_cannot_claim_configured_demo_handle():
    h = Harness(demo=demo_env())
    with pytest.raises(SafeError) as exc:
        h.service.create_session({"handle": "demomod"})
    assert code_of(exc) == ("HANDLE_UNAVAILABLE", 409)


def test_pepper_unavailable_fails_safely_without_writing():
    h = Harness()
    h.secrets.fail = True
    with pytest.raises(SafeError) as exc:
        h.service.create_session({"handle": "NoPepper"})
    assert exc.value.code is ErrorCode.DEPENDENCY_UNAVAILABLE
    assert h.repo.get_reservation("nopepper") is None


def test_unknown_account_type_is_a_validation_error():
    h = Harness()
    with pytest.raises(SafeError) as exc:
        h.service.create_session({"handle": "Someone", "accountType": "admin"})
    assert exc.value.code is ErrorCode.VALIDATION_ERROR


# --------------------------------------------------------------------------- resolve


def test_resolve_rejects_malformed_tampered_unknown_and_expired_credentials():
    h = Harness(ttl=60)
    issued = h.service.create_session({"handle": "Resolver"})
    assert h.service.resolve(issued.credential).handle == "Resolver"

    sid, _, secret = issued.credential.partition(".")
    flipped = ("A" if secret[0] != "A" else "B") + secret[1:]
    for bad in [None, "", "x" * CREDENTIAL_LENGTH, f"{sid}.{flipped}", issued.credential + "A",
                f"{'A' * 22}.{secret}"]:
        with pytest.raises(SafeError) as exc:
            h.service.resolve(bad)
        assert code_of(exc) == ("UNAUTHENTICATED", 401)

    h.clock.advance(seconds=60)
    with pytest.raises(SafeError) as exc:
        h.service.resolve(issued.credential)
    assert code_of(exc) == ("UNAUTHENTICATED", 401)


def test_disabled_account_is_forbidden():
    h = Harness()
    issued = h.service.create_session({"handle": "Disabled1"})
    identity = h.service.resolve(issued.credential)
    user = h.repo.get_user(identity.user_id)
    h.repo._users[identity.user_id] = replace(user, status="disabled")
    with pytest.raises(SafeError) as exc:
        h.service.resolve(issued.credential)
    assert code_of(exc) == ("FORBIDDEN", 403)


# --------------------------------------------------------------------------- logout


def test_logout_invalidates_session_and_releases_handle():
    h = Harness()
    issued = h.service.create_session({"handle": "LeaveSoon"})
    h.service.logout(issued.credential)
    with pytest.raises(SafeError) as exc:
        h.service.resolve(issued.credential)
    assert exc.value.code is ErrorCode.UNAUTHENTICATED
    assert h.repo.get_reservation("leavesoon") is None
    assert h.service.create_session({"handle": "leavesoon"}).role == "guest"


def test_logout_keeps_a_reservation_owned_by_another_session():
    h = Harness()
    issued = h.service.create_session({"handle": "Shared1"})
    other = replace(h.repo.get_reservation("shared1"), owner_session_id="newer-session")
    h.repo._reservations["shared1"] = other
    h.service.logout(issued.credential)
    assert h.repo.get_reservation("shared1") == other


# --------------------------------------------------------------------------- demo


def test_demo_member_needs_no_credential_and_gets_mapped_role_only():
    h = Harness(demo=demo_env())
    issued = h.service.create_session({"handle": "demomember", "accountType": "demo", "role": "moderator"})
    assert issued.role == "member"
    assert h.service.resolve(issued.credential).role == "member"


def test_privileged_demo_requires_valid_credential_from_provider():
    h = Harness(demo=demo_env())
    issued = h.service.create_session({"handle": "DemoMod", "accountType": "demo",
                                       "demoCredential": DEMO_SECRET})
    assert issued.role == "moderator"
    assert h.service.resolve(issued.credential).is_moderator
    assert DEMO_SECRET not in h.log.getvalue()


def _denial_cases():
    full = demo_env()
    return [
        ("disabled", DemoConfig(), "DemoMod", DEMO_SECRET, None),
        ("invalid config", demo_env(DEMO_HANDLE_ROLE_MAP="{bad"), "DemoMod", DEMO_SECRET, None),
        ("master off", demo_env(DEMO_AUTH_ENABLED="false"), "DemoMember", None, None),
        ("not allowlisted", full, "Stranger", DEMO_SECRET, None),
        ("invalid handle", full, "!!", DEMO_SECRET, None),
        ("role unmapped", demo_env(DEMO_HANDLE_ROLE_MAP="{}"), "DemoMember", None, None),
        ("non-priv mode off", demo_env(DEMO_NON_PRIVILEGED_ENABLED="false"), "DemoMember", None, None),
        ("priv mode off", demo_env(DEMO_PRIVILEGED_ENABLED="false"), "DemoMod", DEMO_SECRET, None),
        ("credential not configured",
         replace(full, credential_parameter=None), "DemoMod", DEMO_SECRET, None),
        ("credential missing", full, "DemoMod", None, None),
        ("credential wrong type", full, "DemoMod", 12345, None),
        ("credential invalid", full, "DemoMod", DEMO_SECRET + "x", None),
        ("provider failure", full, "DemoMod", DEMO_SECRET, "fail"),
        ("pepper failure", full, "DemoMember", None, "no-pepper"),
    ]


@pytest.mark.parametrize("label,demo,handle,credential,fault", _denial_cases(),
                         ids=[c[0] for c in _denial_cases()])
def test_every_demo_failure_returns_identical_denial(label, demo, handle, credential, fault):
    h = Harness(demo=demo)
    if fault == "fail":
        h.secrets.remove(DEMO_NAME)
    elif fault == "no-pepper":
        h.secrets.remove(PEPPER_NAME)
    body = {"handle": handle, "accountType": "demo"}
    if credential is not None:
        body["demoCredential"] = credential
    with pytest.raises(SafeError) as exc:
        h.service.create_session(body)

    reference = SafeError(ErrorCode.DEMO_ACCESS_DENIED).to_response("req-1")
    assert exc.value.to_response("req-1") == reference
    assert exc.value.__cause__ is None and exc.value.__suppress_context__
    log = h.log.getvalue()
    assert DEMO_SECRET not in log and PEPPER not in log
    assert handle is None or not isinstance(handle, str) or handle not in log
    assert h.repo.get_reservation(str(handle).lower()) is None


def test_demo_role_revoked_by_configuration_takes_effect_on_next_request():
    h = Harness(demo=demo_env())
    issued = h.service.create_session({"handle": "DemoMember", "accountType": "demo"})
    h.service._demo = demo_env(DEMO_NON_PRIVILEGED_ENABLED="false")
    with pytest.raises(SafeError) as exc:
        h.service.resolve(issued.credential)
    assert exc.value.code is ErrorCode.UNAUTHENTICATED


# --------------------------------------------------------------------------- secrets


def test_secret_value_never_reveals_itself():
    value = SecretValue("super-secret-value")
    for text in (repr(value), str(value), f"{value}", f"{value!r}"):
        assert "super-secret-value" not in text
    assert value.reveal() == "super-secret-value"
    err = SecretUnavailableError()
    assert str(err) == "secret unavailable" and err.__cause__ is None


def test_caching_provider_caches_briefly_and_does_not_cache_failures():
    inner = FakeSecretProvider({"n": "v1"})
    now = [0.0]
    cache = CachingSecretProvider(inner, ttl_seconds=60, monotonic=lambda: now[0])
    assert cache.get_secret("n").reveal() == "v1"
    inner.set("n", "v2")
    assert cache.get_secret("n").reveal() == "v1" and inner.calls == 1
    now[0] = 61
    assert cache.get_secret("n").reveal() == "v2" and inner.calls == 2

    with pytest.raises(SecretUnavailableError):
        cache.get_secret("missing")
    inner.set("missing", "now-present")
    assert cache.get_secret("missing").reveal() == "now-present"
    with pytest.raises(ValueError):
        CachingSecretProvider(inner, ttl_seconds=3_600)


class FakeSsm:
    def __init__(self, response=None, error=None):
        self.response, self.error, self.calls = response, error, []

    def get_parameter(self, **kwargs):
        self.calls.append(kwargs)
        if self.error:
            raise self.error
        return self.response


class FakeSecretsManager:
    def __init__(self, secret_string=None, error=None):
        self.secret_string, self.error, self.calls = secret_string, error, []

    def get_secret_value(self, **kwargs):
        self.calls.append(kwargs)
        if self.error:
            raise self.error
        return {"SecretString": self.secret_string}


def test_ssm_provider_requires_securestring_with_decryption():
    ssm = FakeSsm({"Parameter": {"Type": "SecureString", "Value": "pep"}})
    assert SsmSecureStringProvider(ssm).get_secret("/p").reveal() == "pep"
    assert ssm.calls == [{"Name": "/p", "WithDecryption": True}]

    plain = FakeSsm({"Parameter": {"Type": "String", "Value": "pep"}})
    with pytest.raises(SecretUnavailableError):
        SsmSecureStringProvider(plain).get_secret("/p")


def test_provider_errors_do_not_leak_names_values_or_causes():
    boom = RuntimeError("AccessDenied for /nightline/dev/demo-credential value=hunter2")
    for provider in (SsmSecureStringProvider(FakeSsm(error=boom)),
                     SecretsManagerProvider(FakeSecretsManager(error=boom))):
        with pytest.raises(SecretUnavailableError) as exc:
            provider.get_secret("/nightline/dev/demo-credential")
        assert "hunter2" not in str(exc.value) and "nightline" not in str(exc.value)
        assert exc.value.__cause__ is None and exc.value.__suppress_context__


def test_routing_provider_sends_arns_to_secrets_manager():
    ssm = FakeSsm({"Parameter": {"Type": "SecureString", "Value": "from-ssm"}})
    sm = FakeSecretsManager("from-sm")
    router = RoutingSecretProvider(SsmSecureStringProvider(ssm), SecretsManagerProvider(sm))
    arn = "arn:aws:secretsmanager:ap-south-1:111122223333:secret:demo-AbCdEf"
    assert router.get_secret(arn).reveal() == "from-sm"
    assert router.get_secret("/nightline/dev/pepper").reveal() == "from-ssm"
    assert sm.calls == [{"SecretId": arn}]
