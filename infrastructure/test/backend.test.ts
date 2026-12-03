import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { buildApp } from "../lib/app.js";
import { ConfigError } from "../lib/config.js";
import { CONTEXT } from "./helpers.js";

type Statement = { Action: string | string[]; Resource: unknown; Effect: string };

const cache = new Map<string, Template>();

/** Synthesized backend template; cached per context because synthesis stages assets. */
function backend(context: Record<string, unknown> = {}): Template {
  const key = JSON.stringify(context);
  let t = cache.get(key);
  if (!t) {
    t = Template.fromStack(buildApp({ context: { ...CONTEXT, ...context }, env: {} }).backend);
    cache.set(key, t);
  }
  return t;
}

const asList = <T>(value: T | T[]): T[] => (Array.isArray(value) ? value : [value]);

/** Inline policy statements grouped by the RoleName of the role they attach to. */
function statementsByRole(t: Template): Record<string, Statement[]> {
  const roles = t.findResources("AWS::IAM::Role");
  const out: Record<string, Statement[]> = {};
  for (const policy of Object.values(t.findResources("AWS::IAM::Policy"))) {
    for (const ref of policy.Properties.Roles as Array<{ Ref: string }>) {
      const roleName = roles[ref.Ref].Properties.RoleName as string;
      (out[roleName] ??= []).push(...(policy.Properties.PolicyDocument.Statement as Statement[]));
    }
  }
  return out;
}

const actionsOf = (statements: Statement[]) => statements.flatMap((s) => asList(s.Action));

describe("backend stack: functions", () => {
  it("creates one Python 3.13 function per handler group with design 3.2 timeouts and memory", () => {
    const t = backend();
    t.resourceCountIs("AWS::Lambda::Function", 5);
    const expected: Record<string, [string, number, number]> = {
      "nightline-dev-session": ["entry_session.handler", 10, 256],
      "nightline-dev-community-read": ["entry_community_read.handler", 10, 256],
      "nightline-dev-community-write": ["entry_community_write.handler", 10, 512],
      "nightline-dev-sysop": ["entry_sysop.handler", 15, 1024],
      "nightline-dev-maintenance": ["entry_maintenance.handler", 300, 512],
    };
    for (const [functionName, [handler, timeout, memory]] of Object.entries(expected)) {
      t.hasResourceProperties("AWS::Lambda::Function", {
        FunctionName: functionName, Handler: handler, Runtime: "python3.13", Timeout: timeout,
        MemorySize: memory, Architectures: ["x86_64"],
      });
    }
  });

  it("injects the backend configuration contract with secret ARNs, never values", () => {
    backend().hasResourceProperties("AWS::Lambda::Function", {
      Environment: { Variables: Match.objectLike({
        NIGHTLINE_ENV: "dev", FRONTEND_ORIGIN: "https://example.com", TABLE_NAME: "nightline-dev-main",
        SESSION_HASH_PEPPER_PARAMETER: { Ref: Match.stringLikeRegexp("SessionPepper") },
        CURSOR_SIGNING_KEY_PARAMETER: { Ref: Match.stringLikeRegexp("CursorSigningKey") },
        LIVE_AI_ENABLED: "false", DEMO_AUTH_ENABLED: "false", MODERATION_ENABLED: "false",
        AI_VERIFICATION_PARAMETER: { Ref: Match.stringLikeRegexp("AiVerification") },
      }) },
    });
    const vars = Object.values(backend().findResources("AWS::Lambda::Function"))
      .map((f) => f.Properties.Environment.Variables);
    for (const v of vars) expect(v.BEDROCK_MODEL_ID).toBeUndefined();
  });

  it("gives every function its own log group with finite retention (30 days dev, 90 prod)", () => {
    const t = backend();
    t.resourceCountIs("AWS::Logs::LogGroup", 6);
    for (const group of Object.values(t.findResources("AWS::Logs::LogGroup"))) {
      expect(group.Properties.RetentionInDays).toBe(30);
    }
    for (const group of Object.values(backend({ env: "prod" }).findResources("AWS::Logs::LogGroup"))) {
      expect(group.Properties.RetentionInDays).toBe(90);
    }
    t.resourceCountIs("Custom::LogRetention", 0);
  });

  it("fails synth clearly when the prebuilt Lambda assets are missing", () => {
    expect(() => buildApp({ context: { ...CONTEXT, lambdaAssetDir: "does-not-exist" }, env: {} }))
      .toThrow(/npm run build:lambda/);
  });
});

describe("backend stack: HTTP API", () => {
  it("routes exactly the P0 endpoints with payload format 2.0 and no maintenance route", () => {
    const t = backend();
    const routeKeys = Object.values(t.findResources("AWS::ApiGatewayV2::Route")).map((r) => r.Properties.RouteKey);
    expect(routeKeys.sort()).toEqual([
      "DELETE /sessions/current", "GET /boards", "GET /boards/{boardId}", "GET /boards/{boardId}/posts",
      "GET /posts/{postId}", "GET /search", "GET /sessions/current", "GET /system/status", "POST /posts",
      "POST /posts/{postId}/replies", "POST /sessions", "POST /sysop/chat",
    ]);
    const integrations = Object.values(t.findResources("AWS::ApiGatewayV2::Integration"));
    expect(integrations).toHaveLength(4);
    for (const i of integrations) expect(i.Properties.PayloadFormatVersion).toBe("2.0");
    const targets = JSON.stringify(integrations.map((i) => i.Properties.IntegrationUri));
    expect(targets).not.toMatch(/Maintenance/);
  });

  it("maps each route to the right function", () => {
    const t = backend();
    const integrations = t.findResources("AWS::ApiGatewayV2::Integration");
    const target = (routeKey: string) => {
      const route = Object.values(t.findResources("AWS::ApiGatewayV2::Route"))
        .find((r) => r.Properties.RouteKey === routeKey)!;
      const integrationId = (route.Properties.Target["Fn::Join"][1][1] as { Ref: string }).Ref;
      return JSON.stringify(integrations[integrationId].Properties.IntegrationUri);
    };
    expect(target("POST /sessions")).toMatch(/SessionFunction/);
    expect(target("GET /search")).toMatch(/CommunityReadFunction/);
    expect(target("POST /posts/{postId}/replies")).toMatch(/CommunityWriteFunction/);
    expect(target("POST /sysop/chat")).toMatch(/SysopFunction/);
  });

  it("throttles the stage at 20 rps / burst 40 and writes access logs", () => {
    backend().hasResourceProperties("AWS::ApiGatewayV2::Stage", {
      StageName: "$default",
      AutoDeploy: true,
      DefaultRouteSettings: { ThrottlingRateLimit: 20, ThrottlingBurstLimit: 40 },
      AccessLogSettings: {
        DestinationArn: { "Fn::GetAtt": [Match.stringLikeRegexp("ApiAccessLogs"), "Arn"] },
        Format: Match.stringLikeRegexp("requestId.*routeKey.*status.*responseLength.*responseLatency"),
      },
    });
  });

  it("allows CORS only from the configured origin, with credentials", () => {
    backend().hasResourceProperties("AWS::ApiGatewayV2::Api", {
      ProtocolType: "HTTP",
      CorsConfiguration: Match.objectLike({ AllowOrigins: ["https://example.com"], AllowCredentials: true }),
    });
  });

  it("requires an exact frontend origin", () => {
    expect(() => buildApp({ context: { ...CONTEXT, frontendOrigin: undefined }, env: {} }))
      .toThrow(/missing frontendOrigin/);
    for (const bad of ["*", "https://*.example.com", "https://example.com/", "https://example.com/app",
      "http://example.com"]) {
      expect(() => buildApp({ context: { ...CONTEXT, frontendOrigin: bad }, env: {} })).toThrow(ConfigError);
    }
  });
});

describe("backend stack: IAM", () => {
  it("never grants Scan, wildcard actions, or wildcard resources", () => {
    for (const t of [backend(), backend({ bedrockModelId: "anthropic.claude-3-haiku-20240307-v1:0", liveAiEnabled: "true" })]) {
      const policies = Object.values(t.findResources("AWS::IAM::Policy"));
      expect(policies.length).toBeGreaterThan(0);
      for (const policy of policies) {
        for (const s of policy.Properties.PolicyDocument.Statement as Statement[]) {
          expect(s.Effect).toBe("Allow");
          for (const action of asList(s.Action)) {
            expect(action).not.toContain("*");
            expect(action).not.toBe("dynamodb:Scan");
          }
          expect(JSON.stringify(s.Resource)).not.toContain("*");
        }
      }
      t.resourceCountIs("AWS::IAM::ManagedPolicy", 0);
      for (const role of Object.values(t.findResources("AWS::IAM::Role"))) {
        expect(role.Properties.ManagedPolicyArns).toBeUndefined();
      }
    }
  });

  it("uses exact DynamoDB actions per role and GSI ARNs only where queried", () => {
    const roles = statementsByRole(backend());
    const ddb = (role: string) => actionsOf(roles[role]).filter((a) => a.startsWith("dynamodb:")).sort();
    expect([...new Set(ddb("nightline-dev-session-role"))]).toEqual(
      ["dynamodb:DeleteItem", "dynamodb:GetItem", "dynamodb:PutItem"]);
    expect([...new Set(ddb("nightline-dev-community-read-role"))]).toEqual(
      ["dynamodb:BatchGetItem", "dynamodb:GetItem", "dynamodb:Query"]);
    expect([...new Set(ddb("nightline-dev-community-write-role"))]).toEqual(
      ["dynamodb:ConditionCheckItem", "dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem"]);
    expect([...new Set(ddb("nightline-dev-sysop-role"))]).toEqual(
      ["dynamodb:BatchGetItem", "dynamodb:GetItem", "dynamodb:Query", "dynamodb:UpdateItem"]);

    const resources = (role: string) => JSON.stringify(roles[role].map((s) => s.Resource));
    for (const role of ["nightline-dev-session-role", "nightline-dev-community-write-role"]) {
      expect(resources(role)).not.toContain("/index/");
    }
    for (const role of ["nightline-dev-community-read-role", "nightline-dev-sysop-role", "nightline-dev-maintenance-role"]) {
      expect(resources(role)).toContain("table/nightline-dev-main/index/BoardRoots");
      expect(resources(role)).toContain("table/nightline-dev-main/index/ThreadReplies");
      expect(resources(role)).not.toContain("ReportsByStatus");
    }
    // Index statements grant Query only.
    for (const statements of Object.values(roles)) {
      for (const s of statements) {
        if (JSON.stringify(s.Resource).includes("/index/")) expect(asList(s.Action)).toEqual(["dynamodb:Query"]);
      }
    }
  });

  it("splits maintenance into seed and reconcile policies with no secret access", () => {
    const t = backend();
    const names = Object.values(t.findResources("AWS::IAM::Policy")).map((p) => p.Properties.PolicyName);
    expect(names).toEqual(expect.arrayContaining(["nightline-dev-maintenance-seed", "nightline-dev-maintenance-reconcile"]));
    const actions = actionsOf(statementsByRole(t)["nightline-dev-maintenance-role"]);
    expect(actions.some((a) => a.startsWith("secretsmanager:"))).toBe(false);
  });

  it("generates the pepper and cursor key and lets only the functions that use them read them", () => {
    const t = backend();
    t.resourceCountIs("AWS::SecretsManager::Secret", 2);
    t.hasResourceProperties("AWS::SecretsManager::Secret", {
      Name: "nightline-dev-session-pepper",
      GenerateSecretString: { PasswordLength: 64, ExcludePunctuation: true, IncludeSpace: false },
    });
    t.hasResourceProperties("AWS::SecretsManager::Secret", { Name: "nightline-dev-cursor-signing-key" });
    const roles = statementsByRole(t);
    const secretRefs = (role: string) => roles[role]
      .filter((s) => asList(s.Action).includes("secretsmanager:GetSecretValue"))
      .map((s) => JSON.stringify(s.Resource)).join(" ");
    expect(secretRefs("nightline-dev-session-role")).toMatch(/SessionPepper/);
    expect(secretRefs("nightline-dev-session-role")).not.toMatch(/CursorSigningKey/);
    expect(secretRefs("nightline-dev-community-write-role")).not.toMatch(/CursorSigningKey/);
    for (const role of ["nightline-dev-community-read-role", "nightline-dev-sysop-role"]) {
      expect(secretRefs(role)).toMatch(/SessionPepper/);
      expect(secretRefs(role)).toMatch(/CursorSigningKey/);
    }
    expect(secretRefs("nightline-dev-maintenance-role")).toBe("");
  });

  it("grants no Bedrock permission when no model is configured", () => {
    const body = JSON.stringify(backend().toJSON());
    expect(body).not.toContain("bedrock:");
    expect(() => backend({ liveAiEnabled: "true" })).toThrow(/requires bedrockModelId/);
  });

  it("scopes Bedrock invoke to the exact foundation model, on the sysop role only", () => {
    const roles = statementsByRole(backend({ bedrockModelId: "anthropic.claude-3-haiku-20240307-v1:0" }));
    for (const [role, statements] of Object.entries(roles)) {
      const invoke = actionsOf(statements).filter((a) => a.startsWith("bedrock:Invoke"));
      if (role === "nightline-dev-sysop-role") {
        expect(invoke.sort()).toEqual(["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"]);
      } else {
        expect(invoke).toEqual([]);
      }
    }
    const sysop = JSON.stringify(roles["nightline-dev-sysop-role"]);
    expect(sysop).toContain("bedrock:us-east-1::foundation-model/anthropic.claude-3-haiku-20240307-v1:0");
    expect(sysop).not.toContain("inference-profile");
    const maintenance = roles["nightline-dev-maintenance-role"].filter((s) => asList(s.Action)[0].startsWith("bedrock:"));
    expect(actionsOf(maintenance)).toEqual(["bedrock:GetFoundationModel"]);
  });

  it("adds the inference profile and each Region's underlying model for a profile", () => {
    const profile = "us.anthropic.claude-3-haiku-20240307-v1:0";
    expect(() => backend({ bedrockModelId: profile })).toThrow(/bedrockProfileRegions is required/);
    const roles = statementsByRole(backend({ bedrockModelId: profile, bedrockProfileRegions: "us-east-1,us-west-2" }));
    const invoke = roles["nightline-dev-sysop-role"].find((s) => asList(s.Action).includes("bedrock:InvokeModel"))!;
    const resources = JSON.stringify(invoke.Resource);
    expect(resources).toContain(`:inference-profile/${profile}`);
    expect(resources).toContain("bedrock:us-east-1::foundation-model/anthropic.claude-3-haiku-20240307-v1:0");
    expect(resources).toContain("bedrock:us-west-2::foundation-model/anthropic.claude-3-haiku-20240307-v1:0");
    const verify = actionsOf(roles["nightline-dev-maintenance-role"]).filter((a) => a.startsWith("bedrock:")).sort();
    expect(verify).toEqual(["bedrock:GetFoundationModel", "bedrock:GetInferenceProfile"]);
    const fns = Object.values(backend({ bedrockModelId: profile, bedrockProfileRegions: "us-east-1,us-west-2" })
      .findResources("AWS::Lambda::Function"));
    for (const fn of fns) expect(fn.Properties.Environment.Variables.BEDROCK_MODEL_ID).toBe(profile);
  });
});

describe("backend stack: boundaries and tags", () => {
  it("creates no VPC, NAT, load balancer, or OpenSearch resources and does not hardcode the account", () => {
    const t = backend();
    const types = new Set(Object.values(t.toJSON().Resources as Record<string, { Type: string }>).map((r) => r.Type));
    for (const type of types) expect(type).not.toMatch(/EC2::|ElasticLoadBalancing|OpenSearch|Elasticsearch/);
    for (const fn of Object.values(t.findResources("AWS::Lambda::Function"))) {
      expect(fn.Properties.VpcConfig).toBeUndefined();
    }
    // The account appears only where the configured target is required (asset
    // bucket, Lambda permission SourceArn); IAM policies use AWS::AccountId.
    const other = JSON.stringify(backend({ targetAccount: "222222222222" }).toJSON());
    expect(other).not.toMatch(/\b111111111111\b/);
    expect(other).toMatch(/cdk-hnb659fds-assets-222222222222-us-east-1/);
    for (const policy of Object.values(t.findResources("AWS::IAM::Policy"))) {
      expect(JSON.stringify(policy)).not.toMatch(/\b\d{12}\b/);
    }
  });

  it("tags functions, roles, secrets, and the API with the standard tags", () => {
    const t = backend();
    const tags = Match.arrayWith([
      { Key: "Environment", Value: "dev" }, { Key: "ManagedBy", Value: "cdk" },
      { Key: "Owner", Value: "dines" }, { Key: "Project", Value: "nightline" },
    ]);
    for (const type of ["AWS::Lambda::Function", "AWS::IAM::Role", "AWS::SecretsManager::Secret", "AWS::Logs::LogGroup"]) {
      t.allResourcesProperties(type, { Tags: tags });
    }
    t.hasResourceProperties("AWS::ApiGatewayV2::Api", {
      Tags: { Environment: "dev", ManagedBy: "cdk", Owner: "dines", Project: "nightline" },
    });
  });

  it("depends on the data stack without a cross-stack export", () => {
    const { backend: stack, data } = buildApp({ context: CONTEXT, env: {} });
    expect(stack.stackName).toBe("nightline-dev-backend");
    expect(stack.dependencies).toContain(data);
    for (const output of Object.values(Template.fromStack(data).findOutputs("*"))) {
      expect(output.Export).toBeUndefined();
    }
  });
});
