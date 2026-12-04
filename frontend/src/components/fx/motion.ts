import { useReducedMotion } from "../terminal/useReducedMotion";

/**
 * True when the visitor asks for reduced motion. Same source as the shell's
 * `useReducedMotion` (one `matchMedia` subscription), re-exported under the
 * name the fx primitives use.
 */
export const usePrefersReducedMotion = useReducedMotion;

/** Upper bound for any boot or reveal sequence, in milliseconds. */
export const MAX_SEQUENCE_MS = 1500;
