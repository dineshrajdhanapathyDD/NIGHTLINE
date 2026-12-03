import { createBrowserRouter, RouterProvider } from "react-router";
import { parseConfig } from "./config";
import { buildRoutes } from "./routes";
import { FeatureProvider } from "../lib/state/feature";
import { SessionProvider } from "../lib/state/session";
import { TerminalProvider } from "../lib/state/terminal";

const configResult = parseConfig(import.meta.env);
const router = configResult.ok ? createBrowserRouter(buildRoutes(configResult.config)) : null;

export function App() {
  if (!configResult.ok || !router) {
    const errors = configResult.ok ? [] : configResult.errors;
    return (
      <main id="main" className="min-h-screen bg-bg p-4 font-mono text-text">
        <h1 className="text-2xl text-error">Configuration error</h1>
        <p className="mt-2">NIGHTLINE cannot start with the current public build configuration:</p>
        <ul className="mt-2 list-disc pl-6">
          {errors.map((error) => (
            <li key={error}>{error}</li>
          ))}
        </ul>
      </main>
    );
  }
  return (
    <FeatureProvider config={configResult.config}>
      <SessionProvider>
        <TerminalProvider>
          <RouterProvider router={router} />
        </TerminalProvider>
      </SessionProvider>
    </FeatureProvider>
  );
}
