import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { isNewActivity, NEW_WINDOW_MS, newestTimestamp } from "./activity";

const BASE = Date.parse("2025-03-09T22:58:03.444Z");
const iso = (ms: number) => new Date(ms).toISOString();

describe("newestTimestamp", () => {
  it("returns the newest valid timestamp and ignores null or invalid values", () => {
    expect(newestTimestamp([iso(BASE - 1000), null, "not a date", iso(BASE), undefined])).toBe(BASE);
    expect(newestTimestamp([null, "nope"])).toBeNull();
    expect(newestTimestamp([])).toBeNull();
  });
});

describe("isNewActivity", () => {
  it("is true within 24 hours of the reference and false outside it", () => {
    expect(isNewActivity(iso(BASE), BASE)).toBe(true);
    expect(isNewActivity(iso(BASE - NEW_WINDOW_MS), BASE)).toBe(true);
    expect(isNewActivity(iso(BASE - NEW_WINDOW_MS - 1), BASE)).toBe(false);
    expect(isNewActivity(null, BASE)).toBe(false);
    expect(isNewActivity(iso(BASE), null)).toBe(false);
  });

  it("only marks items whose own timestamp is within the window of the newest item", () => {
    const offsets = fc.array(fc.integer({ min: 0, max: 10 * NEW_WINDOW_MS }), { minLength: 1, maxLength: 30 });
    fc.assert(
      fc.property(offsets, (values) => {
        const stamps = values.map((offset) => iso(BASE - offset));
        const reference = newestTimestamp(stamps);
        const newest = Math.min(...values);
        stamps.forEach((stamp, i) => {
          expect(isNewActivity(stamp, reference)).toBe(values[i]! - newest <= NEW_WINDOW_MS);
        });
      }),
      { numRuns: 100 },
    );
  });
});
