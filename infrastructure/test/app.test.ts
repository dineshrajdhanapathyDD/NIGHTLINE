import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { buildApp } from "../lib/app.js";
import { ConfigError, loadConfig, resourceName } from "../lib/config.js";
import { CONTEXT } from "./helpers.js";

function template(context: Record<string, unknown> = CONTEXT): Template {
  return Template.fromStack(buildApp({ context, env: {} }).data);
}

describe("configuration", () => {
  it("fails with a clear message when account, Region, and env are missing", () => {
    expect(() => buildApp({ context: {}, env: {} })).toThrow(ConfigError);
    expect(() => buildApp({ context: {}, env: {} })).toThrow(
      /missing account: set "-c targetAccount=\.\.\." or environment variable TARGET_ACCOUNT_ID[\s\S]*missing region[\s\S]*TARGET_REGION/,
    );
  });

  it("reads the environment when context is absent", () => {
    const cfg = loadConfig(() => undefined,
      { TARGET_ACCOUNT_ID: "222222222222", TARGET_REGION: "eu-west-1", NIGHTLINE_ENV: "prod",
        FRONTEND_ORIGIN: "https://bbs.example.org" });
    expect(cfg).toMatchObject({ account: "222222222222", region: "eu-west-1", env: "prod",
      dataRemovalPolicy: "retain", terminationProtection: true, frontendOrigin: "https://bbs.example.org",
      liveAiEnabled: false });
    expect(cfg.bedrock).toBeUndefined();
  });

  it("rejects invalid values and dev-only relaxations outside dev", () => {
    expect(() => buildApp({ context: { ...CONTEXT, targetAccount: "12345" }, env: {} })).toThrow(/12-digit/);
    expect(() => buildApp({ context: { ...CONTEXT, env: "test" }, env: {} })).toThrow(/invalid env/);
    expect(() => buildApp({ context: { ...CONTEXT, env: "prod", dataRemovalPolicy: "destroy" }, env: {} }))
      .toThrow(/only when env=dev/);
    expect(() => buildApp({ context: { ...CONTEXT, env: "staging", terminationProtection: "false" }, env: {} }))
      .toThrow(/only when env=dev/);
  });

  it("builds names as nightline-<env>-<purpose>", () => {
    expect(resourceName("staging", "main")).toBe("nightline-staging-main");
    expect(() => resourceName("dev", "Main_Table")).toThrow(ConfigError);
  });
});

describe("data stack", () => {
  it("targets the configured account and Region with the standard stack name", () => {
    const { data } = buildApp({ context: CONTEXT, env: {} });
    expect(data.stackName).toBe("nightline-dev-data");
    expect(data.account).toBe("111111111111");
    expect(data.region).toBe("us-east-1");
    expect(data.terminationProtection).toBe(true);
  });

  it("creates the on-demand table with backend keys, sparse GSIs, TTL, PITR, and protection", () => {
    const t = template();
    t.resourceCountIs("AWS::DynamoDB::Table", 1);
    const projection = { ProjectionType: "INCLUDE", NonKeyAttributes: Match.arrayWith(["postId", "content", "status"]) };
    t.hasResourceProperties("AWS::DynamoDB::Table", {
      TableName: "nightline-dev-main",
      BillingMode: "PAY_PER_REQUEST",
      KeySchema: [{ AttributeName: "PK", KeyType: "HASH" }, { AttributeName: "SK", KeyType: "RANGE" }],
      GlobalSecondaryIndexes: [
        { IndexName: "BoardRoots", Projection: projection,
          KeySchema: [{ AttributeName: "GSI1PK", KeyType: "HASH" }, { AttributeName: "GSI1SK", KeyType: "RANGE" }] },
        { IndexName: "ThreadReplies", Projection: projection,
          KeySchema: [{ AttributeName: "GSI2PK", KeyType: "HASH" }, { AttributeName: "GSI2SK", KeyType: "RANGE" }] },
      ],
      TimeToLiveSpecification: { AttributeName: "ttl", Enabled: true },
      PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
      DeletionProtectionEnabled: true,
      // SSEEnabled=false is DynamoDB's AWS-owned key (still encrypted at rest; no KMS key).
      SSESpecification: { SSEEnabled: false },
    });
    const indexes = Object.values(t.findResources("AWS::DynamoDB::Table"))[0].Properties.GlobalSecondaryIndexes;
    expect(indexes.map((i: { IndexName: string }) => i.IndexName)).toEqual(["BoardRoots", "ThreadReplies"]);
  });

  it("retains the table by default and destroys only with explicit dev context", () => {
    template().hasResource("AWS::DynamoDB::Table", { DeletionPolicy: "Retain", UpdateReplacePolicy: "Retain" });
    template({ ...CONTEXT, dataRemovalPolicy: "destroy" })
      .hasResource("AWS::DynamoDB::Table", { DeletionPolicy: "Delete" });
  });

  it("tags the table with Project, Environment, Owner, and ManagedBy", () => {
    template({ ...CONTEXT, env: "staging" }).hasResourceProperties("AWS::DynamoDB::Table", {
      Tags: Match.arrayWith([
        { Key: "Environment", Value: "staging" },
        { Key: "ManagedBy", Value: "cdk" },
        { Key: "Owner", Value: "dines" },
        { Key: "Project", Value: "nightline" },
      ]),
    });
  });

  it("outputs the table name and ARN without cross-stack exports", () => {
    const outputs = template().findOutputs("*");
    expect(Object.keys(outputs).sort()).toEqual(["TableArn", "TableName"]);
    for (const output of Object.values(outputs)) expect(output.Export).toBeUndefined();
  });

  it("does not hardcode an account ID in the template", () => {
    const body = JSON.stringify(template().toJSON());
    expect(body).not.toMatch(/\b\d{12}\b/);
  });
});
