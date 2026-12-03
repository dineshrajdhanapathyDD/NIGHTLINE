// Frontend stack: Amplify Hosting app and branch for the Vite build in
// `frontend/` (design 1.1, 2.1, 2.3, 14.4; requirements 15.6, 19.1).
//
// * Custom rules, in order: `/api/<*>` is proxied (200) to the HTTP API
//   endpoint so the browser stays same-origin, then the SPA fallback rewrites
//   routes without a file extension to `/index.html` (200).
// * Security headers are set on every path through the custom-headers YAML.
// * Build variables are public flags only. No secret, account ID, model ID,
//   or private endpoint is placed in the app or branch configuration.
// * Repository connection: by default the app is left unconnected. Connect the
//   repository manually in the Amplify console (or deploy a build artifact
//   manually), or pass `-c amplifyRepository=https://...` together with
//   `-c amplifyAccessTokenSecretName=<name>`; the token is then referenced
//   only through a Secrets Manager dynamic reference, never stored in the
//   template.
//
// IMPORTANT: the backend `frontendOrigin` (FRONTEND_ORIGIN, used for exact
// Origin checks and CORS) must equal the Amplify branch URL
// (https://<branch>.<appId>.amplifyapp.com) or the custom domain attached to
// it. `VITE_API_BASE_URL` is derived from the same value, so a mismatch breaks
// both the proxy path and state-changing requests.
//
// The proxy target is the backend HTTP API endpoint. Referencing it from this
// stack creates one CloudFormation export from the backend stack. cdk.json
// sets `@aws-cdk/core:defaultCrossStackReferences` to "strong" explicitly, so
// the backend cannot drop or replace the API while this stack imports it.

import { CfnOutput, SecretValue, Stack, type StackProps } from "aws-cdk-lib";
import { CfnApp, CfnBranch } from "aws-cdk-lib/aws-amplify";
import type { Construct } from "constructs";
import { ConfigError, type NightlineConfig, resourceName } from "./config.js";
import { type HeaderRule, OptionalLibrary } from "./optional-library-stack.js";

/** Monorepo application root and build output (relative to the repository root). */
export const APP_ROOT = "frontend";
export const SPA_REWRITE_SOURCE =
  "</^[^.]+$|\\.(?!(css|gif|ico|jpg|jpeg|js|json|map|mjs|png|svg|txt|webp|woff|woff2|ttf|webmanifest)$)([^.]+$)/>";

/** Restrictive CSP for the built Vite assets: no inline or eval script, same-origin API only. */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

export const SECURITY_HEADERS: ReadonlyArray<{ key: string; value: string }> = [
  { key: "Content-Security-Policy", value: CONTENT_SECURITY_POLICY },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=()" },
];

export interface FrontendStackProps extends StackProps {
  readonly config: NightlineConfig;
  /** HTTP API endpoint, e.g. `https://abc123.execute-api.us-east-1.amazonaws.com` (a token is fine). */
  readonly apiEndpoint: string;
  /** Amplify branch name. Default `main`. */
  readonly branchName?: string;
  /** Optional HTTPS repository URL. Requires `accessTokenSecretName`. */
  readonly repository?: string;
  /** Secrets Manager secret name holding the repository access token (plain SecretString). */
  readonly accessTokenSecretName?: string;
  /** Library directory override (tests); defaults to `sample-data/library`. */
  readonly libraryDir?: string;
}

const BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/;
const SECRET_NAME_PATTERN = /^[A-Za-z0-9/_+=.@-]{1,512}$/;

/** Amplify monorepo build spec: `npm ci && npm run build` in `frontend/`, output `frontend/dist`. */
export function buildSpec(extraPreBuild: readonly string[] = []): string {
  return [
    "version: 1",
    "applications:",
    `  - appRoot: ${APP_ROOT}`,
    "    frontend:",
    "      phases:",
    "        preBuild:",
    "          commands:",
    ...extraPreBuild.map((c) => `            - ${c}`),
    "            - npm ci",
    "        build:",
    "          commands:",
    "            - npm run build",
    "      artifacts:",
    "        baseDirectory: dist",
    "        files:",
    "          - '**/*'",
    "      cache:",
    "        paths:",
    "          - node_modules/**/*",
    "",
  ].join("\n");
}

/**
 * Custom-headers YAML applying the security headers to every path, in one of the two formats
 * from https://docs.aws.amazon.com/amplify/hosting/userguide/custom-header-YAML-format.html:
 *
 * * `monorepo: false` (default, unconnected app deployed by manual zip): top-level
 *   `customHeaders:`. The live dev deployment showed that monorepo-format rules are not
 *   served for a manual deployment (docs/evidence/deployment-live.md).
 * * `monorepo: true` (a repository is connected and built from `frontend/`):
 *   `applications: - appRoot: frontend` with `customHeaders:` under it.
 */
export function customHeaders(extra: readonly HeaderRule[] = [], monorepo = false): string {
  const quote = (v: string): string => `'${v.replace(/'/g, "''")}'`;
  const pad = monorepo ? "    " : "";
  const rule = (r: HeaderRule): string[] => [
    `${pad}  - pattern: ${quote(r.pattern)}`,
    `${pad}    headers:`,
    ...r.headers.flatMap((h) => [`${pad}      - key: ${quote(h.key)}`, `${pad}        value: ${quote(h.value)}`]),
  ];
  return [
    ...(monorepo ? ["applications:", `  - appRoot: ${APP_ROOT}`, "    customHeaders:"] : ["customHeaders:"]),
    ...rule({ pattern: "**", headers: SECURITY_HEADERS }),
    ...extra.flatMap(rule),
    "",
  ].join("\n");
}

export class FrontendStack extends Stack {
  readonly app: CfnApp;
  readonly branch: CfnBranch;
  /** Present only when fileLibraryEnabled is true. */
  readonly library?: OptionalLibrary;

  constructor(scope: Construct, id: string, props: FrontendStackProps) {
    super(scope, id, {
      ...props,
      env: { account: props.config.account, region: props.config.region },
      terminationProtection: props.config.terminationProtection,
      description: "NIGHTLINE frontend: Amplify Hosting app, rewrites, and security headers",
    });
    const { config } = props;
    const branchName = props.branchName ?? "main";
    if (!BRANCH_PATTERN.test(branchName)) throw new ConfigError(`invalid amplifyBranch "${branchName}"`);

    const connection = repositoryConnection(props.repository, props.accessTokenSecretName);
    // Monorepo header format and app root only when Amplify builds from a connected repository.
    const monorepo = connection.repository !== undefined;
    const renderHeaders = (extra: readonly HeaderRule[] = []): string => customHeaders(extra, monorepo);

    this.app = new CfnApp(this, "App", {
      name: resourceName(config.env, "frontend"),
      description: "NIGHTLINE terminal frontend",
      platform: "WEB",
      buildSpec: buildSpec(),
      customHeaders: renderHeaders(),
      customRules: [
        // Order matters: the API proxy must precede the SPA fallback.
        { source: "/api/<*>", target: `${props.apiEndpoint}/<*>`, status: "200" },
        { source: SPA_REWRITE_SOURCE, target: "/index.html", status: "200" },
      ],
      ...(monorepo ? { environmentVariables: [{ name: "AMPLIFY_MONOREPO_APP_ROOT", value: APP_ROOT }] } : {}),
      enableBranchAutoDeletion: false,
      ...connection,
    });

    this.branch = new CfnBranch(this, "Branch", {
      appId: this.app.attrAppId,
      branchName,
      description: `NIGHTLINE ${config.env} branch`,
      stage: config.env === "prod" ? "PRODUCTION" : "DEVELOPMENT",
      framework: "React",
      enableAutoBuild: connection.repository !== undefined,
      enablePullRequestPreview: false,
      environmentVariables: publicBuildVariables(config).map(([name, value]) => ({ name, value })),
    });

    // P2: only when -c fileLibraryEnabled=true. Adds no resources, only build/header settings.
    if (config.fileLibraryEnabled) {
      this.library = new OptionalLibrary(this, "FileLibrary", {
        app: this.app, branch: this.branch, renderHeaders, renderBuildSpec: buildSpec,
        libraryDir: props.libraryDir,
      });
    }

    new CfnOutput(this, "AmplifyAppId", { value: this.app.attrAppId, description: "Amplify app ID" });
    new CfnOutput(this, "AmplifyBranchUrl", {
      value: `https://${branchName.replace(/[^A-Za-z0-9-]/g, "-")}.${this.app.attrDefaultDomain}`,
      description: "Default branch URL; FRONTEND_ORIGIN must equal this or the custom domain",
    });
  }
}

/** Public `VITE_*` build values only. The API base is the same-origin `/api` path. */
export function publicBuildVariables(config: NightlineConfig): Array<[string, string]> {
  return [
    // The frontend config requires an absolute URL; frontendOrigin + /api is same-origin.
    ["VITE_API_BASE_URL", `${config.frontendOrigin}/api`],
    ["VITE_LOCAL_MODE", "false"],
    ["VITE_MODERATION_ENABLED", String(config.moderationEnabled)],
    ["VITE_STATUS_ENABLED", String(config.statusEnabled)],
    ["VITE_GAME_ENABLED", String(config.gameEnabled)],
    ["VITE_FILE_LIBRARY_ENABLED", "false"], // set to true by OptionalLibrary when fileLibraryEnabled
    // Public UI hint only (shows the demo form); the server still decides every demo login.
    // Added only when demo access is configured, so the default build variables are unchanged.
    ...(config.demo ? [["VITE_DEMO_ENABLED", "true"] as [string, string]] : []),
  ];
}

function repositoryConnection(repository: string | undefined, secretName: string | undefined):
  { repository?: string; accessToken?: string } {
  if (repository === undefined && secretName === undefined) return {};
  if (repository === undefined || secretName === undefined) {
    throw new ConfigError("amplifyRepository and amplifyAccessTokenSecretName must be set together");
  }
  let url: URL;
  try {
    url = new URL(repository);
  } catch {
    throw new ConfigError("invalid amplifyRepository: expected an https repository URL");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new ConfigError("invalid amplifyRepository: expected an https URL without credentials or query");
  }
  if (!SECRET_NAME_PATTERN.test(secretName)) throw new ConfigError("invalid amplifyAccessTokenSecretName");
  // Resolves to {{resolve:secretsmanager:<name>:SecretString:::}} at deploy time.
  return { repository, accessToken: SecretValue.secretsManager(secretName).unsafeUnwrap() };
}
