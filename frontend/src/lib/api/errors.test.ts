import { describe, expect, it } from "vitest";
import { ApiError, isRetryableReadError, parseRetryAfter, parseSafeError } from "./errors";

describe("parseSafeError", () => {
  it("keeps code, message, requestId, fields, and Retry-After from a valid envelope", () => {
    const headers = new Headers({ "Retry-After": "7", "X-Request-Id": "req-1" });
    const error = parseSafeError(
      400,
      {
        error: {
          code: "ROOT_POST_REQUIRED",
          message: "Use the root post ID.",
          requestId: "req-1",
          fields: { postId: "Use 018f47a2-7c31-7d52-a0a4-6f5b7d72c001" },
        },
      },
      headers,
    );
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      kind: "http",
      status: 400,
      code: "ROOT_POST_REQUIRED",
      message: "Use the root post ID.",
      requestId: "req-1",
      fields: { postId: "Use 018f47a2-7c31-7d52-a0a4-6f5b7d72c001" },
      retryAfter: 7,
    });
  });

  it("replaces a malformed envelope with a generic message and the header request ID", () => {
    const error = parseSafeError(
      503,
      { message: "Table nightline-prod failed: ProvisionedThroughputExceeded" },
      new Headers({ "X-Request-Id": "req-2" }),
    );
    expect(error.code).toBe("UNKNOWN_ERROR");
    expect(error.status).toBe(503);
    expect(error.requestId).toBe("req-2");
    expect(error.message).not.toContain("nightline-prod");
  });

  it("does not trust the message of an unknown code", () => {
    const error = parseSafeError(500, {
      error: { code: "SOMETHING_NEW", message: "internal detail", requestId: "req-3" },
    });
    expect(error.code).toBe("UNKNOWN_ERROR");
    expect(error.message).not.toBe("internal detail");
    expect(error.requestId).toBe("req-3");
  });

  it("rejects envelopes with non-string field guidance", () => {
    const error = parseSafeError(400, {
      error: { code: "VALIDATION_ERROR", message: "Bad", requestId: "r", fields: { title: 5 } },
    });
    expect(error.code).toBe("UNKNOWN_ERROR");
    expect(error.fields).toBeUndefined();
  });
});

describe("parseRetryAfter", () => {
  it("parses delta-seconds and HTTP-dates", () => {
    const now = Date.parse("2026-12-02T10:00:00Z");
    expect(parseRetryAfter("3", now)).toBe(3);
    expect(parseRetryAfter("Wed, 02 Dec 2026 10:00:05 GMT", now)).toBe(5);
    expect(parseRetryAfter("Wed, 02 Dec 2026 09:00:00 GMT", now)).toBe(0);
  });

  it("returns null for absent or invalid values", () => {
    expect(parseRetryAfter(null)).toBeNull();
    expect(parseRetryAfter("-1")).toBeNull();
    expect(parseRetryAfter("1.5")).toBeNull();
    expect(parseRetryAfter("soon")).toBeNull();
  });
});

describe("isRetryableReadError", () => {
  const http = (status: number, code: ApiError["code"]) =>
    new ApiError({ kind: "http", status, code, message: "m" });

  it("retries network, 429, and retryable 503 only", () => {
    expect(isRetryableReadError(new ApiError({ kind: "network", status: 0, code: "NETWORK_ERROR", message: "m" }))).toBe(true);
    expect(isRetryableReadError(http(429, "RATE_LIMITED"))).toBe(true);
    expect(isRetryableReadError(http(503, "DEPENDENCY_UNAVAILABLE"))).toBe(true);
    expect(isRetryableReadError(http(400, "VALIDATION_ERROR"))).toBe(false);
    expect(isRetryableReadError(http(401, "UNAUTHENTICATED"))).toBe(false);
    expect(isRetryableReadError(http(404, "NOT_FOUND"))).toBe(false);
    expect(isRetryableReadError(new ApiError({ kind: "aborted", status: 0, code: "ABORTED", message: "m" }))).toBe(false);
  });
});
