/**
 * SessionContext (design 13.2). Holds only public session fields: handle,
 * role, and expiration. The session credential itself stays in the HttpOnly
 * cookie (AWS mode) or the local adapter's memory (Local_Mode).
 *
 * Restoration runs once on mount through the chosen client before protected
 * routes decide anything. A 401 or an already-expired session yields
 * `anonymous`/`expired` with a short safe explanation.
 */

import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, type ReactNode } from "react";
import { isApiError } from "../api/errors";
import type { Session } from "../api/schemas";
import { useFeatures } from "./feature";

export type SessionStatus = "unknown" | "restoring" | "anonymous" | "active" | "expired";

export interface SessionState {
  readonly status: SessionStatus;
  readonly session: Session | null;
  /** Short safe explanation for guest entry, or null. */
  readonly notice: string | null;
}

type SessionAction =
  | { type: "active"; session: Session }
  | { type: "anonymous"; notice: string | null }
  | { type: "expired"; notice: string };

export const EXPIRED_NOTICE = "Your session has ended. Enter as a guest to continue.";
export const RESTORE_FAILED_NOTICE = "The session could not be checked. Enter as a guest to continue.";

function reducer(_state: SessionState, action: SessionAction): SessionState {
  switch (action.type) {
    case "active":
      return { status: "active", session: action.session, notice: null };
    case "anonymous":
      return { status: "anonymous", session: null, notice: action.notice };
    case "expired":
      return { status: "expired", session: null, notice: action.notice };
  }
}

export interface SessionContextValue extends SessionState {
  /** Re-checks the current session with the client. */
  restore(signal?: AbortSignal): Promise<void>;
  /** Records a session returned by session creation. */
  signIn(session: Session): void;
  /** Invalidates the session on the server (best effort) and clears local state. */
  logout(): Promise<void>;
  /** Call when any request returns 401 while a session was presented as active. */
  markExpired(notice?: string): void;
}

const SessionContext = createContext<SessionContextValue | null>(null);

export interface SessionProviderProps {
  readonly children: ReactNode;
  /** Milliseconds since the epoch; injectable for tests. */
  readonly now?: () => number;
}

export function SessionProvider({ children, now = Date.now }: SessionProviderProps) {
  const { client } = useFeatures();
  const [state, dispatch] = useReducer(reducer, { status: "restoring", session: null, notice: null });

  const restore = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const { session } = await client.getCurrentSession({ signal });
        if (signal?.aborted) return;
        if (Date.parse(session.expiresAt) <= now()) {
          dispatch({ type: "expired", notice: EXPIRED_NOTICE });
        } else {
          dispatch({ type: "active", session });
        }
      } catch (error) {
        if (signal?.aborted || (isApiError(error) && error.code === "ABORTED")) return;
        if (isApiError(error) && error.status === 401) {
          dispatch({ type: "anonymous", notice: null });
        } else {
          dispatch({ type: "anonymous", notice: RESTORE_FAILED_NOTICE });
        }
      }
    },
    [client, now],
  );

  useEffect(() => {
    const controller = new AbortController();
    void restore(controller.signal);
    return () => controller.abort();
  }, [restore]);

  const signIn = useCallback((session: Session) => dispatch({ type: "active", session }), []);

  const logout = useCallback(async () => {
    try {
      await client.deleteCurrentSession();
    } catch {
      // Local state is cleared regardless; the server session expires on its own.
    }
    dispatch({ type: "anonymous", notice: null });
  }, [client]);

  const markExpired = useCallback((notice: string = EXPIRED_NOTICE) => dispatch({ type: "expired", notice }), []);

  const value = useMemo<SessionContextValue>(
    () => ({ ...state, restore, signIn, logout, markExpired }),
    [state, restore, signIn, logout, markExpired],
  );
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionContextValue {
  const value = useContext(SessionContext);
  if (value === null) throw new Error("useSession must be used inside SessionProvider");
  return value;
}
