/**
 * Validated public build configuration (design 2.3, 13.1; Requirements 15.2).
 *
 * Only public, non-secret `VITE_*` values are read here. Invalid values produce
 * a list of readable errors instead of a partially working application.
 */

export interface AppConfig {
  /** Public API base URL without a trailing slash, or null in Local_Mode. */
  readonly apiBaseUrl: string | null;
  readonly localMode: boolean;
  readonly moderationEnabled: boolean;
  readonly statusEnabled: boolean;
  readonly gameEnabled: boolean;
  readonly fileLibraryEnabled: boolean;
  /**
   * Shows the demo entry form on `/enter`. Display only: the server decides
   * whether demo access exists and enforces every check. Local_Mode always
   * refuses demo access.
   */
  readonly demoEnabled: boolean;
}

export type ConfigResult =
  | { readonly ok: true; readonly config: AppConfig }
  | { readonly ok: false; readonly errors: readonly string[] };

export type PublicEnv = Readonly<Record<string, unknown>>;

const TRUE_VALUES = new Set(["true", "1", "yes", "on"]);
const FALSE_VALUES = new Set(["false", "0", "no", "off"]);
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function readString(env: PublicEnv, key: string, errors: string[]): string | undefined {
  const raw = env[key];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "boolean") return String(raw);
  if (typeof raw !== "string") {
    errors.push(`${key} must be a string.`);
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

function readFlag(env: PublicEnv, key: string, errors: string[]): boolean | undefined {
  const value = readString(env, key, errors);
  if (value === undefined) return undefined;
  const normalized = value.toLowerCase();
  if (TRUE_VALUES.has(normalized)) return true;
  if (FALSE_VALUES.has(normalized)) return false;
  errors.push(`${key} must be "true" or "false".`);
  return undefined;
}

function readApiBaseUrl(env: PublicEnv, errors: string[]): string | null {
  const key = "VITE_API_BASE_URL";
  const value = readString(env, key, errors);
  if (value === undefined) return null;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    errors.push(`${key} must be an absolute URL.`);
    return null;
  }

  const isLocalHttp = url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !isLocalHttp) {
    errors.push(`${key} must use https (http is allowed only for localhost).`);
    return null;
  }
  if (url.username || url.password) {
    errors.push(`${key} must not contain credentials.`);
    return null;
  }
  if (url.search || url.hash) {
    errors.push(`${key} must not contain a query string or fragment.`);
    return null;
  }
  return url.href.replace(/\/+$/, "");
}

/** Pure parser for public configuration. Feature flags default to false. */
export function parseConfig(env: PublicEnv): ConfigResult {
  const errors: string[] = [];
  const apiBaseUrl = readApiBaseUrl(env, errors);
  const localFlag = readFlag(env, "VITE_LOCAL_MODE", errors);
  const moderationEnabled = readFlag(env, "VITE_MODERATION_ENABLED", errors) ?? false;
  const statusEnabled = readFlag(env, "VITE_STATUS_ENABLED", errors) ?? false;
  const gameEnabled = readFlag(env, "VITE_GAME_ENABLED", errors) ?? false;
  const fileLibraryEnabled = readFlag(env, "VITE_FILE_LIBRARY_ENABLED", errors) ?? false;
  const demoEnabled = readFlag(env, "VITE_DEMO_ENABLED", errors) ?? false;

  const apiUrlProvided = readString(env, "VITE_API_BASE_URL", []) !== undefined;
  if (localFlag === false && !apiUrlProvided) {
    errors.push("VITE_LOCAL_MODE=false requires VITE_API_BASE_URL.");
  }

  if (errors.length > 0) return { ok: false, errors };

  const localMode = apiBaseUrl === null ? true : (localFlag ?? false);
  return {
    ok: true,
    config: {
      apiBaseUrl: localMode ? null : apiBaseUrl,
      localMode,
      moderationEnabled,
      statusEnabled,
      gameEnabled,
      fileLibraryEnabled,
      demoEnabled,
    },
  };
}
