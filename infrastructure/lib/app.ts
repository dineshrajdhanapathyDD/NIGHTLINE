import { App, Tags } from "aws-cdk-lib";
import { type NightlineConfig, loadConfig, resourceName, standardTags } from "./config.js";
import { DataStack } from "./data-stack.js";

export interface BuildAppOptions {
  /** CDK context values (tests); the CLI's `-c` values are read from the App as usual. */
  readonly context?: Record<string, unknown>;
  /** Environment to read TARGET_ACCOUNT_ID / TARGET_REGION / NIGHTLINE_ENV from. */
  readonly env?: NodeJS.ProcessEnv;
}

export interface NightlineApp {
  readonly app: App;
  readonly config: NightlineConfig;
  readonly data: DataStack;
}

/** Build the app. Throws ConfigError before creating any stack if configuration is missing. */
export function buildApp(options: BuildAppOptions = {}): NightlineApp {
  const app = new App(options.context ? { context: options.context } : undefined);
  const config = loadConfig((key) => app.node.tryGetContext(key), options.env ?? process.env);

  for (const [key, value] of Object.entries(standardTags(config.env))) {
    Tags.of(app).add(key, value);
  }

  const data = new DataStack(app, resourceName(config.env, "data"), { config });
  return { app, config, data };
}
