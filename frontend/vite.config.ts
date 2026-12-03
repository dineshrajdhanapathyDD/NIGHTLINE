import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { loadEnv, searchForWorkspaceRoot, type Plugin } from "vite";
import { defineConfig } from "vitest/config";

// Local_Mode imports the shared fixtures in ../sample-data at build time.
const sampleDataDir = fileURLToPath(new URL("../sample-data", import.meta.url));
const libraryScript = join(sampleDataDir, "library", "manifest.mjs");
// Dev-server copy lives outside `public/` so a later flag-off build never ships it.
const devLibraryDir = fileURLToPath(new URL("./node_modules/.cache/nightline-library", import.meta.url));
const LIBRARY_PATH = /^\/library\/([a-z0-9]+(?:-[a-z0-9]+)*\.txt|manifest\.json)$/;

/** Checks the manifest and copies its allowlisted files with `manifest.mjs --copy` (fails on any problem). */
function copyLibrary(target: string): void {
  execFileSync(process.execPath, [libraryScript, "--copy", target], { stdio: "inherit" });
}

/**
 * P2 file library (Requirements 12.2, 12.5). Added only when
 * VITE_FILE_LIBRARY_ENABLED is true: `vite build` copies the files to
 * `<outDir>/library` (so `vite preview` serves them), and `vite dev` serves a
 * checked copy at the same `/library/...` paths.
 */
function fileLibrary(): Plugin {
  let outDir = "";
  return {
    name: "nightline-file-library",
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    writeBundle() {
      copyLibrary(join(outDir, "library"));
    },
    configureServer(server) {
      copyLibrary(devLibraryDir);
      server.middlewares.use((req, res, next) => {
        const match = LIBRARY_PATH.exec((req.url ?? "").split("?")[0] ?? "");
        const file = match?.[1] === undefined ? undefined : join(devLibraryDir, match[1]);
        if (file === undefined || !existsSync(file)) {
          next();
          return;
        }
        res.setHeader("Content-Type", file.endsWith(".json") ? "application/json" : "text/plain; charset=utf-8");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cache-Control", "no-store");
        res.end(readFileSync(file));
      });
    },
  };
}

const TRUE_VALUES = new Set(["true", "1", "yes", "on"]);

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "VITE_");
  const libraryEnabled =
    !process.env.VITEST && TRUE_VALUES.has((env.VITE_FILE_LIBRARY_ENABLED ?? "").trim().toLowerCase());

  return {
    plugins: [react(), tailwindcss(), ...(libraryEnabled ? [fileLibrary()] : [])],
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
  };
});
