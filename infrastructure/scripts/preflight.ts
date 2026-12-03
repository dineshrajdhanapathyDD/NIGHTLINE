// Deployment preflight (design 2.2; requirements 19.2, 19.7).
//
//   npm run preflight -- -c targetAccount=<id> -c targetRegion=<region> -c env=<env> -c frontendOrigin=<origin>
//
// Values may also come from TARGET_ACCOUNT_ID, TARGET_REGION, NIGHTLINE_ENV,
// and FRONTEND_ORIGIN; `-c` wins. The script validates the configuration with
// the CDK app's loader, then compares sts:GetCallerIdentity with the target
// account and the SDK's resolved Region with the target Region.
//
// Exit codes: 0 match, 1 account or Region mismatch, 2 missing or invalid
// configuration, 3 credential or STS failure. It makes one read-only call
// (sts:GetCallerIdentity) and prints no secrets.

import { EXIT, checkIdentity, parseArgs, reportFatal, resolveConfig } from "./runbook-config.js";

const USAGE = `usage: npm run preflight -- -c targetAccount=<12 digits> -c targetRegion=<region> \\
  -c env=<dev|staging|prod> -c frontendOrigin=<https origin> [other CDK context]`;

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return EXIT.ok;
  }
  const config = resolveConfig(args);
  console.log(`NIGHTLINE preflight: env=${config.env} targetAccount=${config.account} targetRegion=${config.region}`);
  console.log(`  dataRemovalPolicy=${config.dataRemovalPolicy} terminationProtection=${config.terminationProtection} `
    + `liveAiEnabled=${config.liveAiEnabled} bedrockModel=${config.bedrock ? "configured" : "none"}`);

  const result = await checkIdentity(config);
  for (const line of result.lines) console.log(`  ${line}`);
  if (result.ok) {
    console.log("PREFLIGHT OK. Confirm this account and Region with the account owner before synth/diff/deploy.");
  } else {
    console.log("PREFLIGHT FAILED. Do not run cdk diff, bootstrap, or deploy until this is fixed.");
  }
  return result.exitCode;
}

main().then((code) => { process.exitCode = code; }, (err: unknown) => { process.exitCode = reportFatal(err); });
