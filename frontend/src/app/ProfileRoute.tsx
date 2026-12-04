import type { ReactNode } from "react";
import { Link } from "react-router";
import { AsciiRule } from "../components/community/retro";
import { BUTTON_CLASS, CARD_CLASS, LINK_CLASS } from "../components/community/SafeErrorNotice";
import { Timestamp } from "../components/community/Timestamp";
import { useLogout } from "../components/terminal/useCommandRunner";
import type { Role } from "../lib/api/schemas";
import { useSession } from "../lib/state/session";

/**
 * Session profile at `/profile` (design 13.1; Requirements 2.13, 2.14): a
 * retro user record with only the fields the session provides (handle, role,
 * expiry) and the entry mode derived from the server-assigned role, plus a
 * logout control that clears session state and returns to the connection
 * screen. No statistics: the session carries none.
 */

/** Guest sessions always have role `guest`; `member` and `moderator` come only from demo access. */
export function entryMode(role: Role): string {
  return role === "guest" ? "Guest handle" : "Demo account";
}

function Field({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <>
      <dt className="text-text-muted uppercase">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </>
  );
}

export function ProfileRoute() {
  const { status, session, notice } = useSession();
  const logout = useLogout();

  return (
    <section aria-labelledby="profile-title" className="flex flex-col gap-4">
      <h1 id="profile-title" className="text-2xl text-primary">
        Profile
      </h1>

      {status === "restoring" || status === "unknown" ? (
        <p role="status" className="text-text-muted">
          Checking your session...
        </p>
      ) : session === null ? (
        <>
          <p role="status">{notice ?? "You are not signed in."}</p>
          <Link to="/enter" className={LINK_CLASS}>
            Enter as a guest
          </Link>
        </>
      ) : (
        <>
          <div className={`${CARD_CLASS} w-full max-w-xl p-3 sm:p-4`}>
            <p aria-hidden="true" className="text-text-muted">
              USER RECORD :: CURRENT SESSION
            </p>
            <AsciiRule char="=" className="mb-2" />
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1" data-testid="profile-details">
              <Field label="Handle">
                <span className="text-text-bright">{session.handle}</span>
              </Field>
              <Field label="Role">
                <span className="text-warning">{session.role}</span>
              </Field>
              <Field label="Entry mode">{entryMode(session.role)}</Field>
              <Field label="Session expires">
                <Timestamp value={session.expiresAt} />
              </Field>
            </dl>
            <AsciiRule char="=" className="mt-2" />
          </div>
          <div>
            <button type="button" className={BUTTON_CLASS} onClick={() => void logout()}>
              Log out of NIGHTLINE
            </button>
          </div>
        </>
      )}
    </section>
  );
}
