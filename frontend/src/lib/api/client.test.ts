import { describe, expect, it, vi } from "vitest";
import { parseConfig } from "../../app/config";
import {
  createApiClient,
  createApiClientFromConfig,
  createLatestRequest,
  createMutationIntent,
  type FetchLike,
  type Sleep,
} from "./client";
import { ApiError } from "./errors";

const ROOT_ID = "018f47a2-7c31-7d52-a0a4-6f5b7d72c001";

const rootPost = {
  postId: ROOT_ID,
  boardId: "TECH_TALK",
  threadId: ROOT_ID,
  handle: "NightOwl_7",
  title: "Preserving a terminal workflow",
  content: "Which keyboard-first habits still hold up well?",
  createdAt: "2026-12-02T10:20:30.123Z",
  updatedAt: "2026-12-02T10:20:30.123Z",
  status: "active",
};

const boardsBody = {
  boards: [
    {
      boardId: "TECH_TALK",
      name: "Tech Talk",
      description: "Hardware and software",
      threadCount: 3,
      messageCount: 9,
      latestActivityAt: "2026-12-02T10:20:30.123Z",
    },
  ],
  unavailable: [],
};

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "X-Request-Id": "req-test", ...headers },
  });
}

function safeError(status: number, code: string, headers: Record<string, string> = {}): Response {
  return json(status, { error: { code, message: `safe ${code}`, requestId: "req-err" } }, headers);
}

function setup(...responses: Array<Response | Error>) {
  const queue = [...responses];
  const fetch = vi.fn<FetchLike>(async () => {
    const next = queue.shift();
    if (next === undefined) throw new Error("unexpected fetch");
    if (next instanceof Error) throw next;
    return next;
  });
  const sleep = vi.fn<Sleep>(async () => {});
  const client = createApiClient({ baseUrl: "/api/", fetch, sleep, random: () => 0.5 });
  return { client, fetch, sleep };
}

function headersOf(fetch: ReturnType<typeof setup>["fetch"], call = 0): Record<string, string> {
  return fetch.mock.calls[call]?.[1].headers as Record<string, string>;
}

async function rejection(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    return error as ApiError;
  }
  throw new Error("expected rejection");
}

describe("request basics", () => {
  it("sends credentialed JSON GETs and returns parsed data", async () => {
    const { client, fetch } = setup(json(200, boardsBody));
    const result = await client.listBoards();
    expect(result.boards[0]?.boardId).toBe("TECH_TALK");
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("/api/boards");
    expect(init).toMatchObject({ method: "GET", credentials: "include", cache: "no-store" });
    expect(headersOf(fetch)).toEqual({ Accept: "application/json" });
  });

  it("encodes path segments and query parameters", async () => {
    const { client, fetch } = setup(
      json(200, { post: rootPost, replies: [], page: { hasMore: false, nextCursor: null } }),
      json(200, { results: [], page: { hasMore: false, nextCursor: null }, search: { partial: false, truncated: false, reason: null } }),
    );
    await client.getThread(ROOT_ID, { limit: 50, cursor: "a/b+c" });
    await client.search({ q: "terminal keyboard", boardId: "TECH_TALK" });
    expect(fetch.mock.calls[0]?.[0]).toBe(`/api/posts/${ROOT_ID}?cursor=a%2Fb%2Bc&limit=50`);
    expect(fetch.mock.calls[1]?.[0]).toBe("/api/search?q=terminal+keyboard&boardId=TECH_TALK");
  });

  it("returns undefined for 204 logout", async () => {
    const { client, fetch } = setup(new Response(null, { status: 204 }));
    await expect(client.deleteCurrentSession()).resolves.toBeUndefined();
    expect(fetch.mock.calls[0]?.[1].method).toBe("DELETE");
  });

  it("sends a JSON body with Content-Type for POST", async () => {
    const { client, fetch } = setup(
      json(201, { session: { handle: "NightOwl_7", role: "guest", expiresAt: "2026-12-03T10:15:30.123Z" } }),
    );
    await client.createSession({ handle: "NightOwl_7", accountType: "guest" });
    expect(headersOf(fetch)["Content-Type"]).toBe("application/json");
    expect(JSON.parse(fetch.mock.calls[0]?.[1].body as string)).toEqual({ accountType: "guest", handle: "NightOwl_7" });
  });

  it("returns null from config in Local_Mode and a client otherwise", () => {
    const local = parseConfig({});
    const remote = parseConfig({ VITE_API_BASE_URL: "https://bbs.example/api" });
    if (!local.ok || !remote.ok) throw new Error("config fixture invalid");
    expect(createApiClientFromConfig(local.config)).toBeNull();
    expect(createApiClientFromConfig(remote.config)).not.toBeNull();
  });
});

describe("error mapping", () => {
  it("maps a Safe_Error envelope to a typed ApiError", async () => {
    const { client } = setup(
      json(400, {
        error: {
          code: "ROOT_POST_REQUIRED",
          message: "Use the root post ID.",
          requestId: "req-9",
          fields: { postId: `Use ${ROOT_ID}` },
        },
      }),
    );
    const error = await rejection(client.getThread("018f47a2-7c31-7d52-a0a4-6f5b7d72c002"));
    expect(error).toMatchObject({
      kind: "http",
      status: 400,
      code: "ROOT_POST_REQUIRED",
      requestId: "req-9",
      fields: { postId: `Use ${ROOT_ID}` },
    });
  });

  it("rejects malformed success bodies and non-JSON responses as INVALID_RESPONSE", async () => {
    const { client } = setup(
      json(200, { boards: [{ ...boardsBody.boards[0], boardId: "NOPE" }], unavailable: [] }),
      new Response("<html>ok</html>", { status: 200, headers: { "Content-Type": "text/html" } }),
    );
    const malformed = await rejection(client.listBoards());
    expect(malformed).toMatchObject({ kind: "invalid_response", code: "INVALID_RESPONSE", status: 200, requestId: "req-test" });
    const html = await rejection(client.listBoards());
    expect(html.code).toBe("INVALID_RESPONSE");
  });

  it("maps a network failure to NETWORK_ERROR after bounded GET retries", async () => {
    const { client, fetch, sleep } = setup(new TypeError("fail"), new TypeError("fail"), new TypeError("fail"));
    const error = await rejection(client.getSystemStatus());
    expect(error).toMatchObject({ kind: "network", status: 0, code: "NETWORK_ERROR" });
    expect(fetch).toHaveBeenCalledTimes(3);
    // Backoff 300ms then 600ms ceilings with random()=0.5 -> 225ms, 450ms.
    expect(sleep.mock.calls.map((call) => call[0])).toEqual([225, 450]);
  });
});

describe("retry policy", () => {
  it("honors Retry-After on a throttled GET and then succeeds", async () => {
    const { client, fetch, sleep } = setup(safeError(429, "RATE_LIMITED", { "Retry-After": "2" }), json(200, boardsBody));
    await expect(client.listBoards()).resolves.toMatchObject({ unavailable: [] });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(sleep.mock.calls[0]?.[0]).toBe(2000);
  });

  it("surfaces a Retry-After longer than the cap without waiting", async () => {
    const { client, fetch, sleep } = setup(safeError(429, "RATE_LIMITED", { "Retry-After": "60" }));
    const error = await rejection(client.listBoards());
    expect(error).toMatchObject({ code: "RATE_LIMITED", retryAfter: 60 });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("does not retry non-retryable GET errors", async () => {
    const { client, fetch } = setup(safeError(404, "NOT_FOUND"));
    expect((await rejection(client.getBoard("TECH_TALK"))).code).toBe("NOT_FOUND");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("never retries POST or DELETE, even for 503 or network failure", async () => {
    const { client, fetch, sleep } = setup(
      safeError(503, "DEPENDENCY_UNAVAILABLE"),
      new TypeError("fail"),
      safeError(503, "SYSOP_UNAVAILABLE"),
      new TypeError("fail"),
    );
    await rejection(client.createRootPost({ boardId: "TECH_TALK", title: "Title", content: "Body" }));
    await rejection(client.createReply(ROOT_ID, { content: "Body" }));
    await rejection(client.askSysop({ question: "What is new?" }));
    await rejection(client.deleteCurrentSession());
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(sleep).not.toHaveBeenCalled();
  });
});

describe("idempotency", () => {
  const input = { boardId: "TECH_TALK", title: "Preserving a terminal workflow", content: "Body" } as const;

  it("reuses the intent key and body when the user retries the same intent", async () => {
    const { client, fetch } = setup(new TypeError("fail"), json(201, { post: rootPost }));
    const intent = createMutationIntent();
    await rejection(client.createRootPost(input, { intent }));
    const result = await client.createRootPost(input, { intent });
    expect(result.post.postId).toBe(ROOT_ID);
    expect(headersOf(fetch, 0)["Idempotency-Key"]).toBe(intent.key);
    expect(headersOf(fetch, 1)["Idempotency-Key"]).toBe(intent.key);
    expect(fetch.mock.calls[0]?.[1].body).toBe(fetch.mock.calls[1]?.[1].body);
  });

  it("generates a fresh key for each new intent", async () => {
    const { client, fetch } = setup(json(201, { post: rootPost }), json(201, { post: rootPost }));
    await client.createRootPost(input);
    await client.createRootPost(input);
    const first = headersOf(fetch, 0)["Idempotency-Key"];
    expect(first).toMatch(/^[\x21-\x7e]{16,128}$/);
    expect(headersOf(fetch, 1)["Idempotency-Key"]).not.toBe(first);
  });

  it("refuses to reuse an intent for a different body without sending", async () => {
    const { client, fetch } = setup(new TypeError("fail"));
    const intent = createMutationIntent();
    await rejection(client.createRootPost(input, { intent }));
    await expect(client.createRootPost({ ...input, content: "Edited" }, { intent })).rejects.toThrow(TypeError);
    await expect(client.createReply(ROOT_ID, { content: "Body" }, { intent })).rejects.toThrow(TypeError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("abort and out-of-order protection", () => {
  it("does not send when the signal is already aborted", async () => {
    const { client, fetch } = setup();
    const controller = new AbortController();
    controller.abort();
    expect((await rejection(client.listBoards({ signal: controller.signal }))).code).toBe("ABORTED");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("ignores a response that arrives after abort and does not retry", async () => {
    const controller = new AbortController();
    const fetch = vi.fn<FetchLike>(async () => {
      controller.abort();
      return json(200, boardsBody);
    });
    const client = createApiClient({ baseUrl: "/api", fetch, sleep: async () => {} });
    expect((await rejection(client.listBoards({ signal: controller.signal }))).code).toBe("ABORTED");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("marks a superseded request stale and aborts it", async () => {
    const latest = createLatestRequest();
    let releaseFirst: (value: string) => void = () => {};
    let firstSignal: AbortSignal | undefined;

    const first = latest.run(
      (signal) =>
        new Promise<string>((resolve) => {
          firstSignal = signal;
          releaseFirst = resolve;
        }),
    );
    const second = latest.run(async () => "new");
    releaseFirst("old");

    await expect(second).resolves.toEqual({ status: "current", value: "new" });
    await expect(first).resolves.toEqual({ status: "superseded" });
    expect(firstSignal?.aborted).toBe(true);
  });

  it("treats a rejection from a superseded request as stale", async () => {
    const latest = createLatestRequest();
    let failFirst: (error: Error) => void = () => {};
    const first = latest.run(() => new Promise<string>((_resolve, reject) => (failFirst = reject)));
    latest.cancel();
    failFirst(new Error("late failure"));
    await expect(first).resolves.toEqual({ status: "superseded" });
  });

  it("wires the sequencer signal through the client", async () => {
    const latest = createLatestRequest();
    const { client } = setup(json(200, boardsBody), json(200, boardsBody));
    const stale = latest.run((signal) => client.listBoards({ signal }));
    const fresh = latest.run((signal) => client.listBoards({ signal }));
    await expect(stale).resolves.toEqual({ status: "superseded" });
    await expect(fresh).resolves.toMatchObject({ status: "current" });
  });
});

describe("P1 moderation methods", () => {
  const REPORT_ID = "018f47a2-7c31-7d52-a0a4-6f5b7d72c0aa";
  const reason = "Contains a phishing link to a fake login page.";
  const queueItem = {
    reportId: REPORT_ID,
    postId: ROOT_ID,
    boardId: "TECH_TALK",
    handle: "NightOwl_7",
    reason,
    status: "open",
    createdAt: "2026-12-02T11:00:00.000Z",
    reviewedAt: null,
    version: 1,
    post: rootPost,
  };

  it("reports a post with an Idempotency-Key, reusing the intent on retry, and never auto-retries", async () => {
    const created = { report: { reportId: REPORT_ID, postId: ROOT_ID, reason, status: "open", createdAt: "2026-12-02T11:00:00.000Z" } };
    const { client, fetch, sleep } = setup(new TypeError("fail"), json(202, created));
    const intent = createMutationIntent();
    await rejection(client.reportPost(ROOT_ID, { reason }, { intent }));
    await expect(client.reportPost(ROOT_ID, { reason }, { intent })).resolves.toEqual(created);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(sleep).not.toHaveBeenCalled();
    expect(fetch.mock.calls[0]?.[0]).toBe(`/api/posts/${ROOT_ID}/report`);
    expect(fetch.mock.calls[0]?.[1].method).toBe("POST");
    expect(headersOf(fetch, 0)["Idempotency-Key"]).toBe(intent.key);
    expect(headersOf(fetch, 1)["Idempotency-Key"]).toBe(intent.key);
    expect(fetch.mock.calls[1]?.[1].body).toBe(JSON.stringify({ reason }));
    await expect(client.reportPost(ROOT_ID, { reason: "Another reason text." }, { intent })).rejects.toBeInstanceOf(TypeError);
  });

  it("lists the queue with status, cursor, and limit and drops unexpected members", async () => {
    const { client, fetch } = setup(
      json(200, { reports: [{ ...queueItem, reporterId: "u-1" }], page: { hasMore: false, nextCursor: null } }),
      json(200, { reports: [queueItem], page: { hasMore: false, nextCursor: null } }),
    );
    const page = await client.listReports({ status: "open", cursor: "c1", limit: 10 });
    expect(fetch.mock.calls[0]?.[0]).toBe("/api/moderation/reports?status=open&cursor=c1&limit=10");
    expect(page.reports[0]).toEqual(queueItem);
    expect(page.reports[0]).not.toHaveProperty("reporterId");
    // An item whose status does not match the requested filter is rejected.
    expect((await rejection(client.listReports({ status: "reviewed" }))).code).toBe("INVALID_RESPONSE");
  });

  it("reviews with PATCH {status, version} and surfaces 409 REPORT_VERSION_CONFLICT without retrying", async () => {
    const reviewed = { report: { reportId: REPORT_ID, postId: ROOT_ID, status: "reviewed", reviewedAt: "2026-12-02T12:00:00.000Z", version: 2 } };
    const { client, fetch } = setup(json(200, reviewed), safeError(409, "REPORT_VERSION_CONFLICT"));
    await expect(client.reviewReport(REPORT_ID, { version: 1 })).resolves.toEqual(reviewed);
    expect(fetch.mock.calls[0]?.[0]).toBe(`/api/moderation/reports/${REPORT_ID}`);
    expect(fetch.mock.calls[0]?.[1].method).toBe("PATCH");
    expect(JSON.parse(fetch.mock.calls[0]?.[1].body as string)).toEqual({ status: "reviewed", version: 1 });
    expect(headersOf(fetch, 0)["Idempotency-Key"]).toBeUndefined();
    const conflict = await rejection(client.reviewReport(REPORT_ID, { version: 1 }));
    expect(conflict).toMatchObject({ status: 409, code: "REPORT_VERSION_CONFLICT" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
