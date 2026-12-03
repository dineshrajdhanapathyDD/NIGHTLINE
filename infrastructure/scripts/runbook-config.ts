// Shared helpers for the runbook scripts (preflight.ts, readback.ts).
//
// Configuration is resolved with the same loader as the CDK app
// (lib/config.ts), from `-c key=value` arguments and the environment
// (TARGET_ACCOUNT_ID, TARGET_REGION, NIGHTLINE_ENV, FRONTEND_ORIGIN, ...).
// Nothing here prints secret values, credentials, or session tokens.

import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts";
import { ConfigError, type NightlineConfig, loadConfig } from "../lib/config.js";

export const EXIT = { ok: 0, mismatch: 1, config: 2, identity: 3, unverified: 4 } as const;

export interface ParsedArgs {
  readonly context: Record<string, string>;
  readonly help: boolean;
}

/** Accepts `-c key=value`, `--context key=value`, and `--context=key=value`, like the CDK CLI. */
export function parseArgs(argv: readonly string[]): ParsedArgs {
  const context: Record<string, string> = {};
  let help = false;
  const addPair = (pair: string | undefined): void => {
    const eq = pair?.indexOf("=") ?? -1;
    if (pair === undefined || eq <= 0) throw new ConfigError(`expected key=value after -c, got "${pair ?? ""}"`);
    context[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") help = true;
    else if (arg === "-c" || arg === "--context") addPair(argv[++i]);
    else if (arg.startsWith("--context=")) addPair(arg.slice("--context=".length));
    else throw new ConfigError(`unknown argument "${arg}"`);
  }
  return { context, help };
}

export function resolveConfig(args: ParsedArgs, env: NodeJS.ProcessEnv = process.env): NightlineConfig {
  return loadConfig((key) => args.context[key], env);
}

/** Optional context value (for keys that lib/config.ts does not own, such as amplifyBranch). */
export function optionalContext(args: ParsedArgs, key: string): string | undefined {
  const value = args.context[key];
  return value !== undefined && value !== "" ? value : undefined;
}

export interface IdentityCheck {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly lines: string[];
}

/**
 * Compare the caller's account (sts:GetCallerIdentity) with the configured
 * account, and the SDK's resolved Region (AWS_REGION / AWS_DEFAULT_REGION /
 * profile) with the configured Region. The STS call is read-only and needs
 * no IAM permission. The caller ARN is printed; credentials are never printed.
 */
export async function checkIdentity(config: NightlineConfig): Promise<IdentityCheck> {
  const lines: string[] = [];
  let ambientRegion: string | undefined;
  const probe = new STSClient({});
  try {
    ambientRegion = await probe.config.region();
  } catch {
    ambientRegion = undefined;
  } finally {
    probe.destroy();
  }
  if (!ambientRegion) {
    lines.push(`FAIL region: no Region resolved from AWS_REGION, AWS_DEFAULT_REGION, or the profile; `
      + `set AWS_REGION=${config.region} for this shell`);
    return { ok: false, exitCode: EXIT.config, lines };
  }

  const sts = new STSClient({ region: config.region });
  let account: string | undefined;
  let arn: string | undefined;
  try {
    const identity = await sts.send(new GetCallerIdentityCommand({}));
    account = identity.Account;
    arn = identity.Arn;
  } catch (err) {
    const name = err instanceof Error ? err.name : "UnknownError";
    lines.push(`FAIL identity: sts:GetCallerIdentity failed (${name}); refresh credentials and retry`);
    return { ok: false, exitCode: EXIT.identity, lines };
  } finally {
    sts.destroy();
  }

  let ok = true;
  lines.push(`caller: ${arn ?? "(unknown ARN)"}`);
  if (account === config.account) {
    lines.push(`ok   account: caller account ${account} equals targetAccount`);
  } else {
    ok = false;
    lines.push(`FAIL account: caller account ${account ?? "(unknown)"} does not equal targetAccount ${config.account}`);
  }
  if (ambientRegion === config.region) {
    lines.push(`ok   region: resolved Region ${ambientRegion} equals targetRegion`);
  } else {
    ok = false;
    lines.push(`FAIL region: resolved Region ${ambientRegion} does not equal targetRegion ${config.region}`);
  }
  return { ok, exitCode: ok ? EXIT.ok : EXIT.mismatch, lines };
}

/** Print a ConfigError (or any error) without stack traces or environment dumps. */
export function reportFatal(err: unknown): number {
  if (err instanceof ConfigError) {
    console.error(err.message);
    return EXIT.config;
  }
  console.error(`unexpected error: ${err instanceof Error ? err.name : "UnknownError"}`);
  return EXIT.identity;
}
