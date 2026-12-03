import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ASSET_MANIFEST, HANDLER_GROUPS } from "../lib/lambda-bundling.js";

/**
 * Stub prebuilt assets so tests never run pip or Docker. Each directory has
 * the manifest the real build writes plus the entry modules it would generate.
 */
export function stubAssetRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "nightline-assets-"));
  for (const spec of Object.values(HANDLER_GROUPS)) {
    const dir = join(root, spec.asset);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ASSET_MANIFEST), JSON.stringify({ asset: spec.asset, dependencies: true }));
    writeFileSync(join(dir, `${spec.handler.split(".")[0]}.py`), `from ${spec.backendModule} import handler\n`);
  }
  return root;
}

export const ASSET_ROOT = stubAssetRoot();

export const CONTEXT = {
  targetAccount: "111111111111",
  targetRegion: "us-east-1",
  env: "dev",
  frontendOrigin: "https://example.com",
  lambdaAssetDir: ASSET_ROOT,
};
