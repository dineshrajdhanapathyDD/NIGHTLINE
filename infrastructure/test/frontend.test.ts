import type { CfnElement } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { buildApp } from "../lib/app.js";
import { ConfigError } from "../lib/config.js";
import { CONTENT_SECURITY_POLICY } from "../lib/frontend-stack.js";
import { CONTEXT } from "./helpers.js";

const CONNECTED = {
  ...CONTEXT, amplifyRepository: "https://github.com/example/nightline",
  amplifyAccessTokenSecretName: "nightline-dev-amplify-token",
};

function built(context: Record<string, unknown> = CONTEXT) {
  const result = buildApp({ context, env: {} });
  return { ...result, t: Template.fromStack(result.frontend) };
}

function appProps(t: Template) {
  const apps = Object.values(t.findResources("AWS::Amplify::App"));
  expect(apps).toHaveLength(1);
  return apps[0].Properties;
}

describe("frontend stack", () => {
  it("creates one Amplify app and branch with the standard names", () => {
    const { frontend, t } = built();
    expect(frontend.stackName).toBe("nightline-dev-frontend");
    expect(frontend.account).toBe("111111111111");
    expect(frontend.region).toBe("us-east-1");
    t.resourceCountIs("AWS::Amplify::App", 1);
    t.resourceCountIs("AWS::Amplify::Branch", 1);
    t.hasResourceProperties("AWS::Amplify::App", { Name: "nightline-dev-frontend", Platform: "WEB" });
    t.hasResourceProperties("AWS::Amplify::Branch", {
      BranchName: "main", Stage: "DEVELOPMENT", EnablePullRequestPreview: false,
    });
  });

  it("proxies /api/<*> to the backend HTTP API before the SPA rewrite", () => {
    const { backend, t } = built();
    const rules = appProps(t).CustomRules;
    expect(rules).toHaveLength(2);
    expect(rules[0]).toMatchObject({ Source: "/api/<*>", Status: "200" });
    const target = JSON.stringify(rules[0].Target);
    // The target is the HTTP API endpoint imported from the backend stack.
    expect(target).toContain("Fn::ImportValue");
    const apiLogicalId = backend.getLogicalId(backend.api.node.defaultChild as CfnElement);
    expect(target).toContain(apiLogicalId);
    expect(target).toContain("/<*>");
    expect(rules[1]).toMatchObject({ Target: "/index.html", Status: "200" });
    expect(rules[1].Source).toMatch(/^<\/\^\[\^\.\]\+\$/);
  });

  it("SPA rewrite matches extensionless routes and skips asset files", () => {
    const { t } = built();
    const source: string = appProps(t).CustomRules[1].Source;
    const regex = new RegExp(source.slice(2, -2));
    for (const path of ["/", "/boards", "/threads/abc-123", "/sysop"]) expect(regex.test(path)).toBe(true);
    for (const path of ["/assets/index-abc.js", "/assets/app.css", "/favicon.ico", "/font.woff2"]) {
      expect(regex.test(path)).toBe(false);
    }
  });

  it("uses the top-level customHeaders format without a monorepo app root when unconnected", () => {
    const props = appProps(built().t);
    const headers: string = props.CustomHeaders;
    expect(headers.startsWith("customHeaders:\n  - pattern: '**'\n    headers:\n      - key: ")).toBe(true);
    expect(headers).not.toContain("applications:");
    expect(headers).not.toContain("appRoot");
    expect(headers).toContain("      - key: 'X-Content-Type-Options'\n        value: 'nosniff'");
    expect(props.EnvironmentVariables).toBeUndefined();
    expect(JSON.stringify(props)).not.toContain("AMPLIFY_MONOREPO_APP_ROOT");
  });

  it("keeps the monorepo header format and app root when a repository is connected", () => {
    const props = appProps(built(CONNECTED).t);
    const headers: string = props.CustomHeaders;
    expect(headers.startsWith(
      "applications:\n  - appRoot: frontend\n    customHeaders:\n      - pattern: '**'\n        headers:\n")).toBe(true);
    expect(headers).toContain("          - key: 'X-Content-Type-Options'\n            value: 'nosniff'");
    expect(props.EnvironmentVariables).toEqual([{ Name: "AMPLIFY_MONOREPO_APP_ROOT", Value: "frontend" }]);
  });

  it("sets the security headers on every path", () => {
    const headers: string = appProps(built().t).CustomHeaders;
    expect(headers).toContain("pattern: '**'");
    for (const expected of [
      "key: 'Content-Security-Policy'",
      "value: 'nosniff'",
      "value: 'strict-origin-when-cross-origin'",
      "key: 'Strict-Transport-Security'",
      "key: 'X-Frame-Options'",
      "value: 'DENY'",
    ]) expect(headers).toContain(expected);
    expect(CONTENT_SECURITY_POLICY).toContain("script-src 'self'");
    expect(CONTENT_SECURITY_POLICY).toContain("style-src 'self'");
    expect(CONTENT_SECURITY_POLICY).toContain("font-src 'self'");
    expect(CONTENT_SECURITY_POLICY).toContain("connect-src 'self'");
    expect(CONTENT_SECURITY_POLICY).toContain("frame-ancestors 'none'");
    expect(CONTENT_SECURITY_POLICY).not.toMatch(/unsafe-eval|unsafe-inline|\*/);
  });

  it("builds frontend/ as a monorepo app with npm ci and npm run build", () => {
    const props = appProps(built().t);
    expect(props.BuildSpec).toContain("appRoot: frontend");
    expect(props.BuildSpec).toContain("- npm ci");
    expect(props.BuildSpec).toContain("- npm run build");
    expect(props.BuildSpec).toContain("baseDirectory: dist");
  });

  it("uses only public build flags with the same-origin /api base", () => {
    const { t } = built();
    const branch = Object.values(t.findResources("AWS::Amplify::Branch"))[0].Properties;
    const vars = Object.fromEntries(
      branch.EnvironmentVariables.map((v: { Name: string; Value: string }) => [v.Name, v.Value]));
    expect(vars).toEqual({
      VITE_API_BASE_URL: "https://example.com/api",
      VITE_LOCAL_MODE: "false",
      VITE_MODERATION_ENABLED: "false",
      VITE_STATUS_ENABLED: "false",
      VITE_GAME_ENABLED: "false",
      VITE_FILE_LIBRARY_ENABLED: "false",
    });
    const all = [...branch.EnvironmentVariables, ...(appProps(t).EnvironmentVariables ?? []),
      ...(appProps(built(CONNECTED).t).EnvironmentVariables ?? [])];
    for (const { Name, Value } of all) {
      expect(Name).not.toMatch(/SECRET|TOKEN|KEY|PASSWORD|CREDENTIAL|PEPPER|BEDROCK|MODEL|ACCOUNT/i);
      expect(String(Value)).not.toMatch(/\b\d{12}\b|arn:aws|execute-api|amazonaws/);
    }
  });

  it("is unconnected by default and stores no repository token", () => {
    const { t } = built();
    const props = appProps(t);
    expect(props.Repository).toBeUndefined();
    expect(props.AccessToken).toBeUndefined();
    expect(props.OauthToken).toBeUndefined();
    t.hasResourceProperties("AWS::Amplify::Branch", { EnableAutoBuild: false });
    expect(JSON.stringify(t.toJSON())).not.toMatch(/\b\d{12}\b/);
  });

  it("references a repository token only by Secrets Manager name", () => {
    const { t } = built({
      ...CONTEXT, amplifyRepository: "https://github.com/example/nightline",
      amplifyAccessTokenSecretName: "nightline-dev-amplify-token",
    });
    const props = appProps(t);
    expect(props.Repository).toBe("https://github.com/example/nightline");
    expect(props.AccessToken).toBe("{{resolve:secretsmanager:nightline-dev-amplify-token:SecretString:::}}");
    t.hasResourceProperties("AWS::Amplify::Branch", { EnableAutoBuild: true });
    expect(() => buildApp({ context: { ...CONTEXT, amplifyRepository: "https://github.com/x/y" }, env: {} }))
      .toThrow(ConfigError);
  });

  it("tags the app and branch", () => {
    const tags = Match.arrayWith([
      { Key: "Environment", Value: "dev" }, { Key: "ManagedBy", Value: "cdk" },
      { Key: "Owner", Value: "dines" }, { Key: "Project", Value: "nightline" },
    ]);
    const { t } = built();
    t.hasResourceProperties("AWS::Amplify::App", { Tags: tags });
    t.hasResourceProperties("AWS::Amplify::Branch", { Tags: tags });
  });
});
