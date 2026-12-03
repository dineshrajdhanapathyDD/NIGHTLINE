// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, RouterProvider, type RouteObject } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../lib/api/client";
import { ApiError } from "../lib/api/errors";
import { createLocalApiClient } from "../lib/local/client";
import { createMemoryStorage } from "../lib/local/repository";
import { HANDLE_PATTERN } from "../lib/local/validation";
import { FeatureProvider } from "../lib/state/feature";
import { EXPIRED_NOTICE, SessionProvider } from "../lib/state/session";
import { TerminalProvider } from "../lib/state/terminal";
import type { AppConfig } from "./config";
import { EnterRoute, generateHandle } from "./EnterRoute";
import { buildRoutes } from "./routes";

const BASE: AppConfig = {
  apiBaseUrl: null,
  localMode: true,
  moderationEnabled: false,
  statusEnabled: false,
  gameEnabled: false,
  fileLibraryEnabled: false,
};

function localClient(): ApiClient {
  return createLocalApiClient({ storage: createMemoryStorage() });
}

function setup({ client = localClient(), routes }: { client?: ApiClient; routes?: RouteObject[] } = {}) {
  const router = createMemoryRouter(routes ?? buildRoutes(BASE), { initialEntries: ["/enter"] });
  render(
    <FeatureProvider config={BASE} client={client}>
      <SessionProvider>
        <TerminalProvider storage={{ getItem: () => null, setItem: () => {} }}>
          <RouterProvider router={router} />
        </TerminalProvider>
      </SessionProvider>
    </FeatureProvider>,
  );
  return { router, user: userEvent.setup() };
}

/** Standalone entry route; avoids the terminal shell for demo-form tests. */
function entryRoutes(demoEnabled: boolean): RouteObject[] {
  return [
    { path: "/enter", element: <EnterRoute demoEnabled={demoEnabled} /> },
    { path: "/boards", element: <p>Boards page</p> },
  ];
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("EnterRoute guest entry", () => {
  it("labels the handle field with format guidance", async () => {
    setup({ routes: entryRoutes(false) });
    const input = await screen.findByLabelText("Handle");
    const describedBy = input.getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(describedBy)?.textContent).toMatch(/3-20 characters/);
  });

  it("generates a valid handle and submits it as a guest session, then opens /boards", async () => {
    const client = localClient();
    const createSession = vi.spyOn(client, "createSession");
    const { router, user } = setup({ client });
    await user.click(await screen.findByRole("button", { name: "Generate handle" }));
    const input = screen.getByLabelText("Handle") as HTMLInputElement;
    expect(input.value).toMatch(HANDLE_PATTERN);
    await user.click(screen.getByRole("button", { name: "Enter as guest" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/boards"));
    expect(createSession).toHaveBeenCalledWith({ handle: input.value, accountType: "guest" });
    expect((await screen.findByTestId("session-identity")).textContent).toContain("[guest]");
  });

  it("shows field-level guidance for HANDLE_UNAVAILABLE", async () => {
    const client: ApiClient = {
      ...localClient(),
      createSession: () =>
        Promise.reject(
          new ApiError({
            kind: "http",
            status: 409,
            code: "HANDLE_UNAVAILABLE",
            message: "That handle is unavailable.",
            fields: { handle: "That handle is in use. Choose another handle." },
          }),
        ),
    };
    const { router, user } = setup({ client, routes: entryRoutes(false) });
    const input = await screen.findByLabelText("Handle");
    await user.type(input, "NightOwl");
    await user.click(screen.getByRole("button", { name: "Enter as guest" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("That handle is in use. Choose another handle.");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toContain(alert.id);
    expect(router.state.location.pathname).toBe("/enter");
  });

  it("rejects a malformed handle before sending it", async () => {
    const client = localClient();
    const createSession = vi.spyOn(client, "createSession");
    const { user } = setup({ client, routes: entryRoutes(false) });
    await user.type(await screen.findByLabelText("Handle"), "_x");
    await user.click(screen.getByRole("button", { name: "Enter as guest" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/Handle format/);
    expect(createSession).not.toHaveBeenCalled();
  });

  it("sends an already signed-in user to /boards", async () => {
    const client = localClient();
    await client.createSession({ handle: "NightOwl", accountType: "guest" });
    const { router } = setup({ client, routes: entryRoutes(false) });
    await waitFor(() => expect(router.state.location.pathname).toBe("/boards"));
  });

  it("explains an expired session on entry", async () => {
    const client: ApiClient = {
      ...localClient(),
      getCurrentSession: () =>
        Promise.resolve({ session: { handle: "NightOwl", role: "guest", expiresAt: "2000-01-01T00:00:00.000Z" } }),
    };
    setup({ client, routes: entryRoutes(false) });
    expect((await screen.findByTestId("session-notice")).textContent).toBe(EXPIRED_NOTICE);
  });

  it("generateHandle always matches the Handle format", () => {
    for (let i = 0; i < 200; i += 1) expect(generateHandle()).toMatch(HANDLE_PATTERN);
  });
});

describe("EnterRoute demo entry", () => {
  it("is hidden unless demo is enabled", async () => {
    setup();
    await screen.findByLabelText("Handle");
    expect(screen.queryByText("Demo account")).toBeNull();
    expect(screen.queryByLabelText(/Demo access credential/)).toBeNull();
  });

  it("masks the credential, keeps it out of storage, and clears it after submit", async () => {
    const setItem = vi.fn();
    vi.stubGlobal("localStorage", { getItem: () => null, setItem, removeItem: vi.fn() });
    const client: ApiClient = {
      ...localClient(),
      createSession: vi.fn<ApiClient["createSession"]>().mockRejectedValue(
        new ApiError({ kind: "http", status: 403, code: "DEMO_ACCESS_DENIED", message: "Demo access was not granted." }),
      ),
    };
    const { user } = setup({ client, routes: entryRoutes(true) });
    const credential = (await screen.findByLabelText(/Demo access credential/)) as HTMLInputElement;
    expect(credential.type).toBe("password");
    expect(credential.getAttribute("autocomplete")).toBe("off");

    await user.type(screen.getByLabelText("Demo handle"), "DemoSysop");
    await user.type(credential, "s3cret-value");
    await user.click(screen.getByRole("button", { name: "Enter demo account" }));

    expect((await screen.findByRole("alert")).textContent).toBe("Demo access was not granted.");
    expect(client.createSession).toHaveBeenCalledWith({
      handle: "DemoSysop",
      accountType: "demo",
      demoCredential: "s3cret-value",
    });
    expect(credential.value).toBe("");
    expect(setItem).not.toHaveBeenCalled();
    expect(document.body.innerHTML).not.toContain("s3cret-value");
  });
});
