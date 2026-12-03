// P1 moderation gate (task 20.3; requirements 6.7, 10.1, 10.2, 10.6, 17.3).
// moderationEnabled absent/false: the P0 template only. true: ReportsByStatus GSI,
// moderation function/role/routes, PATCH in CORS, MODERATION_ENABLED=true there.

import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { buildApp } from "../lib/app.js";
import { MODERATION_ROUTES, P0_ROUTES, corsMethods, expectedRoutes } from "../lib/backend-stack.js";
import { enabledHandlerGroups } from "../lib/lambda-bundling.js";
import { CONTEXT } from "./helpers.js";

type Statement = { Action: string | string[]; Resource: unknown; Effect: string };
type Resources = Record<string, { Type: string; Properties?: Record<string, unknown> }>;

const asList = <T>(value: T | T[]): T[] => (Array.isArray(value) ? value : [value]);

const cache = new Map<string, { data: Template; backend: Template }>();
function synth(context: Record<string, unknown> = {}) {
  const key = JSON.stringify(context);
  let t = cache.get(key);
  if (!t) {
    const app = buildApp({ context: { ...CONTEXT, ...context }, env: {} });
    t = { data: Template.fromStack(app.data), backend: Template.fromStack(app.backend) };
    cache.set(key, t);
  }
  return t;
}
const off = () => synth();
const on = () => synth({ moderationEnabled: "true" });

const resources = (t: Template) => t.toJSON().Resources as Resources;
const routeKeys = (t: Template) =>
  Object.values(t.findResources("AWS::ApiGatewayV2::Route")).map((r) => r.Properties.RouteKey as string).sort();
const indexNames = (t: Template) => (Object.values(t.findResources("AWS::DynamoDB::Table"))[0]!
  .Properties.GlobalSecondaryIndexes as Array<{ IndexName: string }>).map((i) => i.IndexName);

function moderationStatements(t: Template): Statement[] {
  const roles = t.findResources("AWS::IAM::Role");
  return Object.values(t.findResources("AWS::IAM::Policy"))
    .filter((p) => (p.Properties.Roles as Array<{ Ref: string }>)
      .some((r) => roles[r.Ref]!.Properties.RoleName === "nightline-dev-moderation-role"))
    .flatMap((p) => p.Properties.PolicyDocument.Statement as Statement[]);
}

describe("moderation flag: configuration", () => {
  it("defaults to false and accepts only true or false", () => {
    expect(buildApp({ context: CONTEXT, env: {} }).config.moderationEnabled).toBe(false);
    expect(buildApp({ context: CONTEXT, env: { MODERATION_ENABLED: "true" } }).config.moderationEnabled).toBe(false);
    expect(buildApp({ context: { ...CONTEXT, moderationEnabled: "true" }, env: {} }).config.moderationEnabled).toBe(true);
    expect(() => buildApp({ context: { ...CONTEXT, moderationEnabled: "yes" }, env: {} }))
      .toThrow(/invalid moderationEnabled/);
  });

  it("derives groups, routes, and CORS methods from the flag", () => {
    expect(enabledHandlerGroups({ moderationEnabled: false })).not.toContain("moderation");
    expect(enabledHandlerGroups({ moderationEnabled: true })).toContain("moderation");
    expect(expectedRoutes({ moderationEnabled: false })).toEqual([...P0_ROUTES]);
    expect(expectedRoutes({ moderationEnabled: true })).toEqual([...P0_ROUTES, ...MODERATION_ROUTES]);
    expect(corsMethods({ moderationEnabled: false })).not.toContain("PATCH");
    expect(corsMethods({ moderationEnabled: true })).toContain("PATCH");
  });
});

describe("moderation flag off", () => {
  it("has no ReportsByStatus GSI or GSI3 attributes", () => {
    const { data } = off();
    expect(indexNames(data)).toEqual(["BoardRoots", "ThreadReplies"]);
    expect(JSON.stringify(data.toJSON())).not.toMatch(/GSI3|ReportsByStatus/);
  });

  it("has no moderation function, role, routes, PATCH, or index grant", () => {
    const { backend } = off();
    backend.resourceCountIs("AWS::Lambda::Function", 5);
    const body = JSON.stringify(backend.toJSON());
    expect(body).not.toMatch(/[Mm]oderation(Function|Role|Integration|Logs)|nightline-dev-moderation/);
    expect(body).not.toContain("ReportsByStatus");
    expect(body).not.toContain("PATCH");
    expect(routeKeys(backend)).toHaveLength(P0_ROUTES.length);
    for (const fn of Object.values(backend.findResources("AWS::Lambda::Function"))) {
      expect(fn.Properties.Environment.Variables.MODERATION_ENABLED).toBe("false");
    }
  });

  it("is identical to an explicit moderationEnabled=false", () => {
    const explicit = synth({ moderationEnabled: "false" });
    expect(explicit.data.toJSON()).toEqual(off().data.toJSON());
    expect(explicit.backend.toJSON()).toEqual(off().backend.toJSON());
  });
});

describe("moderation flag on", () => {
  it("adds the ReportsByStatus GSI with string keys and the report INCLUDE projection", () => {
    const { data } = on();
    expect(indexNames(data)).toEqual(["BoardRoots", "ThreadReplies", "ReportsByStatus"]);
    const table = Object.values(data.findResources("AWS::DynamoDB::Table"))[0]!.Properties;
    const gsi3 = table.GlobalSecondaryIndexes.find((i: { IndexName: string }) => i.IndexName === "ReportsByStatus");
    expect(gsi3.KeySchema).toEqual([{ AttributeName: "GSI3PK", KeyType: "HASH" },
      { AttributeName: "GSI3SK", KeyType: "RANGE" }]);
    expect(gsi3.Projection.ProjectionType).toBe("INCLUDE");
    expect([...gsi3.Projection.NonKeyAttributes].sort()).toEqual(
      ["boardId", "createdAt", "handle", "postId", "reason", "reportId", "reviewedAt", "status", "version"]);
    expect(table.AttributeDefinitions).toEqual(expect.arrayContaining([
      { AttributeName: "GSI3PK", AttributeType: "S" }, { AttributeName: "GSI3SK", AttributeType: "S" }]));
  });

  it("adds the moderation function with MODERATION_ENABLED=true on it and the Sysop function only", () => {
    const { backend } = on();
    backend.resourceCountIs("AWS::Lambda::Function", 6);
    backend.hasResourceProperties("AWS::Lambda::Function", {
      FunctionName: "nightline-dev-moderation", Handler: "entry_moderation.handler", Runtime: "python3.13",
      Timeout: 10, MemorySize: 256, Architectures: ["x86_64"],
    });
    for (const fn of Object.values(backend.findResources("AWS::Lambda::Function"))) {
      const expected = ["nightline-dev-moderation", "nightline-dev-sysop"]
        .includes(fn.Properties.FunctionName as string) ? "true" : "false";
      expect(fn.Properties.Environment.Variables.MODERATION_ENABLED).toBe(expected);
    }
    backend.hasResourceProperties("AWS::Logs::LogGroup", { LogGroupName: "/aws/lambda/nightline-dev-moderation",
      RetentionInDays: 30 });
  });

  it("routes the three moderation endpoints to the moderation function and allows PATCH in CORS", () => {
    const { backend } = on();
    expect(routeKeys(backend)).toEqual([...P0_ROUTES, ...MODERATION_ROUTES]
      .map((r) => `${r.method} ${r.path}`).sort());
    const integrations = backend.findResources("AWS::ApiGatewayV2::Integration");
    for (const route of Object.values(backend.findResources("AWS::ApiGatewayV2::Route"))) {
      const key = route.Properties.RouteKey as string;
      if (!/report/.test(key)) continue;
      const id = (route.Properties.Target["Fn::Join"][1][1] as { Ref: string }).Ref;
      expect(JSON.stringify(integrations[id]!.Properties.IntegrationUri)).toMatch(/ModerationFunction/);
    }
    const api = Object.values(backend.findResources("AWS::ApiGatewayV2::Api"))[0]!.Properties;
    expect(api.CorsConfiguration.AllowMethods).toEqual(["GET", "POST", "DELETE", "PATCH", "OPTIONS"]);
    expect(api.CorsConfiguration.AllowOrigins).toEqual(["https://example.com"]);
  });

  it("gives the moderation role exact actions on the table and Query on the GSI3 index only", () => {
    const statements = moderationStatements(on().backend);
    const ddb = statements.filter((s) => asList(s.Action).some((a) => a.startsWith("dynamodb:")));
    const table = ddb.find((s) => !JSON.stringify(s.Resource).includes("/index/"))!;
    expect(asList(table.Action).sort()).toEqual(["dynamodb:BatchGetItem", "dynamodb:ConditionCheckItem",
      "dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem"]);
    expect(JSON.stringify(table.Resource)).toMatch(/table\/nightline-dev-main"\]/);
    const index = ddb.filter((s) => JSON.stringify(s.Resource).includes("/index/"));
    expect(index).toHaveLength(1);
    expect(asList(index[0]!.Action)).toEqual(["dynamodb:Query"]);
    const indexArn = JSON.stringify(index[0]!.Resource);
    expect(indexArn).toContain("table/nightline-dev-main/index/ReportsByStatus");
    expect(indexArn).not.toMatch(/BoardRoots|ThreadReplies/);
    const secrets = statements.filter((s) => asList(s.Action).includes("secretsmanager:GetSecretValue"))
      .map((s) => JSON.stringify(s.Resource)).join(" ");
    expect(secrets).toMatch(/SessionPepper/);
    expect(secrets).toMatch(/CursorSigningKey/);
    expect(JSON.stringify(statements)).not.toContain("bedrock:");
  });

  it("gives the Sysop role exactly PutItem and ConditionCheckItem on the table for flag_post only when enabled", () => {
    const sysopActions = (t: Template) => {
      const roles = t.findResources("AWS::IAM::Role");
      const out: Statement[] = [];
      for (const policy of Object.values(t.findResources("AWS::IAM::Policy"))) {
        const names = (policy.Properties.Roles as Array<{ Ref: string }>)
          .map((r) => roles[r.Ref]!.Properties.RoleName as string);
        if (names.includes("nightline-dev-sysop-role")) out.push(...(policy.Properties.PolicyDocument.Statement as Statement[]));
      }
      return out;
    };
    const ddbActions = (s: Statement[]) =>
      [...new Set(s.flatMap((x) => asList(x.Action)).filter((a) => a.startsWith("dynamodb:")))].sort();
    expect(ddbActions(sysopActions(off().backend))).toEqual(
      ["dynamodb:BatchGetItem", "dynamodb:GetItem", "dynamodb:Query", "dynamodb:UpdateItem"]);
    const enabled = sysopActions(on().backend);
    expect(ddbActions(enabled)).toEqual(["dynamodb:BatchGetItem", "dynamodb:ConditionCheckItem",
      "dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:Query", "dynamodb:UpdateItem"]);
    const write = enabled.find((s) => asList(s.Action).includes("dynamodb:PutItem"))!;
    expect(asList(write.Action).sort()).toEqual(["dynamodb:ConditionCheckItem", "dynamodb:PutItem"]);
    expect(JSON.stringify(write.Resource)).toMatch(/table\/nightline-dev-main"\]/);
    expect(JSON.stringify(enabled)).not.toContain("ReportsByStatus");
  });

  it("grants no Scan, wildcard actions, or wildcard resources, and no GSI3 access to P0 roles", () => {
    const t = on().backend;
    const roles = t.findResources("AWS::IAM::Role");
    for (const policy of Object.values(t.findResources("AWS::IAM::Policy"))) {
      const roleNames = (policy.Properties.Roles as Array<{ Ref: string }>)
        .map((r) => roles[r.Ref]!.Properties.RoleName as string);
      for (const s of policy.Properties.PolicyDocument.Statement as Statement[]) {
        for (const action of asList(s.Action)) {
          expect(action).not.toContain("*");
          expect(action).not.toBe("dynamodb:Scan");
        }
        expect(JSON.stringify(s.Resource)).not.toContain("*");
        if (!roleNames.includes("nightline-dev-moderation-role")) {
          expect(JSON.stringify(s.Resource)).not.toContain("ReportsByStatus");
        }
      }
    }
  });

  it("leaves every P0 resource unchanged apart from the API CORS methods, the table GSI, and Sysop MODERATION_ENABLED", () => {
    for (const stack of ["data", "backend"] as const) {
      const before = resources(off()[stack]);
      const after = resources(on()[stack]);
      for (const [id, resource] of Object.entries(before)) {
        expect(after[id], id).toBeDefined();
        if (resource.Type === "AWS::ApiGatewayV2::Api" || resource.Type === "AWS::DynamoDB::Table") continue;
        if (resource.Type === "AWS::Lambda::Function" && resource.Properties?.FunctionName === "nightline-dev-sysop") {
          // Only the flag value differs on the Sysop function.
          type Fn = { Properties: { Environment: { Variables: Record<string, unknown> } } };
          const strip = (r: unknown) => {
            const copy = JSON.parse(JSON.stringify(r)) as Fn;
            const value = copy.Properties.Environment.Variables.MODERATION_ENABLED;
            delete copy.Properties.Environment.Variables.MODERATION_ENABLED;
            return { copy, value };
          };
          const a = strip(after[id]);
          const b = strip(resource);
          expect([b.value, a.value]).toEqual(["false", "true"]);
          expect(a.copy).toEqual(b.copy);
          continue;
        }
        expect(after[id], id).toEqual(resource);
      }
      const added = Object.keys(after).filter((id) => !(id in before));
      for (const id of added) {
        expect(id).toMatch(/^Moderation|^SysopModerationPolicy|^HttpApiPOSTposts|^HttpApiGETmoderation|^HttpApiPATCHmoderation/);
      }
    }
    // The API differs only in AllowMethods.
    const api = (t: Template) => Object.values(t.findResources("AWS::ApiGatewayV2::Api"))[0]!.Properties;
    const { AllowMethods: _a, ...corsOff } = api(off().backend).CorsConfiguration;
    const { AllowMethods: _b, ...corsOn } = api(on().backend).CorsConfiguration;
    expect(corsOn).toEqual(corsOff);
  });
});
