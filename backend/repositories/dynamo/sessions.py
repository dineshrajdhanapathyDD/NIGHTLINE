"""SessionRepository over the single table (design 4.2 AP15-AP17, 4.5)."""

from __future__ import annotations

from typing import Any

from ..ports import (
    ConditionFailedError,
    ConditionReason,
    HandleReservation,
    SessionRecord,
    UserRecord,
)
from .table import (
    PK,
    TTL_ATTRIBUTE,
    DynamoTable,
    TransactItem,
    epoch_seconds,
    handle_key,
    session_key,
    user_key,
)

_ABSENT = {"#pk": PK}


class DynamoSessionStore:
    """Users, handle reservations, and sessions. Reads are strongly consistent;
    expiry is compared by the caller because TTL deletion is eventual."""

    def __init__(self, table: DynamoTable) -> None:
        self._t = table

    def create_session(self, user: UserRecord, reservation: HandleReservation,
                       session: SessionRecord, *, now: str) -> None:
        if reservation.handle_lower != user.handle_lower or session.user_id != user.user_id:
            raise ValueError("user, reservation, and session must agree")
        if reservation.owner_session_id != session.session_id:
            raise ValueError("reservation must be owned by the new session")
        t = self._t
        res_ttl = epoch_seconds(reservation.expires_at)
        ses_ttl = epoch_seconds(session.expires_at)
        t.transact([
            TransactItem(t.t_put({
                **user_key(user.user_id), "entityType": "USER", "userId": user.user_id,
                "handle": user.handle, "handleLower": user.handle_lower, "role": user.role,
                "status": user.status, "createdAt": user.created_at, "updatedAt": user.updated_at,
            }, condition="attribute_not_exists(#pk)", names=_ABSENT), ConditionReason.USER_EXISTS),
            TransactItem(t.t_put({
                **handle_key(reservation.handle_lower), "entityType": "HANDLE",
                "kind": reservation.kind, "ownerSessionId": reservation.owner_session_id,
                "expiresAt": reservation.expires_at, "expiresAtEpoch": res_ttl,
                TTL_ATTRIBUTE: res_ttl,
            }, condition="attribute_not_exists(#pk) OR #exp <= :now",
                names={**_ABSENT, "#exp": "expiresAt"}, values={":now": now}),
                ConditionReason.HANDLE_RESERVED),
            TransactItem(t.t_put({
                **session_key(session.session_id), "entityType": "SESSION",
                "userId": session.user_id, "credentialHash": session.credential_hash,
                "createdAt": session.created_at, "expiresAt": session.expires_at,
                "expiresAtEpoch": ses_ttl, TTL_ATTRIBUTE: ses_ttl,
                "roleAtIssue": session.role_at_issue,
            }, condition="attribute_not_exists(#pk)", names=_ABSENT),
                ConditionReason.SESSION_EXISTS),
        ])

    def get_session(self, session_id: str) -> SessionRecord | None:
        item = self._t.get_item(session_key(session_id), consistent=True)
        return None if item is None else _session(session_id, item)

    def get_user(self, user_id: str) -> UserRecord | None:
        item = self._t.get_item(user_key(user_id), consistent=True)
        if item is None:
            return None
        return UserRecord(user_id, item["handle"], item["role"], item["status"],
                          item["createdAt"], item["updatedAt"])

    def get_reservation(self, handle_lower: str) -> HandleReservation | None:
        item = self._t.get_item(handle_key(handle_lower), consistent=True)
        if item is None:
            return None
        return HandleReservation(handle_lower, item["kind"], item["ownerSessionId"],
                                 item["expiresAt"])

    def delete_session(self, session_id: str, *, user_id: str,
                       release_handle: str | None = None) -> bool:
        t = self._t
        owner = "attribute_exists(#pk) AND #uid = :uid"
        owner_names = {**_ABSENT, "#uid": "userId"}
        if release_handle is None:
            deleted, old = t.delete(session_key(session_id), condition=owner,
                                    names=owner_names, values={":uid": user_id})
            if deleted:
                return True
            if old is None:
                return False
            raise ConditionFailedError(ConditionReason.NOT_OWNER)

        def classify_session(old: dict[str, Any] | None) -> ConditionReason:
            # Absent session is "nothing to delete", reported as SESSION_EXISTS
            # internally and converted to False below; never surfaced.
            return ConditionReason.SESSION_EXISTS if old is None else ConditionReason.NOT_OWNER

        try:
            t.transact([
                TransactItem(t.t_delete(session_key(session_id), condition=owner,
                                        names=owner_names, values={":uid": user_id}),
                             ConditionReason.NOT_OWNER, classify_session),
                TransactItem(t.t_delete(handle_key(release_handle),
                                        condition="attribute_not_exists(#pk) OR #owner = :sid",
                                        names={**_ABSENT, "#owner": "ownerSessionId"},
                                        values={":sid": session_id}),
                             ConditionReason.NOT_OWNER),
            ])
        except ConditionFailedError as error:
            if error.reason is ConditionReason.SESSION_EXISTS:
                return False
            raise
        return True


def _session(session_id: str, item: dict[str, Any]) -> SessionRecord:
    return SessionRecord(session_id, item["userId"], item["credentialHash"], item["createdAt"],
                         item["expiresAt"], item["roleAtIssue"])
