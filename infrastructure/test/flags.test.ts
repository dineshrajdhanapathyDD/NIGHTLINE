// Feature and demo switches (audit fixes): statusEnabled, gameEnabled, moderationEnabled on
// the Amplify branch, optional demo access, and the verify-model maintenance permissions.
// Every flag is checked off (default and explicit false) and on.

import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { buildApp } from "../lib/app.js";
import { CONTEXT } from "./helpers.js";

type Statement = { Action: string | string[]; Resource: unknown; Effect: string; Condition?: unknown };
type Resources = Record<string, { Type: string; Properties?: Record<string, any> }>;

const asList = <T>(value: T | T[]): T[] => (Array.isArray(value) ? value : [value]);

const cache = new Map<string, { backend: Template; frontend: Template; data: Template }>();
function synth(context: Record<string, unknown> = {}) {
  const key = JSON.stringify(context);
  let t = cache.get(key);
  if (!t) {
    const app = buildApp({ context: { ...CONTEXT, ...context }, env: {} });
    t = { backend: Template.fromStack(app.backend), frontend: Template.fromStack(app.frontend),
      data: Template.fromStack(app.data) };
    cache.set(key, t);
  }
  return t;
}
const resources = (t: Template) => t.toJSON().Resources as Resources;

function functionsByName(t: Template): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  for (const fn of Object.values(t.findResources("AWS::Lambda::Function"))) {
    out[fn.Properties.FunctionName as string] = fn.Properties.Environment.Variables;
  }
  return out;
}

function branchVars(t: Template): Record<string, string> {
  const branch = Object.values(t.findResources("AWS::Amplify::Branch"))[0]!;
  return Object.fromEntries((branch.Properties.EnvironmentVariables as Array<{ Name: string; Value: string }>)
    .map((v) => [v.Name, v.Value]));
}

function statementsByRole(t: Template): Record<string, Statement[]> {
  const roles = t.findResources("AWS::IAM::Role");
  const out: Record<string, Statement[]> = {};
  for (const policy of Object.values(t.findResources("AWS::IAM::Policy"))) {
    for (const ref of policy.Properties.Roles as Array<{ Ref: string }>) {
      const name = roles[ref.Ref]!.Properties.RoleName as string;
      (out[name] ??= []).push(...(policy.Properties.PolicyDocument.Statement as Statement[]));
    }
  }
  return out;
}

function expectNoScanOrWildcards(t: Template): void {
  for (const statements of Object.values(statementsByRole(t))) {
    for (const s of statements) {
      for (const action of asList(s.Action)) {
        expect(action).not.toContain("*");
        expect(action).not.toBe("dynamodb:Scan");
      }
      // Log-stream access is granted via the log group's GetAtt Arn (":*" resolves at deploy time).
      expect(JSON.stringify(s.Resource)).not.toContain("*");
    }
  }
}

const IDENTITY_FUNCTIONS = ["nightline-dev-session", "nightline-dev-community-read", "nightline-dev-community-write",
  "nightline-dev-sysop"];
const SSM_DEMO = {
  demoAuthEnabled: "true", demoNonPrivilegedEnabled: "true", demoPrivilegedEnabled: "true",
  demoHandleAllowlist: "DemoMember,DemoMod", demoHandleRoleMap: JSON.stringify({ DemoMember: "member", DemoMod: "moderator" }),
  demoCredentialParameter: "/nightline/dev/demo-credential",
};
const SECRET_ARN = "arn:aws:secretsmanager:us-east-1:111111111111:secret:nightline-dev-demo-credential-AbC123";
const KMS_ARN = "arn:aws:kms:us-east-1:111111111111:key/1234abcd-12ab-34cd-56ef-1234567890ab";

// ------------------------------------------------------------------ defaults

describe("defaults: every new switch off", () => {
  it("is identical to explicit false for statusEnabled, gameEnabled, and demoAuthEnabled", () => {
    const explicit = synth({ statusEnabled: "false", gameEnabled: "false", demoAuthEnabled: "false" });
    for (const stack of ["data", "backend", "frontend"] as const) {
      expect(explicit[stack].toJSON()).toEqual(synth()[stack].toJSON());
    }
  });

  it("keeps every flag false on the functions and the branch, with no demo values or grants", () => {
    const { backend, frontend } = synth();
    for (const vars of Object.values(functionsByName(backend))) {
      for (const key of ["STATUS_ENABLED", "GAME_ENABLED", "MODERATION_ENABLED", "DEMO_AUTH_ENABLED",
        "DEMO_NON_PRIVILEGED_ENABLED", "DEMO_PRIVILEGED_ENABLED"]) expect(vars[key], key).toBe("false");
      for (const key of ["DEMO_HANDLE_ALLOWLIST", "DEMO_HANDLE_ROLE_MAP", "DEMO_CREDENTIAL_PARAMETER"]) {
        expect(vars[key], key).toBeUndefined();
      }
    }
    expect(branchVars(frontend)).toEqual({
      VITE_API_BASE_URL: "https://example.com/api", VITE_LOCAL_MODE: "false", VITE_MODERATION_ENABLED: "false",
      VITE_STATUS_ENABLED: "false", VITE_GAME_ENABLED: "false", VITE_FILE_LIBRARY_ENABLED: "false",
    });
    const body = JSON.stringify(backend.toJSON());
    expect(body).not.toMatch(/ssm:GetParameter|kms:Decrypt|DemoCredential|bedrock:/);
    expectNoScanOrWildcards(backend);
  });

  it("rejects values other than true or false", () => {
    for (const key of ["statusEnabled", "gameEnabled", "demoAuthEnabled"]) {
      expect(() => buildApp({ context: { ...CONTEXT, [key]: "yes" }, env: {} })).toThrow(new RegExp(`invalid ${key}`));
    }
  });

  it("ignores backend-style environment variables (context only)", () => {
    const { config } = buildApp({ context: CONTEXT, env: { STATUS_ENABLED: "true", GAME_ENABLED: "true",
      DEMO_AUTH_ENABLED: "true", DEMO_CREDENTIAL_PARAMETER: "/x" } });
    expect([config.statusEnabled, config.gameEnabled, config.demo]).toEqual([false, false, undefined]);
  });
});

// ------------------------------------------------------------------ status, game, moderation

describe("statusEnabled and gameEnabled on", () => {
  it.each([["statusEnabled", "STATUS_ENABLED", "VITE_STATUS_ENABLED"],
    ["gameEnabled", "GAME_ENABLED", "VITE_GAME_ENABLED"]])("%s sets %s and %s only", (key, backendVar, viteVar) => {
    const on = synth({ [key]: "true" });
    for (const vars of Object.values(functionsByName(on.backend))) expect(vars[backendVar]).toBe("true");
    expect(branchVars(on.frontend)[viteVar]).toBe("true");
    // Same resource set; only that flag's values differ.
    const strip = (t: Template, names: string[]) => JSON.stringify(t.toJSON())
      .replace(new RegExp(`"(${names.join("|")})":"(true|false)"`, "g"), "")
      .replace(new RegExp(`\\{"Name":"${viteVar}","Value":"(true|false)"\\}`, "g"), "");
    expect(strip(on.backend, [backendVar])).toBe(strip(synth().backend, [backendVar]));
    expect(strip(on.frontend, [])).toBe(strip(synth().frontend, []));
    expect(on.data.toJSON()).toEqual(synth().data.toJSON());
    expectNoScanOrWildcards(on.backend);
  });
});

describe("moderationEnabled on the Amplify branch", () => {
  it("sets VITE_MODERATION_ENABLED=true only when moderationEnabled", () => {
    expect(branchVars(synth({ moderationEnabled: "true" }).frontend).VITE_MODERATION_ENABLED).toBe("true");
    expect(branchVars(synth({ moderationEnabled: "false" }).frontend).VITE_MODERATION_ENABLED).toBe("false");
  });

  it("all P1/P2 flags on together keep exact IAM", () => {
    const all = synth({ moderationEnabled: "true", statusEnabled: "true", gameEnabled: "true", fileLibraryEnabled: "true" });
    const vars = branchVars(all.frontend);
    for (const key of ["VITE_MODERATION_ENABLED", "VITE_STATUS_ENABLED", "VITE_GAME_ENABLED", "VITE_FILE_LIBRARY_ENABLED"]) {
      expect(vars[key], key).toBe("true");
    }
    expect(vars.VITE_DEMO_ENABLED).toBeUndefined();
    expectNoScanOrWildcards(all.backend);
  });
});

// ------------------------------------------------------------------ demo access

describe("demo access", () => {
  it("non-privileged only: env on identity functions, nothing on maintenance, no new grants", () => {
    const { backend, frontend } = synth({ demoAuthEnabled: "true", demoNonPrivilegedEnabled: "true",
      demoHandleAllowlist: "DemoMember", demoHandleRoleMap: JSON.stringify({ DemoMember: "member" }) });
    const fns = functionsByName(backend);
    for (const name of IDENTITY_FUNCTIONS) {
      expect(fns[name], name).toMatchObject({ DEMO_AUTH_ENABLED: "true", DEMO_NON_PRIVILEGED_ENABLED: "true",
        DEMO_PRIVILEGED_ENABLED: "false", DEMO_HANDLE_ALLOWLIST: "DemoMember",
        DEMO_HANDLE_ROLE_MAP: "{\"DemoMember\":\"member\"}" });
      expect(fns[name]!.DEMO_CREDENTIAL_PARAMETER).toBeUndefined();
    }
    expect(fns["nightline-dev-maintenance"]).toMatchObject({ DEMO_AUTH_ENABLED: "false" });
    expect(fns["nightline-dev-maintenance"]!.DEMO_HANDLE_ALLOWLIST).toBeUndefined();
    expect(JSON.stringify(backend.toJSON())).not.toMatch(/ssm:GetParameter|kms:Decrypt|DemoCredential/);
    expect(Object.keys(resources(backend)).sort()).toEqual(Object.keys(resources(synth().backend)).sort());
    expect(branchVars(frontend).VITE_DEMO_ENABLED).toBe("true");
  });

  it("privileged with an SSM parameter name: ssm:GetParameter on that exact ARN for the session role only", () => {
    const { backend } = synth(SSM_DEMO);
    const byRole = statementsByRole(backend);
    const reads = Object.entries(byRole).flatMap(([role, s]) =>
      s.filter((x) => asList(x.Action).includes("ssm:GetParameter")).map((x) => ({ role, x })));
    expect(reads).toHaveLength(1);
    expect(reads[0]!.role).toBe("nightline-dev-session-role");
    expect(asList(reads[0]!.x.Action)).toEqual(["ssm:GetParameter"]);
    const arn = JSON.stringify(reads[0]!.x.Resource);
    expect(arn).toContain(":ssm:");
    expect(arn).toContain(":parameter/nightline/dev/demo-credential\"");
    expect(arn).not.toContain("parameter//");
    expect(JSON.stringify(backend.toJSON())).not.toMatch(/kms:Decrypt/);
    for (const name of [...IDENTITY_FUNCTIONS]) {
      expect(functionsByName(backend)[name]!.DEMO_CREDENTIAL_PARAMETER).toBe("/nightline/dev/demo-credential");
    }
    expect(functionsByName(backend)["nightline-dev-maintenance"]!.DEMO_CREDENTIAL_PARAMETER).toBeUndefined();
    expectNoScanOrWildcards(backend);
  });

  it("privileged with a Secrets Manager ARN: GetSecretValue on that exact ARN for the session role only", () => {
    const { backend } = synth({ ...SSM_DEMO, demoCredentialParameter: SECRET_ARN });
    const byRole = statementsByRole(backend);
    const matching = Object.entries(byRole).filter(([, s]) => JSON.stringify(s).includes(SECRET_ARN));
    expect(matching.map(([r]) => r)).toEqual(["nightline-dev-session-role"]);
    const statement = matching[0]![1].find((s) => JSON.stringify(s.Resource).includes(SECRET_ARN))!;
    expect(asList(statement.Action)).toEqual(["secretsmanager:GetSecretValue"]);
    expect(statement.Resource).toEqual(SECRET_ARN);
    expect(JSON.stringify(backend.toJSON())).not.toMatch(/ssm:GetParameter|kms:Decrypt/);
    expectNoScanOrWildcards(backend);
  });

  it("customer managed key: kms:Decrypt on that key, only via SSM in the target Region", () => {
    const { backend } = synth({ ...SSM_DEMO, demoCredentialKmsKeyArn: KMS_ARN });
    const kms = Object.entries(statementsByRole(backend)).flatMap(([role, s]) =>
      s.filter((x) => asList(x.Action).includes("kms:Decrypt")).map((x) => ({ role, x })));
    expect(kms).toHaveLength(1);
    expect(kms[0]!.role).toBe("nightline-dev-session-role");
    expect(kms[0]!.x.Resource).toEqual(KMS_ARN);
    expect(JSON.stringify(kms[0]!.x.Condition)).toMatch(/"kms:ViaService":\{"Fn::Join":\["",\["ssm\.",\{"Ref":"AWS::Region"\},"\.amazonaws\.com"\]\]\}/);
    expectNoScanOrWildcards(backend);
  });

  it("rejects incomplete or unsafe demo settings without echoing values", () => {
    const bad: Array<[Record<string, string>, RegExp]> = [
      [{ demoHandleAllowlist: "DemoMember" }, /require demoAuthEnabled=true/],
      [{ demoCredentialParameter: "/x" }, /require demoAuthEnabled=true/],
      [{ demoAuthEnabled: "true" }, /requires demoNonPrivilegedEnabled=true or demoPrivilegedEnabled=true/],
      [{ ...SSM_DEMO, demoCredentialParameter: undefined as unknown as string }, /requires demoCredentialParameter/],
      [{ ...SSM_DEMO, demoHandleRoleMap: JSON.stringify({ Other: "moderator" }) }, /every handle must be allowlisted/],
      [{ ...SSM_DEMO, demoHandleRoleMap: JSON.stringify({ DemoMod: "admin" }) }, /member or moderator/],
      [{ ...SSM_DEMO, demoHandleRoleMap: "not json" }, /invalid demoHandleRoleMap/],
      [{ ...SSM_DEMO, demoHandleAllowlist: "x,DemoMod" }, /invalid demoHandleAllowlist/],
      [{ ...SSM_DEMO, demoCredentialParameter: "/nightline/*" }, /invalid demoCredentialParameter/],
      [{ ...SSM_DEMO, demoCredentialParameter: "hunter2 secret value!" }, /invalid demoCredentialParameter/],
      [{ ...SSM_DEMO, demoCredentialParameter: "arn:aws:secretsmanager:us-east-1:111111111111:secret:short" },
        /invalid demoCredentialParameter/],
      [{ ...SSM_DEMO, demoCredentialParameter: SECRET_ARN.replace("us-east-1", "eu-west-1") },
        /must be in targetAccount and targetRegion/],
      [{ ...SSM_DEMO, demoCredentialParameter: "arn:aws:ssm:us-east-1:222222222222:parameter/x" },
        /must be in targetAccount and targetRegion/],
      [{ ...SSM_DEMO, demoCredentialParameter: SECRET_ARN, demoCredentialKmsKeyArn: KMS_ARN }, /applies only to an SSM/],
      [{ ...SSM_DEMO, demoCredentialKmsKeyArn: "arn:aws:kms:us-east-1:111111111111:key/*" }, /invalid demoCredentialKmsKeyArn/],
      [{ ...SSM_DEMO, demoPrivilegedEnabled: "false" }, /apply only with demoPrivilegedEnabled=true/],
    ];
    for (const [extra, message] of bad) {
      const context = { ...CONTEXT, ...extra };
      let error: unknown;
      try {
        buildApp({ context, env: {} });
      } catch (e) {
        error = e;
      }
      expect(error, JSON.stringify(extra)).toBeInstanceOf(Error);
      const text = (error as Error).message;
      expect(text).toMatch(message);
      expect(text).not.toContain("hunter2");
      expect(text).not.toContain("DemoMod");
    }
  });

  it("accepts an SSM parameter ARN in the target account and Region", () => {
    const arn = "arn:aws:ssm:us-east-1:111111111111:parameter/nightline/dev/demo-credential";
    const { backend } = synth({ ...SSM_DEMO, demoCredentialParameter: arn });
    const read = Object.values(statementsByRole(backend)).flat()
      .find((s) => asList(s.Action).includes("ssm:GetParameter"))!;
    expect(JSON.stringify(read.Resource)).toContain(":parameter/nightline/dev/demo-credential\"");
    expect(functionsByName(backend)["nightline-dev-session"]!.DEMO_CREDENTIAL_PARAMETER).toBe(arn);
  });
});

// ------------------------------------------------------------------ verify-model

describe("maintenance verify-model permissions", () => {
  const model = "anthropic.example-model-v1:0";

  it("foundation model: GetFoundationModel on that model only plus PutItem, and the env the job reads", () => {
    const { backend } = synth({ liveAiEnabled: "true", bedrockModelId: model });
    const statements = statementsByRole(backend)["nightline-dev-maintenance-role"]!;
    const bedrock = statements.filter((s) => asList(s.Action).some((a) => a.startsWith("bedrock:")));
    expect(bedrock).toHaveLength(1);
    expect(asList(bedrock[0]!.Action)).toEqual(["bedrock:GetFoundationModel"]);
    const arn = JSON.stringify(bedrock[0]!.Resource);
    expect(arn).toContain(`:bedrock:us-east-1::foundation-model/${model}`);
    expect(statements.some((s) => asList(s.Action).join() === "dynamodb:PutItem"
      && JSON.stringify(s.Resource).includes("table/nightline-dev-main\""))).toBe(true);
    expect(JSON.stringify(statements)).not.toMatch(/InvokeModel/);
    const vars = functionsByName(backend)["nightline-dev-maintenance"]!;
    expect(vars.BEDROCK_MODEL_ID).toBe(model);
    expect(vars.LIVE_AI_ENABLED).toBe("true");
    // AWS_REGION is reserved and set by Lambda to the deployment Region, which is targetRegion.
    expect(vars.AWS_REGION).toBeUndefined();
    expect(buildApp({ context: { ...CONTEXT, liveAiEnabled: "true", bedrockModelId: model }, env: {} })
      .backend.region).toBe("us-east-1");
    expectNoScanOrWildcards(backend);
  });

  it("inference profile: adds GetInferenceProfile on that profile only", () => {
    const { backend } = synth({ liveAiEnabled: "true", bedrockModelId: `us.${model}`,
      bedrockProfileRegions: "us-east-1,us-west-2" });
    const bedrock = statementsByRole(backend)["nightline-dev-maintenance-role"]!
      .filter((s) => asList(s.Action).some((a) => a.startsWith("bedrock:")));
    expect(bedrock.map((s) => asList(s.Action).join()).sort())
      .toEqual(["bedrock:GetFoundationModel", "bedrock:GetInferenceProfile"]);
    const profile = bedrock.find((s) => asList(s.Action).includes("bedrock:GetInferenceProfile"))!;
    expect(JSON.stringify(profile.Resource)).toContain(`:inference-profile/us.${model}`);
    const foundation = bedrock.find((s) => asList(s.Action).includes("bedrock:GetFoundationModel"))!;
    expect(JSON.stringify(foundation.Resource)).toContain(`:bedrock:us-east-1::foundation-model/${model}`);
    expect(JSON.stringify(foundation.Resource)).not.toContain("us-west-2");
    expectNoScanOrWildcards(backend);
  });

  it("no model configured: no Bedrock permission on any role", () => {
    expect(JSON.stringify(synth().backend.toJSON())).not.toContain("bedrock:");
  });
});
