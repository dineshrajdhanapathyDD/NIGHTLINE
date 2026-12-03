// Runs the backend pytest suite once from backend/ with HYPOTHESIS_PROFILE=dev.
// Used by Kiro hooks so the command works the same under cmd, Windows
// PowerShell 5.1 (no `&&`), and POSIX shells. Extra arguments are passed to
// pytest, for example test file paths relative to backend/.
// No dependencies. Does not touch AWS. Exit code is pytest's exit code.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const backend = join(root, "backend");
const python =
  process.platform === "win32"
    ? join(backend, ".venv", "Scripts", "python.exe")
    : join(backend, ".venv", "bin", "python");

if (!existsSync(python)) {
  process.stderr.write(
    `backend-pytest: virtual environment not found at ${python}. Create backend/.venv first.\n`,
  );
  process.exit(1);
}

const result = spawnSync(python, ["-m", "pytest", "-q", ...process.argv.slice(2)], {
  cwd: backend,
  stdio: ["ignore", "inherit", "inherit"],
  env: { ...process.env, HYPOTHESIS_PROFILE: process.env.HYPOTHESIS_PROFILE ?? "dev" },
});

if (result.error) {
  process.stderr.write(`backend-pytest: could not start pytest: ${result.error.message}\n`);
  process.exit(1);
}
// pytest exit 2 means "interrupted/usage error"; map it to 1 so it is always
// reported as a hook error and never read as a block decision.
const code = result.status ?? 1;
process.exit(code === 2 ? 1 : code);
