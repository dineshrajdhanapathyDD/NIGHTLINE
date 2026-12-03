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

export interface NightlineConfig {
  readonly account: string;
  readonly region: string;
  readonly env: NightlineEnv;
  /** RETAIN everywhere unless `dataRemovalPolicy=destroy` is set explicitly for dev. */
  readonly dataRemovalPolicy: DataRemovalPolicy;
  /** On by default; only dev may turn it off through explicit context. */
  readonly terminationProtection: boolean;
}

/** Context key and environment variable for each setting. Context wins over the environment. */
export const SETTINGS = {
  account: { context: "targetAccount", envVar: "TARGET_ACCOUNT_ID" },
  region: { context: "targetRegion", envVar: "TARGET_REGION" },
  env: { context: "env", envVar: "NIGHTLINE_ENV" },
  dataRemovalPolicy: { context: "dataRemovalPolicy" },
  terminationProtection: { context: "terminationProtection" },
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

  if (problems.length > 0) {
    throw new ConfigError(`NIGHTLINE CDK configuration error:\n  - ${problems.join("\n  - ")}`);
  }
  return {
    account: account as string,
    region: region as string,
    env: envName as NightlineEnv,
    dataRemovalPolicy,
    terminationProtection,
  };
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
