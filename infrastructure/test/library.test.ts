import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { buildApp } from "../lib/app.js";
import { ConfigError } from "../lib/config.js";
import { LIBRARY_COPY_COMMAND, defaultLibraryDir, loadLibraryManifest } from "../lib/optional-library-stack.js";
import { CONTEXT } from "./helpers.js";

const LIBRARY_DIR = defaultLibraryDir();
const SCRIPT = join(LIBRARY_DIR, "manifest.mjs");

function runCheck(root?: string) {
  return spawnSync(process.execPath, [SCRIPT, ...(root ? ["--root", root] : [])], { encoding: "utf8" });
}

function copyLibrary(): string {
  const dir = mkdtempSync(join(tmpdir(), "nightline-library-"));
  cpSync(LIBRARY_DIR, dir, { recursive: true });
  return dir;
}

function templates(extra: Record<string, unknown> = {}) {
  const { data, backend, frontend } = buildApp({ context: { ...CONTEXT, ...extra }, env: {} });
  return {
    data: Template.fromStack(data).toJSON(),
    backend: Template.fromStack(backend).toJSON(),
    frontend: Template.fromStack(frontend),
  };
}

const manifest = JSON.parse(readFileSync(join(LIBRARY_DIR, "manifest.json"), "utf8")) as {
  files: Array<{ fileId: string; contentType: string; downloadName: string; href: string }>;
};

describe("library manifest check script", () => {
  it("passes for the committed manifest and files", () => {
    const result = runCheck();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("library manifest OK");
  });

  it("fails when a file changes or an unlisted file appears", () => {
    const tampered = copyLibrary();
    appendFileSync(join(tampered, "files", `${manifest.files[0]!.fileId}.txt`), "x");
    const changed = runCheck(tampered);
    expect(changed.status).toBe(1);
    expect(changed.stderr).toMatch(/byteSize .* != actual|sha256 out of date/);

    const extra = copyLibrary();
    writeFileSync(join(extra, "files", "unlisted.txt"), "not allowlisted\n");
    const unlisted = runCheck(extra);
    expect(unlisted.status).toBe(1);
    expect(unlisted.stderr).toContain("files/unlisted.txt is not in the manifest");
  });
});

describe("optional file library construct", () => {
  it("is off by default and leaves every template unchanged", () => {
    const base = templates();
    const off = templates({ fileLibraryEnabled: "false" });
    expect(off.frontend.toJSON()).toEqual(base.frontend.toJSON());
    expect(off.backend).toEqual(base.backend);
    expect(off.data).toEqual(base.data);
    expect(JSON.stringify(base.frontend.toJSON())).not.toContain("/library/");
    expect(JSON.stringify(base.frontend.toJSON())).not.toContain("attachment");
  });

  const expectLibraryRules = (headers: string, pad: string) => {
    expect(headers).toContain(`${pad}  - pattern: '**'`);
    for (const file of manifest.files) {
      const block = headers.slice(headers.indexOf(`${pad}  - pattern: '${file.href}'\n${pad}    headers:`));
      expect(file.href).toBe(`/library/${file.fileId}.txt`);
      expect(block).toContain(`${pad}      - key: 'Content-Type'\n${pad}        value: '${file.contentType}'`);
      expect(block).toContain(`${pad}      - key: 'Content-Disposition'\n${pad}        value: 'attachment; filename="${file.downloadName}"'`);
      expect(block).toContain(`${pad}      - key: 'X-Content-Type-Options'\n${pad}        value: 'nosniff'`);
    }
    expect(headers.match(/pattern: '\/library\//g)).toHaveLength(manifest.files.length);
  };

  it("emits library header rules in the top-level customHeaders format when unconnected", () => {
    const on = templates({ fileLibraryEnabled: "true" });
    const app = Object.values(on.frontend.findResources("AWS::Amplify::App"))[0]!.Properties;
    const headers: string = app.CustomHeaders;
    expect(headers.startsWith("customHeaders:\n")).toBe(true);
    expect(headers).not.toContain("appRoot");
    expectLibraryRules(headers, "");
    expect(app.EnvironmentVariables).toBeUndefined();
  });

  it("emits library header rules in the monorepo format when a repository is connected", () => {
    const on = templates({
      fileLibraryEnabled: "true", amplifyRepository: "https://github.com/example/nightline",
      amplifyAccessTokenSecretName: "nightline-dev-amplify-token",
    });
    const app = Object.values(on.frontend.findResources("AWS::Amplify::App"))[0]!.Properties;
    const headers: string = app.CustomHeaders;
    expect(headers.startsWith("applications:\n  - appRoot: frontend\n    customHeaders:\n")).toBe(true);
    expectLibraryRules(headers, "    ");
    expect(app.EnvironmentVariables).toEqual([{ Name: "AMPLIFY_MONOREPO_APP_ROOT", Value: "frontend" }]);
  });

  it("adds exact per-file download headers, the build copy step, and the UI flag only when enabled", () => {
    const on = templates({ fileLibraryEnabled: "true" });
    const app = Object.values(on.frontend.findResources("AWS::Amplify::App"))[0]!.Properties;
    expectLibraryRules(app.CustomHeaders, "");

    const spec: string = app.BuildSpec;
    expect(spec.indexOf(`- ${LIBRARY_COPY_COMMAND}`)).toBeGreaterThan(-1);
    expect(spec.indexOf(`- ${LIBRARY_COPY_COMMAND}`)).toBeLessThan(spec.indexOf("- npm ci"));

    const branch = Object.values(on.frontend.findResources("AWS::Amplify::Branch"))[0]!.Properties;
    const vars = Object.fromEntries(
      branch.EnvironmentVariables.map((v: { Name: string; Value: string }) => [v.Name, v.Value]));
    expect(vars.VITE_FILE_LIBRARY_ENABLED).toBe("true");
    expect(vars.VITE_MODERATION_ENABLED).toBe("false");
  });

  it("creates no storage, IAM, or other resources and leaves the backend and data stacks unchanged", () => {
    const base = templates();
    const on = templates({ fileLibraryEnabled: "true" });
    const types = (t: Template) => Object.values(t.toJSON().Resources as Record<string, { Type: string }>)
      .map((r) => r.Type).sort();
    expect(types(on.frontend)).toEqual(types(base.frontend));
    expect(types(on.frontend)).toEqual(["AWS::Amplify::App", "AWS::Amplify::Branch"]);
    const json = JSON.stringify(on.frontend.toJSON());
    expect(json).not.toMatch(/AWS::S3::|AWS::IAM::|s3:Put|s3:Delete|AWS::Lambda::/);
    expect(on.backend).toEqual(base.backend);
    expect(on.data).toEqual(base.data);
  });

  it("rejects an invalid flag value", () => {
    expect(() => buildApp({ context: { ...CONTEXT, fileLibraryEnabled: "yes" }, env: {} })).toThrow(ConfigError);
  });

  it("rejects path-like IDs, unsafe download names, and stale hashes at synth", () => {
    const mutate = (change: (entry: Record<string, unknown>) => void): string => {
      const dir = copyLibrary();
      const path = join(dir, "manifest.json");
      const m = JSON.parse(readFileSync(path, "utf8"));
      change(m.files[0]);
      writeFileSync(path, JSON.stringify(m));
      return dir;
    };
    expect(loadLibraryManifest(LIBRARY_DIR)).toHaveLength(manifest.files.length);
    expect(() => loadLibraryManifest(mutate((e) => { e.fileId = "../../frontend/index"; }))).toThrow(/invalid fileId/);
    expect(() => loadLibraryManifest(mutate((e) => { e.downloadName = "evil\".html"; }))).toThrow(/downloadName/);
    expect(() => loadLibraryManifest(mutate((e) => { e.contentType = "text/html"; }))).toThrow(/contentType/);
    expect(() => loadLibraryManifest(mutate((e) => { e.sha256 = "0".repeat(64); }))).toThrow(/out of date/);
  });
});
