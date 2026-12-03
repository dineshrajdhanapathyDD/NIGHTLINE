#!/usr/bin/env node
import { buildApp } from "../lib/app.js";
import { ConfigError } from "../lib/config.js";

try {
  buildApp().app.synth();
} catch (error) {
  if (error instanceof ConfigError) {
    console.error(error.message);
    process.exit(1);
  }
  throw error;
}
