// Deployment configuration, naming, and tagging for the NIGHTLINE CDK app
// (design 2.2, 2.3, 14.1).
//
// Target account and Region are required explicit values. There are no
// defaults in source, and nothing here reads CDK_DEFAULT_ACCOUNT or the
// caller's credentials, so synth never needs AWS access.

export const PROJECT = "nightline";
export const OWNER = "dines";
export const ENVIRONMENTS = ["dev", "staging", "prod"] as const;
export type NightlineEnv = (typeof ENVIRONMENTS)[number];

export type DataRemovalPolicy = "retain" | "destroy";

/**
 * Bedrock target for the Sysop role (design 10.2, 14.3). Present only when a
 * model or inference-profile identifier is supplied through context.
 */
export interface BedrockConfig {
  /** Exact identifier injected as BEDROCK_MODEL_ID. */
  readonly modelId: string;
  readonly kind: "foundation-model" | "inference-profile" | "application-inference-profile";
  /** Identifier part of the model or profile ARN. */
  readonly resourceId: string;
  /** Foundation model that actually runs (same as resourceId for a foundation model). */
  readonly foundationModelId: string;
  /** Regions where the foundation model may run: the target Region, or the profile's Regions. */
  readonly modelRegions: readonly string[];
}

export interface NightlineConfig {
  readonly account: string;
  readonly region: string;
  readonly env: NightlineEnv;
  /** RETAIN everywhere unless `dataRemovalPolicy=destroy` is set explicitly for dev. */
  readonly dataRemovalPolicy: DataRemovalPolicy;
  /** On by default; only dev may turn it off through explicit context. */
  readonly terminationProtection: boolean;
  /** Exact browser origin for CORS and Origin checks. Required; never a wildcard. */
  readonly frontendOrigin: string;
  /** LIVE_AI_ENABLED. Default false; true requires a Bedrock model identifier. */
  readonly liveAiEnabled: boolean;
  /** Undefined means no Bedrock permission anywhere. */
  readonly bedrock?: BedrockConfig;
  /**
   * P1 moderation (`-c moderationEnabled=true`). Default false. Only when true:
   * the ReportsByStatus GSI, the moderation function/role/routes, PATCH in CORS,
   * and MODERATION_ENABLED=true on that function.
   */
  readonly moderationEnabled: boolean;
  /**
   * P2 curated file library (`-c fileLibraryEnabled=true`). Default false. Only
   * when true: the Amplify build copies the allowlisted files to `/library/`,
   * the per-file download headers are added, and VITE_FILE_LIBRARY_ENABLED=true.
   */
  readonly fileLibraryEnabled: boolean;
  /** P1 status screen (`-c statusEnabled=true`). Default false. Sets STATUS_ENABLED and VITE_STATUS_ENABLED. */
  readonly statusEnabled: boolean;
  /** P1 CODEBREAKER (`-c gameEnabled=true`). Default false. Sets GAME_ENABLED and VITE_GAME_ENABLED. */
  readonly gameEnabled: boolean;
  /** Optional demo access. Undefined (the default) means demo is off and nothing is granted. */
  readonly demo?: DemoConfig;
  /** Optional public NIGHTLINE_VERSION. */
  readonly version?: string;
}

/**
 * Server-configured demo access (design 9.2; security steering "Demo access").
 * Holds handles, roles, and a parameter reference only, never a credential value.
 */
export interface DemoConfig {
  readonly nonPrivilegedEnabled: boolean;
  readonly privilegedEnabled: boolean;
  /** Comma-separated handles for DEMO_HANDLE_ALLOWLIST. */
  readonly handleAllowlist: string;
  /** JSON object handle -> member|moderator for DEMO_HANDLE_ROLE_MAP. */
  readonly handleRoleMap: string;
  /** Exact reference to the moderator credential; present only with privilegedEnabled. */
  readonly credential?: DemoCredential;
}

export interface DemoCredential {
  /** Value of DEMO_CREDENTIAL_PARAMETER: an SSM parameter name or ARN, or a Secrets Manager secret ARN. */
  readonly parameter: string;
  readonly service: "ssm" | "secretsmanager";
  /**
   * For SSM, the parameter path after `parameter/` (the ARN is built from the
   * target partition, Region, and account). For Secrets Manager, the full ARN.
   */
  readonly resource: string;
  /** Customer managed KMS key ARN for an SSM SecureString (kms:Decrypt via SSM only). */
  readonly kmsKeyArn?: string;
}

/** Context key and environment variable for each setting. Context wins over the environment. */
export const SETTINGS = {
  account: { context: "targetAccount", envVar: "TARGET_ACCOUNT_ID" },
  region: { context: "targetRegion", envVar: "TARGET_REGION" },
  env: { context: "env", envVar: "NIGHTLINE_ENV" },
  frontendOrigin: { context: "frontendOrigin", envVar: "FRONTEND_ORIGIN" },
  dataRemovalPolicy: { context: "dataRemovalPolicy" },
  terminationProtection: { context: "terminationProtection" },
  liveAiEnabled: { context: "liveAiEnabled", envVar: "LIVE_AI_ENABLED" },
  bedrockModelId: { context: "bedrockModelId", envVar: "BEDROCK_MODEL_ID" },
  /** Comma-separated Regions an inference profile routes to (required for profiles). */
  bedrockProfileRegions: { context: "bedrockProfileRegions" },
  /** Foundation model behind an application inference profile (required for those). */
  bedrockUnderlyingModelId: { context: "bedrockUnderlyingModelId" },
  version: { context: "nightlineVersion", envVar: "NIGHTLINE_VERSION" },
  /** Context only: a backend MODERATION_ENABLED in the shell must not change infrastructure. */
  moderationEnabled: { context: "moderationEnabled" },
  /** Context only, for the same reason as moderationEnabled. */
  fileLibraryEnabled: { context: "fileLibraryEnabled" },
  statusEnabled: { context: "statusEnabled" },
  gameEnabled: { context: "gameEnabled" },
  /** Demo access: context only, so backend DEMO_* values in the shell never change infrastructure. */
  demoAuthEnabled: { context: "demoAuthEnabled" },
  demoNonPrivilegedEnabled: { context: "demoNonPrivilegedEnabled" },
  demoPrivilegedEnabled: { context: "demoPrivilegedEnabled" },
  demoHandleAllowlist: { context: "demoHandleAllowlist" },
  demoHandleRoleMap: { context: "demoHandleRoleMap" },
  /** Parameter name or ARN only, never a credential value. */
  demoCredentialParameter: { context: "demoCredentialParameter" },
  /** Only for an SSM SecureString encrypted with a customer managed key (aws/ssm needs no grant). */
  demoCredentialKmsKeyArn: { context: "demoCredentialKmsKeyArn" },
} as const;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const ACCOUNT_PATTERN = /^\d{12}$/;
const REGION_PATTERN = /^[a-z]{2}(-[a-z]+)+-\d{1,2}$/;
const NAME_PART_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

type ContextReader = (key: string) => unknown;

function readValue(context: ContextReader, env: NodeJS.ProcessEnv, contextKey: string,
                   envVar?: string): string | undefined {
  const fromContext = context(contextKey);
  if (fromContext !== undefined && fromContext !== null && String(fromContext).trim() !== "") {
    return String(fromContext).trim();
  }
  const fromEnv = envVar ? env[envVar] : undefined;
  return fromEnv !== undefined && fromEnv.trim() !== "" ? fromEnv.trim() : undefined;
}

function howToSet(contextKey: string, envVar?: string): string {
  return envVar ? `"-c ${contextKey}=..." or environment variable ${envVar}` : `"-c ${contextKey}=..."`;
}

/**
 * Resolve and validate configuration. Throws one ConfigError that lists every
 * problem, so a missing account or Region fails synth with a clear message.
 */
export function loadConfig(context: ContextReader, env: NodeJS.ProcessEnv): NightlineConfig {
  const problems: string[] = [];
  const required = (key: "account" | "region" | "env"): string | undefined => {
    const s = SETTINGS[key];
    const value = readValue(context, env, s.context, s.envVar);
    if (value === undefined) problems.push(`missing ${key}: set ${howToSet(s.context, s.envVar)}`);
    return value;
  };

  const account = required("account");
  const region = required("region");
  const envName = required("env");

  if (account !== undefined && !ACCOUNT_PATTERN.test(account)) {
    problems.push("invalid account: expected a 12-digit AWS account ID");
  }
  if (region !== undefined && !REGION_PATTERN.test(region)) {
    problems.push(`invalid region "${region}": expected an AWS Region code such as eu-west-1`);
  }
  if (envName !== undefined && !(ENVIRONMENTS as readonly string[]).includes(envName)) {
    problems.push(`invalid env "${envName}": expected one of ${ENVIRONMENTS.join(", ")}`);
  }

  const removalRaw = readValue(context, env, SETTINGS.dataRemovalPolicy.context) ?? "retain";
  let dataRemovalPolicy: DataRemovalPolicy = "retain";
  if (removalRaw === "retain" || removalRaw === "destroy") {
    dataRemovalPolicy = removalRaw;
    if (removalRaw === "destroy" && envName !== "dev") {
      problems.push("dataRemovalPolicy=destroy is allowed only when env=dev");
    }
  } else {
    problems.push(`invalid dataRemovalPolicy "${removalRaw}": expected retain or destroy`);
  }

  const protectionRaw = readValue(context, env, SETTINGS.terminationProtection.context) ?? "true";
  let terminationProtection = true;
  if (protectionRaw === "true" || protectionRaw === "false") {
    terminationProtection = protectionRaw === "true";
    if (!terminationProtection && envName !== "dev") {
      problems.push("terminationProtection=false is allowed only when env=dev");
    }
  } else {
    problems.push(`invalid terminationProtection "${protectionRaw}": expected true or false`);
  }

  const originRaw = readValue(context, env, SETTINGS.frontendOrigin.context, SETTINGS.frontendOrigin.envVar);
  if (originRaw === undefined) {
    problems.push(`missing frontendOrigin: set ${howToSet(SETTINGS.frontendOrigin.context, SETTINGS.frontendOrigin.envVar)}`);
  } else {
    const originProblem = validateOrigin(originRaw, envName);
    if (originProblem) problems.push(originProblem);
  }

  const liveRaw = readValue(context, env, SETTINGS.liveAiEnabled.context, SETTINGS.liveAiEnabled.envVar) ?? "false";
  let liveAiEnabled = false;
  if (liveRaw === "true" || liveRaw === "false") {
    liveAiEnabled = liveRaw === "true";
  } else {
    problems.push(`invalid liveAiEnabled "${liveRaw}": expected true or false`);
  }

  const modelId = readValue(context, env, SETTINGS.bedrockModelId.context, SETTINGS.bedrockModelId.envVar);
  let bedrock: BedrockConfig | undefined;
  if (modelId !== undefined && region !== undefined && account !== undefined) {
    bedrock = parseBedrock(modelId, account, region,
      readValue(context, env, SETTINGS.bedrockProfileRegions.context),
      readValue(context, env, SETTINGS.bedrockUnderlyingModelId.context), problems);
  }
  if (liveAiEnabled && modelId === undefined) {
    problems.push("liveAiEnabled=true requires bedrockModelId (no default model)");
  }

  const moderationRaw = readValue(context, env, SETTINGS.moderationEnabled.context) ?? "false";
  let moderationEnabled = false;
  if (moderationRaw === "true" || moderationRaw === "false") {
    moderationEnabled = moderationRaw === "true";
  } else {
    problems.push(`invalid moderationEnabled "${moderationRaw}": expected true or false`);
  }

  const libraryRaw = readValue(context, env, SETTINGS.fileLibraryEnabled.context) ?? "false";
  let fileLibraryEnabled = false;
  if (libraryRaw === "true" || libraryRaw === "false") {
    fileLibraryEnabled = libraryRaw === "true";
  } else {
    problems.push(`invalid fileLibraryEnabled "${libraryRaw}": expected true or false`);
  }

  const flag = (key: keyof typeof SETTINGS): boolean => {
    const raw = readValue(context, env, SETTINGS[key].context) ?? "false";
    if (raw === "true" || raw === "false") return raw === "true";
    problems.push(`invalid ${SETTINGS[key].context}: expected true or false`);
    return false;
  };
  const statusEnabled = flag("statusEnabled");
  const gameEnabled = flag("gameEnabled");
  const demo = account !== undefined && region !== undefined
    ? parseDemo((key) => readValue(context, env, SETTINGS[key].context), flag, account, region, problems)
    : undefined;

  const version = readValue(context, env, SETTINGS.version.context, SETTINGS.version.envVar);
  if (version !== undefined && !VERSION_PATTERN.test(version)) {
    problems.push("invalid nightlineVersion: use up to 40 letters, digits, '.', '_', '+', or '-'");
  }

  if (problems.length > 0) {
    throw new ConfigError(`NIGHTLINE CDK configuration error:\n  - ${problems.join("\n  - ")}`);
  }
  return {
    account: account as string,
    region: region as string,
    env: envName as NightlineEnv,
    dataRemovalPolicy,
    terminationProtection,
    frontendOrigin: originRaw as string,
    liveAiEnabled,
    moderationEnabled,
    fileLibraryEnabled,
    statusEnabled,
    gameEnabled,
    ...(demo ? { demo } : {}),
    ...(bedrock ? { bedrock } : {}),
    ...(version ? { version } : {}),
  };
}

const VERSION_PATTERN = /^[A-Za-z0-9._+-]{1,40}$/;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Mirrors backend/shared/config.py `validate_origin`. Returns a problem or undefined. */
export function validateOrigin(value: string, envName: string | undefined): string | undefined {
  if (value.includes("*")) return "invalid frontendOrigin: must be an exact origin, not a wildcard";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "invalid frontendOrigin: not a valid origin";
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || !url.hostname) {
    return "invalid frontendOrigin: must use http or https with a host";
  }
  // `new URL` normalizes; the exact string must already be a bare origin.
  if (url.origin !== value || url.username || url.password) {
    return "invalid frontendOrigin: must contain only scheme, host, and optional port (no path or trailing slash)";
  }
  if (url.protocol === "http:" && (envName === "prod" || !LOCAL_HOSTS.has(url.hostname))) {
    return "invalid frontendOrigin: must use https outside local development";
  }
  return undefined;
}

const MODEL_ID_PATTERN = /^[A-Za-z0-9._:/-]{1,2048}$/;
const FOUNDATION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/;
// Same geographic prefixes as backend/services/model_verification.py.
const PROFILE_PREFIX_PATTERN = /^(us|eu|apac|us-gov|ca|jp|au|global)\.[A-Za-z0-9]/;
const BEDROCK_ARN_PATTERN = new RegExp(
  "^arn:aws[a-z-]*:bedrock:(?<region>[a-z0-9-]*):(?<account>\\d{12})?:"
  + "(?<kind>foundation-model|inference-profile|application-inference-profile)/(?<resource>[A-Za-z0-9._:-]+)$");

/**
 * Resolve the exact Bedrock resources for a model or inference-profile identifier.
 * Inference profiles need their Regions listed explicitly so the IAM policy can
 * name each underlying foundation-model ARN instead of using a Region wildcard.
 */
export function parseBedrock(modelId: string, account: string, region: string, profileRegionsRaw: string | undefined,
                             underlyingRaw: string | undefined, problems: string[]): BedrockConfig | undefined {
  const before = problems.length;
  if (!MODEL_ID_PATTERN.test(modelId)) {
    problems.push("invalid bedrockModelId: unexpected characters");
    return undefined;
  }
  let kind: BedrockConfig["kind"];
  let resourceId: string;
  if (modelId.startsWith("arn:")) {
    const match = BEDROCK_ARN_PATTERN.exec(modelId);
    if (!match?.groups) {
      problems.push("invalid bedrockModelId: expected a Bedrock foundation-model or inference-profile ARN");
      return undefined;
    }
    const g = match.groups;
    if (g.region && g.region !== region) problems.push("invalid bedrockModelId: ARN Region differs from targetRegion");
    if (g.account && g.account !== account) problems.push("invalid bedrockModelId: ARN account differs from targetAccount");
    kind = g.kind as BedrockConfig["kind"];
    resourceId = g.resource;
  } else if (PROFILE_PREFIX_PATTERN.test(modelId)) {
    kind = "inference-profile";
    resourceId = modelId;
  } else {
    kind = "foundation-model";
    resourceId = modelId;
  }
  if (!FOUNDATION_ID_PATTERN.test(resourceId)) problems.push("invalid bedrockModelId: unexpected identifier");

  let foundationModelId = kind === "foundation-model" ? resourceId
    : kind === "inference-profile" ? resourceId.slice(resourceId.indexOf(".") + 1) : "";
  if (underlyingRaw !== undefined) {
    if (kind === "foundation-model") problems.push("bedrockUnderlyingModelId applies only to inference profiles");
    else if (!FOUNDATION_ID_PATTERN.test(underlyingRaw)) problems.push("invalid bedrockUnderlyingModelId");
    else foundationModelId = underlyingRaw;
  }
  if (!foundationModelId) {
    problems.push("bedrockUnderlyingModelId is required for an application inference profile");
  }

  let modelRegions: string[] = [region];
  if (kind === "foundation-model") {
    if (profileRegionsRaw !== undefined) problems.push("bedrockProfileRegions applies only to inference profiles");
  } else if (profileRegionsRaw === undefined) {
    problems.push("bedrockProfileRegions is required for an inference profile "
      + "(comma-separated Regions the profile routes to, including targetRegion)");
  } else {
    modelRegions = [...new Set(profileRegionsRaw.split(",").map((r) => r.trim()).filter(Boolean))].sort();
    if (modelRegions.some((r) => !REGION_PATTERN.test(r))) problems.push("invalid bedrockProfileRegions");
    if (!modelRegions.includes(region)) problems.push("bedrockProfileRegions must include targetRegion");
  }
  if (problems.length > before) return undefined;
  return { modelId, kind, resourceId, foundationModelId, modelRegions };
}

// Same handle rule as backend/models/validation.py and shared/config.py HANDLE_RE.
const DEMO_HANDLE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{2,19}$/;
const DEMO_ROLES = new Set(["member", "moderator"]);
// SSM parameter names: optional leading "/", letters, digits, and _ . - / (no wildcards).
const SSM_NAME_PATTERN = /^\/?[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/;
const SSM_ARN_PATTERN = /^arn:aws[a-z-]*:ssm:(?<region>[a-z0-9-]+):(?<account>\d{12}):parameter\/(?<name>[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*)$/;
// Full secret ARN including the 6-character suffix, so the grant matches exactly. Only the
// `arn:aws:secretsmanager:` prefix, which backend/shared/secrets.py routes to Secrets Manager.
const SECRET_ARN_PATTERN = /^arn:aws:secretsmanager:(?<region>[a-z0-9-]+):(?<account>\d{12}):secret:[A-Za-z0-9/_+=.@-]+-[A-Za-z0-9]{6}$/;
const KMS_KEY_ARN_PATTERN = /^arn:aws[a-z-]*:kms:(?<region>[a-z0-9-]+):(?<account>\d{12}):key\/[A-Za-z0-9-]{1,128}$/;
const DEMO_KEYS = ["demoNonPrivilegedEnabled", "demoPrivilegedEnabled", "demoHandleAllowlist", "demoHandleRoleMap",
  "demoCredentialParameter", "demoCredentialKmsKeyArn"] as const;

/**
 * Demo access settings. Undefined unless `demoAuthEnabled=true`; any other demo
 * key without it is an error, so a half-configured demo never deploys. Problem
 * messages name the setting but never repeat its value.
 */
export function parseDemo(read: (key: keyof typeof SETTINGS) => string | undefined,
                          flag: (key: keyof typeof SETTINGS) => boolean, account: string, region: string,
                          problems: string[]): DemoConfig | undefined {
  if (!flag("demoAuthEnabled")) {
    const stray = DEMO_KEYS.filter((k) => read(k) !== undefined && read(k) !== "false");
    if (stray.length > 0) problems.push(`${stray.join(", ")} require demoAuthEnabled=true`);
    return undefined;
  }
  const before = problems.length;
  const nonPrivilegedEnabled = flag("demoNonPrivilegedEnabled");
  const privilegedEnabled = flag("demoPrivilegedEnabled");
  if (!nonPrivilegedEnabled && !privilegedEnabled) {
    problems.push("demoAuthEnabled=true requires demoNonPrivilegedEnabled=true or demoPrivilegedEnabled=true");
  }

  const handles = (read("demoHandleAllowlist") ?? "").split(",").map((h) => h.trim()).filter(Boolean);
  if (handles.length === 0) problems.push("demoAuthEnabled=true requires demoHandleAllowlist");
  if (handles.some((h) => !DEMO_HANDLE_PATTERN.test(h))) problems.push("invalid demoHandleAllowlist: handles must match the handle rule");
  const allowed = new Set(handles.map((h) => h.toLowerCase()));

  const roleMapRaw = read("demoHandleRoleMap");
  let roles: string[] = [];
  if (roleMapRaw === undefined) {
    problems.push("demoAuthEnabled=true requires demoHandleRoleMap");
  } else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(roleMapRaw);
    } catch {
      parsed = undefined;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      problems.push("invalid demoHandleRoleMap: expected a JSON object of handle to member or moderator");
    } else {
      const entries = Object.entries(parsed as Record<string, unknown>);
      if (entries.some(([h, r]) => typeof r !== "string" || !DEMO_ROLES.has(r) || !allowed.has(h.toLowerCase()))) {
        problems.push("invalid demoHandleRoleMap: every handle must be allowlisted and map to member or moderator");
      }
      roles = entries.map(([, r]) => String(r));
    }
  }
  if (privilegedEnabled && !roles.includes("moderator")) {
    problems.push("demoPrivilegedEnabled=true requires a moderator entry in demoHandleRoleMap");
  }
  if (nonPrivilegedEnabled && !roles.includes("member")) {
    problems.push("demoNonPrivilegedEnabled=true requires a member entry in demoHandleRoleMap");
  }

  const parameter = read("demoCredentialParameter");
  const kmsKeyArn = read("demoCredentialKmsKeyArn");
  let credential: DemoCredential | undefined;
  if (privilegedEnabled && parameter === undefined) {
    problems.push("demoPrivilegedEnabled=true requires demoCredentialParameter (a parameter name or ARN)");
  } else if (!privilegedEnabled && (parameter !== undefined || kmsKeyArn !== undefined)) {
    problems.push("demoCredentialParameter and demoCredentialKmsKeyArn apply only with demoPrivilegedEnabled=true");
  } else if (parameter !== undefined) {
    credential = parseDemoCredential(parameter, kmsKeyArn, account, region, problems);
  }
  if (problems.length > before) return undefined;
  return {
    nonPrivilegedEnabled, privilegedEnabled, handleAllowlist: handles.join(","), handleRoleMap: roleMapRaw as string,
    ...(credential ? { credential } : {}),
  };
}

function parseDemoCredential(parameter: string, kmsKeyArn: string | undefined, account: string, region: string,
                             problems: string[]): DemoCredential | undefined {
  const sameTarget = (g: Record<string, string> | undefined, what: string): boolean => {
    if (g?.region !== region || g?.account !== account) {
      problems.push(`${what} must be in targetAccount and targetRegion`);
      return false;
    }
    return true;
  };
  let credential: DemoCredential | undefined;
  const secret = SECRET_ARN_PATTERN.exec(parameter);
  const ssmArn = SSM_ARN_PATTERN.exec(parameter);
  if (secret) {
    if (sameTarget(secret.groups, "demoCredentialParameter")) {
      credential = { parameter, service: "secretsmanager", resource: parameter };
    }
  } else if (ssmArn) {
    if (sameTarget(ssmArn.groups, "demoCredentialParameter")) {
      credential = { parameter, service: "ssm", resource: ssmArn.groups!.name! };
    }
  } else if (!parameter.startsWith("arn:") && parameter.length <= 1011 && SSM_NAME_PATTERN.test(parameter)) {
    credential = { parameter, service: "ssm", resource: parameter.replace(/^\//, "") };
  } else {
    problems.push("invalid demoCredentialParameter: expected an SSM parameter name or ARN, or a full Secrets Manager "
      + "secret ARN (a reference, never the credential itself)");
  }
  if (kmsKeyArn !== undefined) {
    const key = KMS_KEY_ARN_PATTERN.exec(kmsKeyArn);
    if (credential?.service !== "ssm") {
      problems.push("demoCredentialKmsKeyArn applies only to an SSM SecureString demoCredentialParameter");
    } else if (!key) {
      problems.push("invalid demoCredentialKmsKeyArn: expected a KMS key ARN (key/<id>)");
    } else if (sameTarget(key.groups, "demoCredentialKmsKeyArn") && credential) {
      credential = { ...credential, kmsKeyArn };
    }
  }
  return credential;
}

/** `nightline-<env>-<purpose>`; lowercase letters, digits, and single hyphens only. */
export function resourceName(env: NightlineEnv, purpose: string): string {
  if (!NAME_PART_PATTERN.test(purpose)) {
    throw new ConfigError(`invalid resource purpose "${purpose}": use lowercase letters, digits, and hyphens`);
  }
  return `${PROJECT}-${env}-${purpose}`;
}

export function standardTags(env: NightlineEnv): Record<string, string> {
  return { Project: PROJECT, Environment: env, Owner: OWNER, ManagedBy: "cdk" };
}
