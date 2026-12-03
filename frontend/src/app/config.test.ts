import { describe, expect, it } from "vitest";
import { parseConfig, type AppConfig } from "./config";

function ok(env: Record<string, unknown>): AppConfig {
  const result = parseConfig(env);
  if (!result.ok) throw new Error(`expected valid config: ${result.errors.join("; ")}`);
  return result.config;
}

function errors(env: Record<string, unknown>): readonly string[] {
  const result = parseConfig(env);
  if (result.ok) throw new Error("expected invalid config");
  return result.errors;
}

describe("parseConfig", () => {
  it("defaults to Local_Mode with all flags off when env is empty", () => {
    expect(ok({})).toEqual({
      apiBaseUrl: null,
      localMode: true,
      moderationEnabled: false,
      statusEnabled: false,
      gameEnabled: false,
      fileLibraryEnabled: false,
      demoEnabled: false,
    });
  });

  it("treats blank API URL as absent", () => {
    expect(ok({ VITE_API_BASE_URL: "   " }).localMode).toBe(true);
  });

  it("uses the API when a valid https URL is given and strips trailing slashes", () => {
    const config = ok({ VITE_API_BASE_URL: "https://api.example.test/v1/" });
    expect(config.localMode).toBe(false);
    expect(config.apiBaseUrl).toBe("https://api.example.test/v1");
  });

  it("allows http only for localhost", () => {
    expect(ok({ VITE_API_BASE_URL: "http://localhost:3000" }).apiBaseUrl).toBe("http://localhost:3000");
    expect(errors({ VITE_API_BASE_URL: "http://api.example.test" })[0]).toMatch(/https/);
  });

  it("rejects malformed URLs, embedded credentials, and query strings", () => {
    expect(errors({ VITE_API_BASE_URL: "not a url" })[0]).toMatch(/absolute URL/);
    expect(errors({ VITE_API_BASE_URL: "https://u:p@api.example.test" })[0]).toMatch(/credentials/);
    expect(errors({ VITE_API_BASE_URL: "https://api.example.test?key=1" })[0]).toMatch(/query/);
  });

  it("honours an explicit VITE_LOCAL_MODE=true even when an API URL is set", () => {
    const config = ok({ VITE_API_BASE_URL: "https://api.example.test", VITE_LOCAL_MODE: "true" });
    expect(config.localMode).toBe(true);
    expect(config.apiBaseUrl).toBeNull();
  });

  it("rejects VITE_LOCAL_MODE=false without an API URL", () => {
    expect(errors({ VITE_LOCAL_MODE: "false" })[0]).toMatch(/requires VITE_API_BASE_URL/);
  });

  it("parses feature flags case-insensitively and accepts boolean values", () => {
    const config = ok({
      VITE_MODERATION_ENABLED: "TRUE",
      VITE_STATUS_ENABLED: "1",
      VITE_GAME_ENABLED: true,
      VITE_FILE_LIBRARY_ENABLED: "off",
    });
    expect(config.moderationEnabled).toBe(true);
    expect(config.statusEnabled).toBe(true);
    expect(config.gameEnabled).toBe(true);
    expect(config.fileLibraryEnabled).toBe(false);
  });

  it("parses VITE_DEMO_ENABLED like the other flags and defaults it to false", () => {
    expect(ok({}).demoEnabled).toBe(false);
    expect(ok({ VITE_DEMO_ENABLED: "" }).demoEnabled).toBe(false);
    expect(ok({ VITE_DEMO_ENABLED: "On" }).demoEnabled).toBe(true);
    expect(ok({ VITE_DEMO_ENABLED: true }).demoEnabled).toBe(true);
    expect(ok({ VITE_DEMO_ENABLED: "no" }).demoEnabled).toBe(false);
    expect(errors({ VITE_DEMO_ENABLED: "sometimes" })).toEqual(['VITE_DEMO_ENABLED must be "true" or "false".']);
  });

  it("reports every invalid flag instead of guessing", () => {
    const result = errors({ VITE_GAME_ENABLED: "maybe", VITE_STATUS_ENABLED: 3 });
    expect(result).toHaveLength(2);
    expect(result.join(" ")).toMatch(/VITE_GAME_ENABLED/);
    expect(result.join(" ")).toMatch(/VITE_STATUS_ENABLED/);
  });
});
