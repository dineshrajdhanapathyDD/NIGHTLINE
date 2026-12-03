import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { contrastRatio, palette, type PaletteToken } from "../styles/palette";

const tokensCss = readFileSync(new URL("../styles/tokens.css", import.meta.url), "utf8");

function cssName(token: PaletteToken): string {
  return `--color-${token.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
}

describe("design token contrast (WCAG 2.2 AA)", () => {
  it("matches the reference ratios for black and white", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrastRatio("#777777", "#777777")).toBe(1);
  });

  const textTokens: PaletteToken[] = ["primary", "secondary", "text", "textBright", "textMuted", "error", "info"];
  const surfaces: PaletteToken[] = ["bg", "surface"];

  for (const surface of surfaces) {
    it.each(textTokens)(`normal text %s on ${surface} is at least 4.5:1`, (fg) => {
      expect(contrastRatio(palette[fg], palette[surface])).toBeGreaterThanOrEqual(4.5);
    });

    it.each<PaletteToken>(["border", "focus"])(`boundary %s on ${surface} is at least 3:1`, (fg) => {
      expect(contrastRatio(palette[fg], palette[surface])).toBeGreaterThanOrEqual(3);
    });
  }
});

describe("tokens.css", () => {
  it.each(Object.keys(palette) as PaletteToken[])("declares %s with the palette hex", (token) => {
    expect(tokensCss).toContain(`${cssName(token)}: ${palette[token]};`);
  });

  it("uses the preferred monospace stack", () => {
    expect(tokensCss).toContain(
      '--font-mono: "JetBrains Mono", "IBM Plex Mono", "Fira Code", ui-monospace, monospace;',
    );
  });

  it("provides a visible focus ring and reduced-motion handling", () => {
    expect(tokensCss).toMatch(/:focus-visible\s*\{[^}]*outline:\s*3px solid/);
    expect(tokensCss).toContain("@media (prefers-reduced-motion: reduce)");
  });
});
