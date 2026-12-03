import { Link } from "react-router";
import { useLogout } from "../components/terminal/useCommandRunner";
import { useSession } from "../lib/state/session";

/**
 * Session profile at `/profile` (design 13.1; Requirements 2.13, 2.14): the
 * server-assigned handle, role, and expiry, plus a logout control that clears
 * session state and returns to the connection screen.
 */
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
          <Link to="/enter" className="inline-flex min-h-11 items-center">
            Enter as a guest
          </Link>
        </>
      ) : (
        <>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1" data-testid="profile-details">
            <dt className="text-text-muted">Handle</dt>
            <dd className="text-text-bright">{session.handle}</dd>
            <dt className="text-text-muted">Role</dt>
            <dd className="text-secondary">{session.role}</dd>
            <dt className="text-text-muted">Session expires</dt>
            <dd>
              <time dateTime={session.expiresAt}>{session.expiresAt.replace("T", " ").replace(/\.\d+Z$|Z$/, " UTC")}</time>
            </dd>
          </dl>
          <div>
            <button
              type="button"
              className="inline-flex min-h-11 min-w-11 items-center justify-center border border-border px-4"
              onClick={() => void logout()}
            >
              Log out of NIGHTLINE
            </button>
          </div>
        </>
      )}
    </section>
  );
}
