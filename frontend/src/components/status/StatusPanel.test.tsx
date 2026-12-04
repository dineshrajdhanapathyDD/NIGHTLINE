// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import fc from "fast-check";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../../app/config";
import { buildRoutes } from "../../app/routes";
import type { ApiClient } from "../../lib/api/client";
import type { SystemStatus } from "../../lib/api/schemas";
import { FeatureProvider } from "../../lib/state/feature";
import { SessionProvider } from "../../lib/state/session";
import { TerminalProvider } from "../../lib/state/terminal";
import { LOCAL_CONFIG, localClient, serverError } from "../community/testing";
import { formatUtcTimestamp } from "../community/Timestamp";
import { aiLabel, backendLabel, countText, LOCAL_LABEL, StatusPanel, UNAVAILABLE } from "./StatusPanel";

afterEach(cleanup);

const API_CONFIG: AppConfig = { ...LOCAL_CONFIG, localMode: false, apiBaseUrl: "/api", statusEnabled: true };

const VERIFIED: SystemStatus = {
  bbsName: "NIGHTLINE",
  sessionHandle: "Owl",
  counts: { boards: 5, threads: 12, messages: 40 },
  ai: { status: "live", checkedAt: "2026-12-01T09:00:00.000Z" },
  backend: { status: "online" },
  serverTime: "2026-12-02T10:25:30.123Z",
  version: "1.2.0",
  observedAt: "2026-12-02T10:25:30.100Z",
  unavailable: [],
};

const DEGRADED: SystemStatus = {
  ...VERIFIED,
  sessionHandle: null,
  counts: { boards: null, threads: null, messages: null },
  ai: { status: "unavailable", checkedAt: null },
  backend: { status: "degraded" },
  version: null,
  unavailable: ["counts.boards", "counts.threads", "counts.messages", "ai", "version"],
};

function withStatus(getSystemStatus: ApiClient["getSystemStatus"]): ApiClient {
  return { ...localClient(), getSystemStatus };
}

function renderPanel(client: ApiClient, config: AppConfig = API_CONFIG) {
  const router = createMemoryRouter([{ path: "/status", element: <StatusPanel /> }, { path: "*", element: <p>Other</p> }], {
    initialEntries: ["/status"],
  });
  render(
    <FeatureProvider config={config} client={client}>
      <RouterProvider router={router} />
    </FeatureProvider>,
  );
  return userEvent.setup();
}

const text = (id: string) => screen.getByTestId(id).textContent;

describe("status labels", () => {
  it("maps AI states and never reports an unknown state as healthy", () => {
    expect(aiLabel(VERIFIED)).toBe("LIVE");
    expect(aiLabel({ ...VERIFIED, ai: { status: "fallback", checkedAt: null } })).toBe("FALLBACK");
    expect(aiLabel({ ...VERIFIED, ai: { status: "unavailable", checkedAt: null } })).toBe(UNAVAILABLE);
    expect(aiLabel({ ...VERIFIED, ai: { status: "unverified", checkedAt: null } })).toBe(UNAVAILABLE);
    expect(aiLabel({ ...VERIFIED, unavailable: ["ai"] })).toBe(UNAVAILABLE);
  });

  it("shows BACKEND ONLINE only for a successful online response", () => {
    expect(backendLabel(VERIFIED, true, false)).toBe("BACKEND ONLINE");
    expect(backendLabel(VERIFIED, false, false)).toBe(UNAVAILABLE);
    expect(backendLabel(DEGRADED, true, false)).toBe(UNAVAILABLE);
    expect(backendLabel(VERIFIED, true, true)).toBe(LOCAL_LABEL);
  });

  it("renders a null or unavailable count as UNAVAILABLE, never 0", () => {
    // Feature: nightline, Property 16: Counters and status remain honest under reconciliation and failure
    // **Validates: Requirements 13.3**
    const count = fc.option(fc.nat({ max: 1_000_000 }), { nil: null });
    fc.assert(
      fc.property(count, fc.boolean(), (value, listed) => {
        const status: SystemStatus = {
          ...VERIFIED,
          counts: { ...VERIFIED.counts, threads: value },
          unavailable: listed ? ["counts.threads"] : [],
        };
        const shown = countText(status, "threads");
        if (value === null || listed) expect(shown).toBe(UNAVAILABLE);
        else expect(shown).toBe(String(value));
      }),
      { numRuns: 100 },
    );
  });
});

const indicator = (id: string) => screen.getByTestId(`${id}-row`).getAttribute("data-indicator");

describe("status row indicators", () => {
  it("shows [ OK ] only for verified values from a successful response", async () => {
    renderPanel(withStatus(() => Promise.resolve(VERIFIED)));
    await screen.findByText("BACKEND ONLINE");
    for (const id of ["status-bbs", "status-session", "status-boards", "status-ai", "status-backend", "status-version"]) {
      expect(indicator(id)).toBe("ok");
    }
    expect(screen.getByTestId("status-backend-row").textContent).toContain("[ OK ]");
  });

  it("marks UNAVAILABLE metrics as WARN and a degraded backend as WARN, never OK", async () => {
    renderPanel(withStatus(() => Promise.resolve(DEGRADED)));
    await screen.findByTestId("status-unavailable");
    for (const id of ["status-boards", "status-threads", "status-messages", "status-ai", "status-version", "status-backend"]) {
      expect(indicator(id)).toBe("warn");
    }
    expect(indicator("status-session")).toBe("info");
  });

  it("marks the backend FAIL and stale values WARN after a failed refresh", async () => {
    const getSystemStatus = vi
      .fn<ApiClient["getSystemStatus"]>()
      .mockResolvedValueOnce(VERIFIED)
      .mockRejectedValueOnce(serverError());
    const user = renderPanel(withStatus(getSystemStatus));
    await screen.findByText("BACKEND ONLINE");
    await user.click(screen.getByRole("button", { name: "Refresh status" }));
    await screen.findByTestId("status-stale");
    expect(indicator("status-backend")).toBe("fail");
    expect(screen.getByTestId("status-backend-row").textContent).toContain("[FAIL]");
    expect(indicator("status-threads")).toBe("warn");
  });

  it("uses INFO instead of OK for Local_Mode sample data", async () => {
    renderPanel(localClient(), { ...LOCAL_CONFIG, statusEnabled: true });
    await screen.findByTestId("status-boards");
    expect(indicator("status-boards")).toBe("info");
    expect(indicator("status-backend")).toBe("info");
    expect(indicator("status-ai")).toBe("warn");
    expect(screen.queryAllByText("[ OK ]")).toHaveLength(0);
  });
});

describe("StatusPanel", () => {
  it("shows every verified value with BACKEND ONLINE after a successful response", async () => {
    renderPanel(withStatus(() => Promise.resolve(VERIFIED)));
    expect(screen.getByRole("status").textContent).toContain("Loading status...");
    expect(await screen.findByText("BACKEND ONLINE")).toBeTruthy();
    expect(text("status-bbs")).toBe("NIGHTLINE");
    expect(text("status-session")).toBe("Owl");
    expect(text("status-boards")).toBe("5");
    expect(text("status-threads")).toBe("12");
    expect(text("status-messages")).toBe("40");
    expect(text("status-ai")).toBe("LIVE");
    expect(text("status-version")).toBe("1.2.0");
    expect(text("status-server-time")).toBe(formatUtcTimestamp(VERIFIED.serverTime));
    expect(text("status-observed")).toBe(formatUtcTimestamp(VERIFIED.observedAt));
    expect(screen.getByTestId("status-unavailable-none")).toBeTruthy();
    expect(screen.queryByTestId("status-local")).toBeNull();
  });

  it("shows UNAVAILABLE for null metrics, Guest without a session, and lists unavailable metrics", async () => {
    renderPanel(withStatus(() => Promise.resolve(DEGRADED)));
    await screen.findByTestId("status-unavailable");
    expect(text("status-session")).toBe("Guest");
    for (const id of ["status-boards", "status-threads", "status-messages", "status-ai", "status-backend", "status-version"]) {
      expect(text(id)).toBe(UNAVAILABLE);
    }
    expect(screen.queryByText("BACKEND ONLINE")).toBeNull();
    const list = screen.getByRole("list", { name: "Unverified metrics" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(DEGRADED.unavailable.length);
  });

  it("shows a Safe_Error with retry when the first load fails, and never BACKEND ONLINE", async () => {
    const getSystemStatus = vi
      .fn<ApiClient["getSystemStatus"]>()
      .mockRejectedValueOnce(serverError())
      .mockResolvedValue(VERIFIED);
    const user = renderPanel(withStatus(getSystemStatus));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Request ID: req-test-0001");
    expect(screen.queryByText("BACKEND ONLINE")).toBeNull();
    await user.click(within(alert).getByRole("button", { name: "Retry loading status" }));
    expect(await screen.findByText("BACKEND ONLINE")).toBeTruthy();
    expect(getSystemStatus).toHaveBeenCalledTimes(2);
  });

  it("keeps the last good data on a failed refresh, labeled with its observation time", async () => {
    const getSystemStatus = vi
      .fn<ApiClient["getSystemStatus"]>()
      .mockResolvedValueOnce(VERIFIED)
      .mockRejectedValueOnce(serverError())
      .mockResolvedValueOnce({ ...VERIFIED, observedAt: "2026-12-02T10:30:00.000Z" });
    const user = renderPanel(withStatus(getSystemStatus));
    await screen.findByText("BACKEND ONLINE");

    await user.click(screen.getByRole("button", { name: "Refresh status" }));
    const stale = await screen.findByTestId("status-stale");
    expect(stale.textContent).toContain("Refresh failed");
    expect(stale.textContent).toContain(formatUtcTimestamp(VERIFIED.observedAt));
    expect(text("status-threads")).toBe("12");
    expect(text("status-backend")).toBe(UNAVAILABLE);

    await user.click(screen.getByRole("button", { name: "Refresh status" }));
    expect(await screen.findByText("BACKEND ONLINE")).toBeTruthy();
    expect(screen.queryByTestId("status-stale")).toBeNull();
    expect(text("status-observed")).toBe(formatUtcTimestamp("2026-12-02T10:30:00.000Z"));
  });

  it("labels Local_Mode data as LOCAL MODE - SAMPLE DATA and never shows BACKEND ONLINE", async () => {
    renderPanel(localClient(), { ...LOCAL_CONFIG, statusEnabled: true });
    expect(text("status-local")).toBe(LOCAL_LABEL);
    await screen.findByTestId("status-boards");
    expect(text("status-local")).toBe(LOCAL_LABEL);
    expect(text("status-backend")).toBe(LOCAL_LABEL);
    expect(text("status-ai")).toBe("FALLBACK");
    expect(text("status-boards")).toBe("5");
    expect(screen.queryByText("BACKEND ONLINE")).toBeNull();
  });

  it("is registered at /status only when the status flag is on", async () => {
    const mount = (config: AppConfig) => {
      const router = createMemoryRouter(buildRoutes(config), { initialEntries: ["/status"] });
      render(
        <FeatureProvider config={config} client={localClient()}>
          <SessionProvider>
            <TerminalProvider storage={{ getItem: () => null, setItem: () => {} }}>
              <RouterProvider router={router} />
            </TerminalProvider>
          </SessionProvider>
        </FeatureProvider>,
      );
    };
    mount({ ...LOCAL_CONFIG, statusEnabled: true });
    expect(await screen.findByTestId("status-boards")).toBeTruthy();
    cleanup();
    mount(LOCAL_CONFIG);
    expect(screen.queryByRole("heading", { name: "System Status" })).toBeNull();
  });
});
