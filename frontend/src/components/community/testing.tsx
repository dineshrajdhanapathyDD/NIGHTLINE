/** Test helpers for community components (not a test file itself). */
import { render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, RouterProvider, type RouteObject } from "react-router";
import type { AppConfig } from "../../app/config";
import type { ApiClient } from "../../lib/api/client";
import { ApiError } from "../../lib/api/errors";
import { createLocalApiClient } from "../../lib/local/client";
import { createMemoryStorage, loadSampleData, type SampleData } from "../../lib/local/repository";
import { FeatureProvider } from "../../lib/state/feature";
import { SessionProvider } from "../../lib/state/session";

export const LOCAL_CONFIG: AppConfig = {
  apiBaseUrl: null,
  localMode: true,
  moderationEnabled: false,
  statusEnabled: false,
  gameEnabled: false,
  fileLibraryEnabled: false,
  demoEnabled: false,
};

/** The real Local_Mode client seeded from `sample-data/` (or a filtered copy). */
export function localClient(sample?: SampleData, options: { readonly moderationEnabled?: boolean } = {}): ApiClient {
  return createLocalApiClient({ storage: createMemoryStorage(), sample, ...options });
}

export const MODERATION_CONFIG: AppConfig = { ...LOCAL_CONFIG, moderationEnabled: true };

export function sample(): SampleData {
  return loadSampleData();
}

export function serverError(): ApiError {
  return new ApiError({
    kind: "http",
    status: 503,
    code: "DEPENDENCY_UNAVAILABLE",
    message: "The board service is temporarily unavailable. Try again shortly.",
    requestId: "req-test-0001",
  });
}

export interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

export function renderRoutes(client: ApiClient, routes: RouteObject[], path: string) {
  const router = createMemoryRouter(
    [...routes, { path: "*", element: <p>Other route</p> }],
    { initialEntries: [path] },
  );
  render(
    <FeatureProvider config={LOCAL_CONFIG} client={client}>
      <RouterProvider router={router} />
    </FeatureProvider>,
  );
  return { router, user: userEvent.setup() };
}

/** Like `renderRoutes`, with a SessionProvider and an explicit config (P1 screens). */
export function renderWithSession(client: ApiClient, routes: RouteObject[], path: string, config: AppConfig) {
  const router = createMemoryRouter(
    [...routes, { path: "*", element: <p>Other route</p> }],
    { initialEntries: [path] },
  );
  render(
    <FeatureProvider config={config} client={client}>
      <SessionProvider>
        <RouterProvider router={router} />
      </SessionProvider>
    </FeatureProvider>,
  );
  return { router, user: userEvent.setup() };
}
