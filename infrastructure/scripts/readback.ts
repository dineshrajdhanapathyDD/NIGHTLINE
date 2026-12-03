// Post-deployment read-back (design 14.5 "Deployment verification";
// requirements 19.2, 19.5, 19.7).
//
//   npm run readback -- -c targetAccount=<id> -c targetRegion=<region> -c env=<env> -c frontendOrigin=<origin> \
//     [-c amplifyBranch=<branch>] [-c liveAiEnabled=true -c bedrockModelId=<verified id> ...]
//
// Pass the same context used for the approved deploy. The script first runs
// the preflight identity check and stops on a mismatch. It then uses only
// Describe/Get/List calls to report the observed state of:
//   * the three CloudFormation stacks (status, termination protection, outputs)
//   * the DynamoDB table (status, deletion protection, PITR, GSIs, TTL) and the
//     stored AI health item (status and check time only)
//   * the five Lambda functions (state, runtime, architecture, memory, timeout,
//     and whether key environment values match the configuration; values that
//     reference secrets are never printed)
//   * the HTTP API (routes and $default stage throttling)
//   * the generated secrets (existence via DescribeSecret; values are never read)
//   * the AI verification SSM parameter (existence via DescribeParameters)
//   * Lambda and API access log group retention
//   * the Amplify app and branch (rewrites, build variable, latest job)
//
// Each item is reported as ok, FAIL, unverified (could not be observed, for
// example AccessDenied), or note. Exit codes: 0 all ok, 1 any FAIL, 2 bad
// configuration, 3 identity mismatch or credential failure, 4 no FAIL but
// some items unverified.

import { AmplifyClient, GetAppCommand, GetBranchCommand, ListJobsCommand } from "@aws-sdk/client-amplify";
import {
  ApiGatewayV2Client, GetApisCommand, type GetApisCommandOutput, GetRoutesCommand, type GetRoutesCommandOutput,
  GetStageCommand,
} from "@aws-sdk/client-apigatewayv2";
import { CloudFormationClient, DescribeStacksCommand, type Stack } from "@aws-sdk/client-cloudformation";
import { CloudWatchLogsClient, DescribeLogGroupsCommand } from "@aws-sdk/client-cloudwatch-logs";
import {
  DescribeContinuousBackupsCommand, DescribeTableCommand, DescribeTimeToLiveCommand, DynamoDBClient, GetItemCommand,
} from "@aws-sdk/client-dynamodb";
import { GetFunctionConfigurationCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { DescribeSecretCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { DescribeParametersCommand, SSMClient } from "@aws-sdk/client-ssm";
import {
  GROUP_SETTINGS, IDENTITY_GROUPS, STAGE_THROTTLE, demoEnvironmentFor, expectedRoutes,
} from "../lib/backend-stack.js";
import { publicBuildVariables } from "../lib/frontend-stack.js";
import { type NightlineConfig, resourceName } from "../lib/config.js";
import { TABLE_SCHEMA } from "../lib/data-stack.js";
import { LAMBDA_ARCHITECTURE, LAMBDA_RUNTIME, enabledHandlerGroups } from "../lib/lambda-bundling.js";
import {
  EXIT, type ParsedArgs, checkIdentity, optionalContext, parseArgs, reportFatal, resolveConfig,
} from "./runbook-config.js";

type Outcome = "ok" | "FAIL" | "unverified" | "note";

interface Finding {
  readonly area: string;
  readonly outcome: Outcome;
  readonly detail: string;
}

const findings: Finding[] = [];
const record = (area: string, outcome: Outcome, detail: string): void => {
  findings.push({ area, outcome, detail });
};
const expect = (area: string, condition: boolean, detail: string): void => {
  record(area, condition ? "ok" : "FAIL", detail);
};

function errorName(err: unknown): string {
  return err instanceof Error ? err.name : "UnknownError";
}

const NOT_FOUND = new Set([
  "ResourceNotFoundException", "NotFoundException", "ParameterNotFound", "TableNotFoundException",
]);

/** Run one area's checks; AccessDenied and similar errors become `unverified`, not found becomes FAIL. */
async function area(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    const code = errorName(err);
    const isMissingStack = err instanceof Error && /does not exist/.test(err.message);
    if (NOT_FOUND.has(code) || isMissingStack) record(name, "FAIL", `not found (${code})`);
    else record(name, "unverified", `could not observe (${code})`);
  }
}

function expectedRetentionDays(config: NightlineConfig): number {
  return config.env === "prod" ? 90 : 30;
}

async function readback(config: NightlineConfig, args: ParsedArgs): Promise<void> {
  const region = config.region;
  const name = (purpose: string) => resourceName(config.env, purpose);
  const cfn = new CloudFormationClient({ region });
  const ddb = new DynamoDBClient({ region });
  const lambda = new LambdaClient({ region });
  const apigw = new ApiGatewayV2Client({ region });
  const secrets = new SecretsManagerClient({ region });
  const ssm = new SSMClient({ region });
  const logs = new CloudWatchLogsClient({ region });
  const amplify = new AmplifyClient({ region });

  // ------------------------------------------------------------ stacks
  const stacks: Record<string, Stack | undefined> = {};
  for (const purpose of ["data", "backend", "frontend"]) {
    const stackName = name(purpose);
    await area(`stack ${stackName}`, async () => {
      const stack = (await cfn.send(new DescribeStacksCommand({ StackName: stackName }))).Stacks?.[0];
      stacks[purpose] = stack;
      const status = stack?.StackStatus ?? "(none)";
      expect(`stack ${stackName}`, /_COMPLETE$/.test(status) && !/ROLLBACK|DELETE/.test(status), `status ${status}`);
      expect(`stack ${stackName}`, stack?.EnableTerminationProtection === config.terminationProtection,
        `termination protection ${stack?.EnableTerminationProtection} (expected ${config.terminationProtection})`);
    });
  }
  const output = (purpose: string, key: string): string | undefined =>
    stacks[purpose]?.Outputs?.find((o) => o.OutputKey === key)?.OutputValue;

  // ------------------------------------------------------------ DynamoDB
  const tableName = name("main");
  await area(`table ${tableName}`, async () => {
    const table = (await ddb.send(new DescribeTableCommand({ TableName: tableName }))).Table;
    const a = `table ${tableName}`;
    expect(a, table?.TableStatus === "ACTIVE", `status ${table?.TableStatus}`);
    expect(a, table?.DeletionProtectionEnabled === true, `deletion protection ${table?.DeletionProtectionEnabled}`);
    expect(a, table?.BillingModeSummary?.BillingMode === "PAY_PER_REQUEST",
      `billing mode ${table?.BillingModeSummary?.BillingMode ?? "(not reported)"}`);
    record(a, "note", `encryption ${table?.SSEDescription?.SSEType ?? "AWS owned key (no SSEDescription)"}`);
    const indexes = table?.GlobalSecondaryIndexes ?? [];
    const expectedIndexes = [TABLE_SCHEMA.boardRoots, TABLE_SCHEMA.threadReplies,
      ...(config.moderationEnabled ? [TABLE_SCHEMA.reportsByStatus] : [])];
    for (const expected of expectedIndexes) {
      const gsi = indexes.find((i) => i.IndexName === expected.indexName);
      const keys = (gsi?.KeySchema ?? []).map((k) => k.AttributeName).join(",");
      expect(a, gsi?.IndexStatus === "ACTIVE" && keys === `${expected.partitionKey},${expected.sortKey}`
        && gsi?.Projection?.ProjectionType === "INCLUDE",
        `GSI ${expected.indexName}: ${gsi ? `${gsi.IndexStatus}, keys ${keys}, projection ${gsi.Projection?.ProjectionType}`
          : "missing"}`);
    }
    const expectedNames = new Set<string>(expectedIndexes.map((i) => i.indexName));
    const extra = indexes.map((i) => i.IndexName ?? "").filter((n) => !expectedNames.has(n));
    // A ReportsByStatus index while moderation is off means the deployed flag differs from this context.
    if (!config.moderationEnabled && extra.includes(TABLE_SCHEMA.reportsByStatus.indexName)) {
      record(a, "FAIL", `GSI ${TABLE_SCHEMA.reportsByStatus.indexName} present but moderationEnabled=false`);
    }
    const others = extra.filter((n) => n !== TABLE_SCHEMA.reportsByStatus.indexName);
    if (others.length > 0) record(a, "note", `additional GSIs: ${others.join(", ")}`);

    const pitr = (await ddb.send(new DescribeContinuousBackupsCommand({ TableName: tableName })))
      .ContinuousBackupsDescription?.PointInTimeRecoveryDescription;
    expect(a, pitr?.PointInTimeRecoveryStatus === "ENABLED",
      `PITR ${pitr?.PointInTimeRecoveryStatus ?? "(not reported)"}`
      + (pitr?.EarliestRestorableDateTime ? `, earliest restorable ${pitr.EarliestRestorableDateTime.toISOString()}` : ""));
    const ttl = (await ddb.send(new DescribeTimeToLiveCommand({ TableName: tableName }))).TimeToLiveDescription;
    expect(a, ttl?.TimeToLiveStatus === "ENABLED" && ttl.AttributeName === TABLE_SCHEMA.ttlAttribute,
      `TTL ${ttl?.TimeToLiveStatus ?? "(not reported)"} on "${ttl?.AttributeName ?? ""}"`);
  });

  await area("AI health", async () => {
    // Same key as backend/repositories/dynamo/table.py ai_health_key(). The
    // reason/fingerprint attribute is not requested.
    const item = (await ddb.send(new GetItemCommand({
      TableName: tableName,
      Key: { PK: { S: "SYSTEM#AI_HEALTH" }, SK: { S: "STATE" } },
      ProjectionExpression: "#s, checkedAt",
      ExpressionAttributeNames: { "#s": "status" },
      ConsistentRead: true,
    }))).Item;
    const status = item?.status?.S;
    const checkedAt = item?.checkedAt?.S;
    if (!config.liveAiEnabled) {
      record("AI health", "note", `liveAiEnabled=false: Sysop uses the deterministic fallback`
        + (status ? ` (stored status ${status}, checked ${checkedAt})` : ""));
    } else if (status === "live" && checkedAt
      && Date.now() - Date.parse(checkedAt) <= 7 * 24 * 3600 * 1000) {
      record("AI health", "ok", `stored status live, checked ${checkedAt} (live use also requires a matching model and Region)`);
    } else {
      record("AI health", "unverified", `liveAiEnabled=true but stored status is ${status ?? "absent"}`
        + `${checkedAt ? `, checked ${checkedAt}` : ""}; Sysop stays in fallback until model verification succeeds`);
    }
  });

  // ------------------------------------------------------------ Lambda
  for (const group of enabledHandlerGroups(config)) {
    const functionName = name(group);
    await area(`lambda ${functionName}`, async () => {
      const fn = await lambda.send(new GetFunctionConfigurationCommand({ FunctionName: functionName }));
      const a = `lambda ${functionName}`;
      const settings = GROUP_SETTINGS[group];
      expect(a, fn.State === "Active" && fn.LastUpdateStatus === "Successful",
        `state ${fn.State}, last update ${fn.LastUpdateStatus}`);
      expect(a, fn.Runtime === LAMBDA_RUNTIME.name && (fn.Architectures ?? []).join(",") === LAMBDA_ARCHITECTURE.name,
        `runtime ${fn.Runtime}, architecture ${(fn.Architectures ?? []).join(",")}`);
      expect(a, fn.MemorySize === settings.memorySize && fn.Timeout === settings.timeout.toSeconds(),
        `memory ${fn.MemorySize} MB, timeout ${fn.Timeout} s`);
      const vars = fn.Environment?.Variables ?? {};
      expect(a, vars.TABLE_NAME === tableName, `TABLE_NAME ${vars.TABLE_NAME === tableName ? "matches" : "differs"}`);
      expect(a, vars.FRONTEND_ORIGIN === config.frontendOrigin,
        `FRONTEND_ORIGIN ${vars.FRONTEND_ORIGIN === config.frontendOrigin ? "equals" : "differs from"} frontendOrigin`);
      expect(a, vars.LIVE_AI_ENABLED === String(config.liveAiEnabled), `LIVE_AI_ENABLED ${vars.LIVE_AI_ENABLED}`);
      // backend-stack.ts sets MODERATION_ENABLED=true on the moderation function and,
      // when moderationEnabled, on the Sysop function (flag_post).
      const moderationFlag = group === "moderation" || (group === "sysop" && config.moderationEnabled)
        ? "true" : "false";
      expect(a, vars.MODERATION_ENABLED === moderationFlag,
        `MODERATION_ENABLED ${vars.MODERATION_ENABLED} (expected ${moderationFlag})`);
      for (const [key, value] of [["STATUS_ENABLED", config.statusEnabled], ["GAME_ENABLED", config.gameEnabled]] as const) {
        expect(a, vars[key] === String(value), `${key} ${vars[key]} (expected ${value})`);
      }
      // Demo values are compared, never printed (handles and the parameter reference stay out of the report).
      const demoExpected: Record<string, string> = {
        DEMO_AUTH_ENABLED: "false", DEMO_NON_PRIVILEGED_ENABLED: "false", DEMO_PRIVILEGED_ENABLED: "false",
        ...(IDENTITY_GROUPS.has(group) ? demoEnvironmentFor(config) : {}),
      };
      const demoKeys = ["DEMO_AUTH_ENABLED", "DEMO_NON_PRIVILEGED_ENABLED", "DEMO_PRIVILEGED_ENABLED",
        "DEMO_HANDLE_ALLOWLIST", "DEMO_HANDLE_ROLE_MAP", "DEMO_CREDENTIAL_PARAMETER"];
      const demoDiffs = demoKeys.filter((k) => vars[k] !== demoExpected[k]);
      expect(a, demoDiffs.length === 0, demoDiffs.length === 0
        ? `demo settings match (demo ${config.demo ? "on" : "off"})` : `demo settings differ: ${demoDiffs.join(", ")}`);
      const modelSet = vars.BEDROCK_MODEL_ID !== undefined;
      expect(a, modelSet === (config.bedrock !== undefined && vars.BEDROCK_MODEL_ID === config.bedrock.modelId),
        `BEDROCK_MODEL_ID ${modelSet ? "set" : "unset"}${modelSet && config.bedrock
          ? (vars.BEDROCK_MODEL_ID === config.bedrock.modelId ? " (matches bedrockModelId)" : " (differs)") : ""}`);
    });
  }

  // ------------------------------------------------------------ HTTP API
  const apiName = name("api");
  let apiEndpoint: string | undefined;
  await area(`http api ${apiName}`, async () => {
    const a = `http api ${apiName}`;
    let apiId: string | undefined;
    let token: string | undefined;
    do {
      const page: GetApisCommandOutput = await apigw.send(new GetApisCommand({ NextToken: token }));
      const match = page.Items?.find((i) => i.Name === apiName);
      if (match) {
        apiId = match.ApiId;
        apiEndpoint = match.ApiEndpoint;
        expect(a, match.ProtocolType === "HTTP", `protocol ${match.ProtocolType}`);
      }
      token = page.NextToken;
    } while (!apiId && token);
    if (!apiId) {
      record(a, "FAIL", "not found");
      return;
    }
    const observed = new Set<string>();
    token = undefined;
    do {
      const page: GetRoutesCommandOutput = await apigw.send(new GetRoutesCommand({ ApiId: apiId, NextToken: token }));
      for (const r of page.Items ?? []) if (r.RouteKey) observed.add(r.RouteKey);
      token = page.NextToken;
    } while (token);
    // Exact route set for the configured flags: moderation routes are missing when on, unexpected when off.
    const expected = new Set(expectedRoutes(config).map((r) => `${r.method} ${r.path}`));
    const missing = [...expected].filter((k) => !observed.has(k));
    const extra = [...observed].filter((k) => !expected.has(k));
    expect(a, missing.length === 0 && extra.length === 0, `routes ${observed.size} observed`
      + (missing.length ? `; missing ${missing.join(", ")}` : "") + (extra.length ? `; unexpected ${extra.join(", ")}` : ""));

    const stage = await apigw.send(new GetStageCommand({ ApiId: apiId, StageName: "$default" }));
    const t = stage.DefaultRouteSettings;
    expect(a, t?.ThrottlingRateLimit === STAGE_THROTTLE.rateLimit && t?.ThrottlingBurstLimit === STAGE_THROTTLE.burstLimit,
      `$default throttling rate ${t?.ThrottlingRateLimit} rps, burst ${t?.ThrottlingBurstLimit}`
      + ` (expected ${STAGE_THROTTLE.rateLimit}/${STAGE_THROTTLE.burstLimit})`);
    expect(a, stage.AutoDeploy === true, `$default auto-deploy ${stage.AutoDeploy}`);
    expect(a, Boolean(stage.AccessLogSettings?.DestinationArn), `access logging ${stage.AccessLogSettings?.DestinationArn
      ? "configured" : "absent"}`);
    const apiUrl = output("backend", "ApiUrl");
    if (apiUrl && apiEndpoint) {
      expect(a, apiUrl.replace(/\/$/, "") === apiEndpoint, "backend ApiUrl output matches the API endpoint");
    }
  });

  // ------------------------------------------------------------ secrets and parameters
  for (const purpose of ["session-pepper", "cursor-signing-key"]) {
    const secretName = name(purpose);
    await area(`secret ${secretName}`, async () => {
      // DescribeSecret returns metadata only; the value is never requested.
      const secret = await secrets.send(new DescribeSecretCommand({ SecretId: secretName }));
      expect(`secret ${secretName}`, secret.DeletedDate === undefined,
        secret.DeletedDate ? `scheduled for deletion ${secret.DeletedDate.toISOString()}` : "exists (value not read)");
    });
  }
  const parameterName = name("ai-verification");
  await area(`parameter ${parameterName}`, async () => {
    const page = await ssm.send(new DescribeParametersCommand({
      ParameterFilters: [{ Key: "Name", Option: "Equals", Values: [parameterName] }],
    }));
    const p = page.Parameters?.[0];
    expect(`parameter ${parameterName}`, p !== undefined, p ? `exists, type ${p.Type}` : "missing");
  });

  // ------------------------------------------------------------ log retention
  const retention = expectedRetentionDays(config);
  const logGroups = [
    ...enabledHandlerGroups(config).map((g) => `/aws/lambda/${name(g)}`),
    `/aws/apigateway/${name("api-access")}`,
  ];
  for (const logGroupName of logGroups) {
    await area(`log group ${logGroupName}`, async () => {
      const page = await logs.send(new DescribeLogGroupsCommand({ logGroupNamePrefix: logGroupName }));
      const group = page.logGroups?.find((g) => g.logGroupName === logGroupName);
      expect(`log group ${logGroupName}`, group?.retentionInDays === retention,
        group ? `retention ${group.retentionInDays ?? "never expire"} days (expected ${retention})` : "missing");
    });
  }

  // ------------------------------------------------------------ Amplify
  const appId = output("frontend", "AmplifyAppId");
  const branchName = optionalContext(args, "amplifyBranch") ?? "main";
  if (!appId) {
    record("amplify", "unverified", "AmplifyAppId output not available from the frontend stack");
  } else {
    await area(`amplify app ${appId}`, async () => {
      const a = `amplify app ${appId}`;
      const app = (await amplify.send(new GetAppCommand({ appId }))).app;
      const rules = app?.customRules ?? [];
      const proxyFirst = rules[0]?.source === "/api/<*>" && rules[0]?.status === "200"
        && (apiEndpoint === undefined || rules[0]?.target === `${apiEndpoint}/<*>`);
      expect(a, proxyFirst, `rule 1 ${rules[0] ? `${rules[0].source} -> ${rules[0].status}` : "missing"}`
        + (apiEndpoint === undefined ? " (API endpoint not observed; target not compared)" : ""));
      expect(a, rules[1]?.target === "/index.html" && rules[1]?.status === "200",
        `rule 2 ${rules[1] ? `SPA fallback -> ${rules[1].target} ${rules[1].status}` : "missing"}`);
      record(a, "note", `repository ${app?.repository ? "connected" : "not connected (manual deploy)"}`);

      const branch = (await amplify.send(new GetBranchCommand({ appId, branchName }))).branch;
      const b = `amplify branch ${branchName}`;
      record(b, "note", `stage ${branch?.stage}, auto build ${branch?.enableAutoBuild}`);
      const vars = branch?.environmentVariables ?? {};
      expect(b, vars.VITE_API_BASE_URL === `${config.frontendOrigin}/api`,
        `VITE_API_BASE_URL ${vars.VITE_API_BASE_URL === `${config.frontendOrigin}/api` ? "equals" : "differs from"} `
        + "frontendOrigin + /api");
      // Public feature flags: the same values frontend-stack.ts writes (library flag set by OptionalLibrary).
      const expectedVite = new Map(publicBuildVariables(config).filter(([k]) => k !== "VITE_API_BASE_URL"));
      expectedVite.set("VITE_FILE_LIBRARY_ENABLED", String(config.fileLibraryEnabled));
      for (const [key, value] of expectedVite) {
        expect(b, vars[key] === value, `${key} ${vars[key] ?? "(unset)"} (expected ${value})`);
      }
      if (!config.demo) {
        expect(b, vars.VITE_DEMO_ENABLED === undefined || vars.VITE_DEMO_ENABLED === "false",
          `VITE_DEMO_ENABLED ${vars.VITE_DEMO_ENABLED ?? "(unset)"} (expected unset; demo off)`);
      }
      const branchUrl = `https://${branchName.replace(/[^A-Za-z0-9-]/g, "-")}.${app?.defaultDomain ?? ""}`;
      if (branchUrl === config.frontendOrigin) {
        record(b, "ok", `frontendOrigin equals the branch URL ${branchUrl}`);
      } else {
        record(b, "unverified", `frontendOrigin ${config.frontendOrigin} is not the default branch URL ${branchUrl}; `
          + "confirm it is the custom domain attached to this branch, or set frontendOrigin to the branch URL and redeploy");
      }
      const job = (await amplify.send(new ListJobsCommand({ appId, branchName, maxResults: 1 }))).jobSummaries?.[0];
      if (!job) record(b, "unverified", "no Amplify build or manual deployment yet");
      else expect(b, job.status === "SUCCEED", `latest job ${job.jobId} ${job.status}`);
    });
  }

  for (const client of [cfn, ddb, lambda, apigw, secrets, ssm, logs, amplify]) client.destroy();
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("usage: npm run readback -- -c targetAccount=<id> -c targetRegion=<region> -c env=<env> "
      + "-c frontendOrigin=<origin> [-c amplifyBranch=<branch>] [same context as the deploy]");
    return EXIT.ok;
  }
  const config = resolveConfig(args);
  const identity = await checkIdentity(config);
  console.log(`NIGHTLINE read-back: env=${config.env} account=${config.account} Region=${config.region} `
    + `at ${new Date().toISOString()}`);
  for (const line of identity.lines) console.log(`  ${line}`);
  if (!identity.ok) {
    console.log("Read-back stopped: identity check failed. No resources were read.");
    return identity.exitCode;
  }

  await readback(config, args);

  for (const f of findings) console.log(`  ${f.outcome.padEnd(10)} ${f.area}: ${f.detail}`);
  const count = (o: Outcome) => findings.filter((f) => f.outcome === o).length;
  console.log(`Summary (Region ${config.region}): ${count("ok")} ok, ${count("FAIL")} FAIL, `
    + `${count("unverified")} unverified, ${count("note")} note`);
  const unverified = findings.filter((f) => f.outcome === "unverified");
  if (unverified.length > 0) {
    console.log("Unverified items (not observed; do not report them as verified):");
    for (const f of unverified) console.log(`  - ${f.area}: ${f.detail}`);
  }
  if (count("FAIL") > 0) return EXIT.mismatch;
  return unverified.length > 0 ? EXIT.unverified : EXIT.ok;
}

main().then((code) => { process.exitCode = code; }, (err: unknown) => { process.exitCode = reportFatal(err); });
