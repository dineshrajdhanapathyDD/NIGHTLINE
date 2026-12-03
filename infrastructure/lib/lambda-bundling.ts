// Lambda packaging for the NIGHTLINE handler groups (design 14.2).
//
// Synth and tests never need Docker or AWS credentials. Assets are prebuilt by
// `npm run build:lambda` (scripts/build-lambda-assets.mjs) into
// `infrastructure/build/lambda/<asset>/`, and this module only points
// `Code.fromAsset` at those directories. The build script:
//   * copies the backend packages to `<asset>/backend/` and `sample-data/` to
//     `<asset>/sample-data/` (maintenance only), so the backend's default
//     `SAMPLE_DATA_DIR` (two levels above repositories/) resolves inside the asset;
//   * writes one `entry_<group>.py` per handler group that puts `backend/` on
//     sys.path and re-exports the backend `handler`;
//   * installs the pinned, hash-verified runtime subset of
//     backend/requirements.lock for Linux x86_64 / CPython 3.13 with
//     `pip --only-binary=:all: --require-hashes --no-deps`.
// Community/session assets carry boto3 only; the sysop asset adds Strands.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Architecture, Code, Runtime } from "aws-cdk-lib/aws-lambda";
import { ConfigError } from "./config.js";

export const LAMBDA_RUNTIME = Runtime.PYTHON_3_13;
/** x86_64: not every binary wheel in the lock is verified for arm64 (design 14.2). */
export const LAMBDA_ARCHITECTURE = Architecture.X86_64;

export type AssetName = "core" | "sysop" | "maintenance";
/** Always-synthesized P0 groups. */
export type P0HandlerGroup = "session" | "community-read" | "community-write" | "sysop" | "maintenance";
/** P1 groups synthesized only when their feature flag is on. */
export type GatedHandlerGroup = "moderation";
export type HandlerGroup = P0HandlerGroup | GatedHandlerGroup;

/** Feature flags that decide which gated groups exist (subset of NightlineConfig). */
export interface HandlerGroupFlags {
  readonly moderationEnabled: boolean;
}

export interface HandlerGroupSpec {
  readonly asset: AssetName;
  /** Lambda handler string inside the asset. */
  readonly handler: string;
  /** Backend module that exposes `handler`. */
  readonly backendModule: string;
  /** Feature flag that must be true for the group to be synthesized; absent for P0. */
  readonly gate?: keyof HandlerGroupFlags;
}

/** Must match scripts/build-lambda-assets.mjs. Gated groups come last so P0 resource order is unchanged. */
export const HANDLER_GROUPS: Record<HandlerGroup, HandlerGroupSpec> = {
  "session": { asset: "core", handler: "entry_session.handler", backendModule: "handlers.session" },
  "community-read": { asset: "core", handler: "entry_community_read.handler", backendModule: "handlers.community_read" },
  "community-write": { asset: "core", handler: "entry_community_write.handler", backendModule: "handlers.community_write" },
  "sysop": { asset: "sysop", handler: "entry_sysop.handler", backendModule: "handlers.sysop" },
  "maintenance": { asset: "maintenance", handler: "entry_maintenance.handler", backendModule: "handlers.maintenance" },
  "moderation": {
    asset: "core", handler: "entry_moderation.handler", backendModule: "handlers.moderation", gate: "moderationEnabled",
  },
};

/** Handler groups to synthesize (and read back) for the given flags, in HANDLER_GROUPS order. */
export function enabledHandlerGroups(flags: HandlerGroupFlags): HandlerGroup[] {
  return (Object.keys(HANDLER_GROUPS) as HandlerGroup[]).filter((group) => {
    const gate = HANDLER_GROUPS[group].gate;
    return gate === undefined || flags[gate];
  });
}

/** Context key that overrides the asset root (tests point it at stub assets). */
export const ASSET_DIR_CONTEXT = "lambdaAssetDir";
export const ASSET_MANIFEST = "nightline-asset.json";

interface AssetManifest {
  readonly asset: string;
  readonly dependencies: boolean;
}

/** Walk up from this file (lib/ or dist/lib/) to the infrastructure package root. */
export function infrastructureRoot(start: string = __dirname): string {
  let dir = start;
  for (;;) {
    if (existsSync(join(dir, "cdk.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error("infrastructure root (cdk.json) not found");
    dir = parent;
  }
}

export function defaultAssetRoot(): string {
  return join(infrastructureRoot(), "build", "lambda");
}

/**
 * `Code` for one prebuilt asset. Fails synth with a clear message when the
 * asset is missing or was built without dependencies, so a source-only package
 * is never synthesized as if it were deployable.
 */
export function backendCode(assetRoot: string, asset: AssetName): Code {
  const dir = resolve(assetRoot, asset);
  const manifestPath = join(dir, ASSET_MANIFEST);
  if (!existsSync(manifestPath)) {
    throw new ConfigError(`Lambda asset "${asset}" not found at ${dir}: run "npm run build:lambda" first`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as AssetManifest;
  if (manifest.asset !== asset || manifest.dependencies !== true) {
    throw new ConfigError(`Lambda asset "${asset}" at ${dir} is incomplete: rebuild with "npm run build:lambda"`);
  }
  return Code.fromAsset(dir);
}
