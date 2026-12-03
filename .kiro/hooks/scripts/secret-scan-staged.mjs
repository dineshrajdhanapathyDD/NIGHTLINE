// PreToolUse guard for shell tool calls: when the command runs `git commit` or
// `git push`, scan the staged (index) version of every staged file for
// credentials before the command runs. Kiro cannot hook git itself, so this
// runs on the agent's shell tool call instead. Kiro sends the event on stdin:
//   { "hook_event_name": "PreToolUse", "cwd": "...", "session_id": "...",
//     "tool_name": "execute_pwsh", "tool_input": { "command": "...", ... } }
// Exit 2 blocks the tool call (stderr is shown to the agent). Exit 0 lets it run.
// Findings print file:line and a masked label only, never the matched value.
// Fails open (exit 0 with a note) when git is missing or the payload is unknown.
// No dependencies, no file writes, no network. Three git processes at most.
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_BYTES = 1024 * 1024;
const GIT_COMMIT_OR_PUSH = /\bgit\b[^;&|\r\n]*?\s(commit|push)\b/i;

/** Test files may hold fake 12-digit account IDs (for example 111111111111). */
export function isTestPath(path) {
  const p = path.replace(/\\/g, "/").toLowerCase();
  return /(^|\/)(tests?|e2e|__tests__|fixtures?)\//.test(p)
    || /(^|\/)(test_[^/]*\.py|[^/]*_test\.py|conftest\.py)$/.test(p)
    || /\.(test|spec)\.[cm]?[jt]sx?$/.test(p);
}

// Documented placeholder account IDs (all one digit repeated, or the AWS docs example).
const PLACEHOLDER_ACCOUNT = /^(\d)\1{11}$|^123456789012$/;
// Placeholder secret values: template or variable references, not literals.
const PLACEHOLDER_SECRET = /^(testing|<[^>]*>|\$\{?[A-Za-z_][\w.]*\}?|\{\{.*\}\})$/;

const RULES = [
  { label: "AWS access key ID", re: /(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])/g },
  { label: "private key header", re: /-{5}BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-{5}/g },
  {
    label: "aws_secret_access_key literal",
    // A quoted literal, or an unquoted INI/env-style token made only of key
    // characters (so code such as os.environ["..."] is not a finding).
    re: /aws_secret_access_key["']?\s*[:=]\s*(?:["']([^"'\r\n]*)["']|([A-Za-z0-9/+=]+)(?=\s|$))/gi,
    allow: (m) => PLACEHOLDER_SECRET.test(m[1] ?? m[2] ?? ""),
  },
  {
    label: "12-digit AWS account ID",
    re: /(?<![A-Za-z0-9_.\-])\d{12}(?![A-Za-z0-9_])/g,
    skipTests: true,
    allow: (m) => PLACEHOLDER_ACCOUNT.test(m[0]),
  },
];

/** Findings for one file's text: [{ line, label }]. Never returns matched values. */
export function scanText(path, text) {
  const out = [];
  const test = isTestPath(path);
  const lineStarts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lineStarts.push(i + 1);
  const lineOf = (index) => {
    let lo = 0, hi = lineStarts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (lineStarts[mid] <= index) lo = mid; else hi = mid - 1; }
    return lo + 1;
  };
  for (const rule of RULES) {
    if (rule.skipTests && test) continue;
    rule.re.lastIndex = 0;
    for (const m of text.matchAll(rule.re)) {
      if (rule.allow?.(m)) continue;
      out.push({ line: lineOf(m.index ?? 0), label: rule.label });
    }
  }
  return out.sort((a, b) => a.line - b.line);
}

function git(cwd, args, input) {
  return spawnSync("git", args, { cwd, input, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
}

/** Reads staged blobs with one `git cat-file --batch`. Returns [{ path, text }]. */
function stagedFiles(cwd) {
  const names = git(cwd, ["diff", "--cached", "--name-only", "-z", "--diff-filter=ACMR"]);
  if (names.error || names.status !== 0) return { error: names.error?.message ?? String(names.stderr).trim() };
  const paths = String(names.stdout).split("\0").filter(Boolean);
  if (paths.length === 0) return { files: [] };
  const stage = git(cwd, ["ls-files", "-s", "-z", "--", ...paths]);
  if (stage.error || stage.status !== 0) return { error: stage.error?.message ?? String(stage.stderr).trim() };
  const entries = String(stage.stdout).split("\0").filter(Boolean).map((e) => {
    const [meta, path] = e.split("\t");
    return { sha: meta.split(" ")[1], path };
  });
  const batch = git(cwd, ["cat-file", "--batch"], entries.map((e) => e.sha).join("\n") + "\n");
  if (batch.error || batch.status !== 0) return { error: batch.error?.message ?? String(batch.stderr).trim() };
  const buf = batch.stdout;
  const files = [];
  let pos = 0;
  for (const entry of entries) {
    const nl = buf.indexOf(10, pos);
    if (nl < 0) break;
    const header = buf.subarray(pos, nl).toString("utf8").split(" ");
    const size = Number(header[2]);
    const body = buf.subarray(nl + 1, nl + 1 + size);
    pos = nl + 1 + size + 1;
    if (header[1] !== "blob" || size > MAX_BYTES || body.includes(0)) continue;
    files.push({ path: entry.path, text: body.toString("utf8") });
  }
  return { files };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  let event;
  try {
    event = JSON.parse(await readStdin());
  } catch {
    process.stdout.write("secret-scan-staged: hook payload was not JSON; staged-file scan skipped.\n");
    return 0;
  }
  const input = event?.tool_input ?? {};
  const command = typeof input.command === "string" ? input.command : "";
  if (!GIT_COMMIT_OR_PUSH.test(command)) return 0;
  // The shell tool's own cwd argument (if any) wins over the session cwd.
  const base = typeof event?.cwd === "string" && event.cwd ? event.cwd : process.cwd();
  const cwd = resolve(base, typeof input.cwd === "string" && input.cwd ? input.cwd : ".");

  const staged = stagedFiles(cwd);
  if (staged.error !== undefined) {
    const reason = staged.error.split(/\r?\n/)[0].slice(0, 160);
    process.stdout.write(`secret-scan-staged: git unavailable or not a repository (${reason}); staged-file scan skipped.\n`);
    return 0;
  }
  const findings = [];
  for (const f of staged.files) for (const hit of scanText(f.path, f.text)) findings.push(`${f.path}:${hit.line}: ${hit.label} (value masked)`);
  if (findings.length === 0) return 0;
  process.stderr.write(
    `Blocked git commit/push: ${findings.length} possible secret(s) in staged files.\n`
    + findings.map((l) => `  ${l}\n`).join("")
    + "Remove the value (use Secrets Manager or SSM, or the test literal \"testing\"), restage, and retry.\n",
  );
  return 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exit(await main());
}
