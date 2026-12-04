// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../../app/config";
import type { ApiClient } from "../../lib/api/client";
import { networkError } from "../../lib/api/errors";
import type { SystemStatus } from "../../lib/api/schemas";
import { createLocalApiClient } from "../../lib/local/client";
import { createMemoryStorage } from "../../lib/local/repository";
import { FeatureProvider } from "../../lib/state/feature";
import { bootLineDelay } from "../fx/BootSequence";
import { BOOT_TOTAL_MS, CONNECTION_LINES, ConnectionScreen, formatLocalTime, LOGO_COMPACT } from "./ConnectionScreen";

/** Visible modem-log lines, in order. */
function logLines(): (string | null)[] {
  const list = screen.getByRole("list", { name: "Connection log" });
  return within(list)
    .queryAllByRole("listitem")
    .map((li) => li.textContent);
}

const LOCAL: AppConfig = {
  apiBaseUrl: null,
  localMode: true,
  moderationEnabled: false,
  statusEnabled: false,
  gameEnabled: false,
  fileLibraryEnabled: false,
  demoEnabled: false,
};
const API: AppConfig = { ...LOCAL, apiBaseUrl: "https://bbs.example/api", localMode: false };

function localClient(): ApiClient {
  return createLocalApiClient({ storage: createMemoryStorage() });
}

/** A client whose status request is controlled by the test. */
function clientWithStatus(getSystemStatus: ApiClient["getSystemStatus"]): ApiClient {
  return { ...localClient(), getSystemStatus };
}

function stubReducedMotion(matches: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

function setup({ config = LOCAL, client = localClient(), now }: { config?: AppConfig; client?: ApiClient; now?: () => Date } = {}) {
  const router = createMemoryRouter(
    [
      { path: "/", element: <ConnectionScreen now={now} /> },
      { path: "/enter", element: <p>Guest entry</p> },
    ],
    { initialEntries: ["/"] },
  );
  render(
    <FeatureProvider config={config} client={client}>
      <RouterProvider router={router} />
    </FeatureProvider>,
  );
  return { router };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("ConnectionScreen", () => {
  it("renders the logo, an associated heading, and a named Enter BBS button", async () => {
    setup();
    const heading = screen.getByRole("heading", { level: 1, name: "NIGHTLINE BBS" });
    expect(screen.getByRole("region", { name: "NIGHTLINE BBS" }).contains(heading)).toBe(true);
    expect(screen.getByTestId("ascii-logo").getAttribute("aria-hidden")).toBe("true");
    // Compact variant for narrow screens: no line wider than 23 columns.
    expect(Math.max(...LOGO_COMPACT.split("\n").map((line) => line.length))).toBeLessThanOrEqual(23);
    expect(screen.getByTestId("ascii-logo").textContent).toContain(LOGO_COMPACT);
    expect(screen.getByRole("button", { name: "Enter BBS" })).toBeTruthy();
    expect(screen.getByText(/Local time:/)).toBeTruthy();
    await screen.findByText("BBS ONLINE");
  });

  it("opens entry immediately, before the connection sequence or status check finishes", async () => {
    const pending = new Promise<SystemStatus>(() => {});
    const { router } = setup({ client: clientWithStatus(() => pending) });
    expect(logLines()).toHaveLength(1);
    await userEvent.setup().click(screen.getByRole("button", { name: "Enter BBS" }));
    expect(router.state.location.pathname).toBe("/enter");
  });

  it("shows CHECKING STATUS while unverified, then BBS ONLINE on success", async () => {
    let resolve: (value: SystemStatus) => void = () => {};
    const local = localClient();
    const status = await local.getSystemStatus();
    setup({ client: clientWithStatus(() => new Promise((r) => (resolve = r))) });
    expect(screen.getByTestId("connection-status").textContent).toContain("CHECKING STATUS");
    expect(screen.queryByText("BBS ONLINE")).toBeNull();
    act(() => resolve(status));
    await screen.findByText("BBS ONLINE");
  });

  it("shows BBS UNAVAILABLE with Retry and a Local Mode action on failure, and retries", async () => {
    const local = localClient();
    const getSystemStatus = vi
      .fn<ApiClient["getSystemStatus"]>()
      .mockRejectedValueOnce(networkError())
      .mockImplementation(() => local.getSystemStatus());
    setup({ client: clientWithStatus(getSystemStatus) });
    await screen.findByText("BBS UNAVAILABLE");
    expect(screen.getByRole("button", { name: "Continue in Local Mode" })).toBeTruthy();
    await userEvent.setup().click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("BBS ONLINE");
    expect(getSystemStatus).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("omits the Local Mode action when Local_Mode is not enabled", async () => {
    setup({ config: API, client: clientWithStatus(() => Promise.reject(networkError())) });
    await screen.findByText("BBS UNAVAILABLE");
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Continue in Local Mode" })).toBeNull();
  });

  it("treats a status request that times out as unavailable", async () => {
    vi.useFakeTimers();
    setup({ client: clientWithStatus(() => new Promise<SystemStatus>(() => {})) });
    expect(screen.getByText("CHECKING STATUS")).toBeTruthy();
    act(() => vi.advanceTimersByTime(8000));
    expect(screen.getByText("BBS UNAVAILABLE")).toBeTruthy();
  });

  it("updates the local clock every second", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 9, 31, 23, 59, 58));
    setup({ client: clientWithStatus(() => new Promise<SystemStatus>(() => {})) });
    const clock = screen.getByTestId("local-clock");
    expect(clock.textContent).toBe("23:59:58");
    act(() => vi.advanceTimersByTime(1000));
    expect(clock.textContent).toBe("23:59:59");
    act(() => vi.advanceTimersByTime(1000));
    expect(clock.textContent).toBe("00:00:00");
  });

  it("reveals the modem log within 1.5 s with motion, and all at once under reduced motion", async () => {
    vi.useFakeTimers();
    setup({ client: clientWithStatus(() => new Promise<SystemStatus>(() => {})) });
    const delay = bootLineDelay(CONNECTION_LINES.length, BOOT_TOTAL_MS);
    expect(delay * (CONNECTION_LINES.length - 1)).toBeLessThanOrEqual(1500);
    for (let i = 1; i < CONNECTION_LINES.length; i += 1) {
      expect(logLines()).toHaveLength(i);
      act(() => vi.advanceTimersByTime(delay));
    }
    expect(logLines()).toEqual(CONNECTION_LINES.map((line) => line.text));
    expect(screen.queryByRole("button", { name: "Skip connection log" })).toBeNull();
    cleanup();
    vi.useRealTimers();

    stubReducedMotion(true);
    setup({ client: clientWithStatus(() => new Promise<SystemStatus>(() => {})) });
    expect(logLines()).toEqual(CONNECTION_LINES.map((line) => line.text));
    expect(screen.queryByRole("button", { name: "Skip connection log" })).toBeNull();
    await waitFor(() => expect(screen.getByText("CHECKING STATUS")).toBeTruthy());
  });

  it("skips the modem log on request without affecting the status check", async () => {
    setup({ client: clientWithStatus(() => new Promise<SystemStatus>(() => {})) });
    expect(logLines()).toHaveLength(1);
    await userEvent.setup().click(screen.getByRole("button", { name: "Skip connection log" }));
    expect(logLines()).toHaveLength(CONNECTION_LINES.length);
    expect(screen.getByTestId("connection-status").textContent).toContain("CHECKING STATUS");
  });

  it("never claims the node is online in the modem log", () => {
    for (const line of CONNECTION_LINES) expect(line.text).not.toMatch(/ONLINE|ESTABLISHED|CONNECTED|CONNECT \d/);
  });

  it("shows an ASCII progress indicator only while the status check runs", async () => {
    let resolve: (value: SystemStatus) => void = () => {};
    const status = await localClient().getSystemStatus();
    setup({ client: clientWithStatus(() => new Promise((r) => (resolve = r))) });
    expect(screen.getByRole("progressbar", { name: "Checking BBS status" })).toBeTruthy();
    act(() => resolve(status));
    await screen.findByText("BBS ONLINE");
    expect(screen.queryByRole("progressbar")).toBeNull();
  });

  it("formats local time as HH:MM:SS", () => {
    expect(formatLocalTime(new Date(2026, 0, 2, 3, 4, 5))).toBe("03:04:05");
  });
});
