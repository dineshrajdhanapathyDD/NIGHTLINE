/**
 * NIGHTLINE colour palette (Requirements 14.1, 14.3).
 *
 * These hex values are the single source for `tokens.css` (which repeats them
 * as `--color-*` theme variables) and for the WCAG contrast tests.
 */
export const palette = {
  bg: "#0a0f0a",
  surface: "#111a12",
  primary: "#33ff66",
  secondary: "#ffb000",
  text: "#c8f7d0",
  textBright: "#e8f0e8",
  textMuted: "#8fb89a",
  border: "#3a8a4f",
  error: "#ff6b6b",
  info: "#5fd7e6",
  focus: "#ffb000",
} as const;

export type PaletteToken = keyof typeof palette;

function channel(value: number): number {
  const c = value / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** WCAG 2.x relative luminance of a `#rrggbb` colour. */
export function relativeLuminance(hex: string): number {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!match) throw new Error(`Expected #rrggbb colour, got ${hex}`);
  const [r, g, b] = match.slice(1).map((part) => channel(parseInt(part, 16))) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2.x contrast ratio between two `#rrggbb` colours (1 to 21). */
export function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const [hi, lo] = la >= lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}
