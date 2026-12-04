import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BUTTON_CLASS, FIELD_CLASS } from "../components/community/SafeErrorNotice";
import { contrastRatio, decorative, palette, type DecorativeToken, type PaletteToken } from "../styles/palette";

const tokensCss = readFileSync(new URL("../styles/tokens.css", import.meta.url), "utf8");

function cssName(token: PaletteToken | DecorativeToken): string {
  return `--color-${token.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
}

describe("design token contrast (WCAG 2.2 AA)", () => {
  it("matches the reference ratios for black and white", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrastRatio("#777777", "#777777")).toBe(1);
  });

  const textTokens: PaletteToken[] = [
    "primary",
    "secondary",
    "text",
    "textBright",
    "textMuted",
    "warning",
    "error",
    "info",
  ];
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

  it.each(Object.keys(decorative) as DecorativeToken[])("declares decorative %s as a translucent colour", (token) => {
    const value = decorative[token];
    expect(tokensCss).toContain(`${cssName(token)}: ${value};`);
    // Decorative tokens are partly transparent, so they can never pass for a
    // meaningful control boundary; those use `border` (checked above).
    const alpha = /\/\s*([0-9.]+)\)$/.exec(value)?.[1];
    expect(alpha).toBeDefined();
    expect(Number(alpha)).toBeLessThan(1);
  });

  it("does not use decorative tokens as control borders in the shared control classes", () => {
    expect(BUTTON_CLASS).toContain("border-border");
    expect(BUTTON_CLASS).not.toContain("border-subtle");
    expect(FIELD_CLASS).toContain("border-border");
    expect(FIELD_CLASS).not.toContain("border-subtle");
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
