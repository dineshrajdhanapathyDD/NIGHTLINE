/**
 * Confirmation-protected Local_Mode reset (design 12.3, 13.6; Requirement 15.4).
 *
 * Reset removes only the versioned local namespace. It never touches other
 * storage keys, seed fixtures, or AWS data, and it does nothing unless the
 * caller passes the exact confirmation token, which the UI should obtain from
 * an explicit confirmation dialog.
 */

import { LOCAL_NAMESPACE, type LocalStorageLike } from "./repository";

export const RESET_CONFIRMATION = "RESET LOCAL DATA";

export type ResetResult =
  | { readonly reset: true; readonly namespace: typeof LOCAL_NAMESPACE }
  | { readonly reset: false; readonly reason: "CONFIRMATION_REQUIRED" | "STORAGE_UNAVAILABLE" };

export function resetLocalData(storage: LocalStorageLike, confirmation: string): ResetResult {
  if (confirmation !== RESET_CONFIRMATION) return { reset: false, reason: "CONFIRMATION_REQUIRED" };
  try {
    storage.removeItem(LOCAL_NAMESPACE);
  } catch {
    return { reset: false, reason: "STORAGE_UNAVAILABLE" };
  }
  return { reset: true, namespace: LOCAL_NAMESPACE };
}
