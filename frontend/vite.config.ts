import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { searchForWorkspaceRoot } from "vite";
import { defineConfig } from "vitest/config";

// Local_Mode imports the shared fixtures in ../sample-data at build time.
const sampleDataDir = fileURLToPath(new URL("../sample-data", import.meta.url));

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    fs: {
      allow: [searchForWorkspaceRoot(process.cwd()), sampleDataDir],
    },
  },
  test: {
    // Single-run is enforced by the `test:unit:ci` script (`vitest run`).
    watch: false,
    environment: "node",
    include: ["src/**/*.test.{ts,tsx}"],
  },
});
