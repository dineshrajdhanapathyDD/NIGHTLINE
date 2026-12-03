/**
 * FeatureContext (design 13.2): validated public flags plus the data client the
 * UI should use. AWS mode gets the HTTP client; Local_Mode gets the local
 * adapter behind the same `ApiClient` interface, so screens never branch.
 */

import { createContext, useContext, useState, type ReactNode } from "react";
import type { AppConfig } from "../../app/config";
import { createApiClientFromConfig, type ApiClient } from "../api/client";
import type { Role } from "../api/schemas";
import { createLocalApiClient } from "../local/client";
import { createMemoryStorage, type LocalStorageLike } from "../local/repository";
import type { CommandName } from "../commands/model";

export type ClientMode = "api" | "local";

export interface FeatureState {
  readonly config: AppConfig;
  readonly client: ApiClient;
  readonly mode: ClientMode;
}

const FeatureContext = createContext<FeatureState | null>(null);

/** Browser `localStorage` when usable, otherwise an in-memory fallback. */
export function browserStorage(): LocalStorageLike {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      const probe = "nightline:probe";
      window.localStorage.setItem(probe, "1");
      window.localStorage.removeItem(probe);
      return window.localStorage;
    }
  } catch {
    // Storage blocked (private mode, policy). Fall through to memory.
  }
  return createMemoryStorage();
}

/** Chooses the HTTP client in AWS mode and the local adapter in Local_Mode. */
export function createClientForConfig(config: AppConfig): { client: ApiClient; mode: ClientMode } {
  const api = createApiClientFromConfig(config);
  if (api !== null) return { client: api, mode: "api" };
  return {
    client: createLocalApiClient({ storage: browserStorage(), moderationEnabled: config.moderationEnabled }),
    mode: "local",
  };
}

export interface FeatureProviderProps {
  readonly config: AppConfig;
  /** Optional injected client (tests). Defaults to the client chosen from config. */
  readonly client?: ApiClient;
  readonly children: ReactNode;
}

export function FeatureProvider({ config, client, children }: FeatureProviderProps) {
  const [value] = useState<FeatureState>(() => {
    if (client) return { config, client, mode: config.localMode ? "local" : "api" };
    return { config, ...createClientForConfig(config) };
  });
  return <FeatureContext.Provider value={value}>{children}</FeatureContext.Provider>;
}

export function useFeatures(): FeatureState {
  const value = useContext(FeatureContext);
  if (value === null) throw new Error("useFeatures must be used inside FeatureProvider");
  return value;
}

export interface NavItem {
  readonly to: string;
  readonly label: string;
}

/**
 * Persistent navigation for every enabled feature (Requirement 3.7). P1/P2
 * entries appear only when their flag is on; moderation also requires a
 * moderator session. The server still authorizes every P1 operation.
 */
export function navigationItems(config: AppConfig, role: Role | null): NavItem[] {
  const items: NavItem[] = [
    { to: "/", label: "Connect" },
    { to: "/terminal", label: "Terminal" },
    { to: "/boards", label: "Boards" },
    { to: "/search", label: "Search" },
    { to: "/sysop", label: "Sysop" },
    { to: "/profile", label: "Profile" },
  ];
  if (config.statusEnabled) items.push({ to: "/status", label: "Status" });
  if (config.gameEnabled) items.push({ to: "/game", label: "Game" });
  if (config.moderationEnabled && role === "moderator") items.push({ to: "/moderation", label: "Moderation" });
  if (config.fileLibraryEnabled) items.push({ to: "/library", label: "Library" });
  return items;
}

/** Whether a priority-gated command is enabled on this deployment. */
export function isCommandEnabled(config: AppConfig, name: CommandName): boolean {
  if (name === "STATUS") return config.statusEnabled;
  if (name === "GAME") return config.gameEnabled;
  return true;
}
