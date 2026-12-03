import { App, Tags } from "aws-cdk-lib";
import { BackendStack } from "./backend-stack.js";
import { type NightlineConfig, loadConfig, resourceName, standardTags } from "./config.js";
import { DataStack } from "./data-stack.js";
import { FrontendStack } from "./frontend-stack.js";
import { ASSET_DIR_CONTEXT, defaultAssetRoot } from "./lambda-bundling.js";

export interface BuildAppOptions {
  /** CDK context values (tests); the CLI's `-c` values are read from the App as usual. */
  readonly context?: Record<string, unknown>;
  /** Environment to read TARGET_ACCOUNT_ID / TARGET_REGION / NIGHTLINE_ENV / FRONTEND_ORIGIN from. */
  readonly env?: NodeJS.ProcessEnv;
}

export interface NightlineApp {
  readonly app: App;
  readonly config: NightlineConfig;
  readonly data: DataStack;
  readonly backend: BackendStack;
  readonly frontend: FrontendStack;
}

/** Build the app. Throws ConfigError before creating any stack if configuration is missing. */
export function buildApp(options: BuildAppOptions = {}): NightlineApp {
  const app = new App(options.context ? { context: options.context } : undefined);
  const config = loadConfig((key) => app.node.tryGetContext(key), options.env ?? process.env);

  for (const [key, value] of Object.entries(standardTags(config.env))) {
    Tags.of(app).add(key, value);
  }

  const data = new DataStack(app, resourceName(config.env, "data"), { config });
  const assetDir = app.node.tryGetContext(ASSET_DIR_CONTEXT);
  const backend = new BackendStack(app, resourceName(config.env, "backend"), {
    config,
    tableName: resourceName(config.env, "main"),
    assetRoot: typeof assetDir === "string" && assetDir.trim() !== "" ? assetDir : defaultAssetRoot(),
  });
  backend.addStackDependency(data, "the backend uses the main table by name");

  const optional = (key: string): string | undefined => {
    const value = app.node.tryGetContext(key);
    return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
  };
  // config.frontendOrigin must equal the Amplify branch URL or its custom domain.
  const frontend = new FrontendStack(app, resourceName(config.env, "frontend"), {
    config,
    apiEndpoint: backend.api.apiEndpoint,
    branchName: optional("amplifyBranch"),
    repository: optional("amplifyRepository"),
    accessTokenSecretName: optional("amplifyAccessTokenSecretName"),
  });
  return { app, config, data, backend, frontend };
}
