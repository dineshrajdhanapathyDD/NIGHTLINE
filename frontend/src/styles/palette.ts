/**
 * NIGHTLINE colour palette (Requirements 14.1, 14.3).
 *
 * These hex values are the single source for `tokens.css` (which repeats them
 * as `--color-*` theme variables) and for the WCAG contrast tests.
 */
export const palette = {
  bg: "#050907",
  surface: "#0a120d",
  primary: "#39ff78",
  secondary: "#83c99a",
  /** Body text; same value as `secondary` so body copy and secondary accents match. */
  text: "#83c99a",
  textBright: "#e6f2ea",
  textMuted: "#789782",
  warning: "#ffbf47",
  border: "#3a8f57",
  error: "#ff6b6b",
  info: "#5fd7e6",
  focus: "#ffbf47",
} as const;

export type PaletteToken = keyof typeof palette;

/**
 * Decorative, translucent tokens for non-essential panel edges, glows, and the
 * CRT grid. They carry no meaning and are never the only boundary of a
 * control: meaningful control edges use `border` (at least 3:1).
 */
export const decorative = {
  borderSubtle: "rgb(57 255 120 / 0.18)",
  glow: "rgb(57 255 120 / 0.35)",
  glowSoft: "rgb(57 255 120 / 0.12)",
  glowWarning: "rgb(255 191 71 / 0.35)",
  grid: "rgb(57 255 120 / 0.035)",
} as const;

export type DecorativeToken = keyof typeof decorative;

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
