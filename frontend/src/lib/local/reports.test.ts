import { describe, expect, it } from "vitest";
import { createMutationIntent } from "../api/client";
import { parseCreatedReportResponse, parseReportsResponse, parseReviewedReportResponse } from "../api/schemas";
import { createLocalApiClient } from "./client";
import { REPORT_DEDUPE_MS, createLocalReports, type ReportActor } from "./reports";
import { LOCAL_NAMESPACE, createLocalRepository, createMemoryStorage } from "./repository";
import { RESET_CONFIRMATION, resetLocalData } from "./reset";

const T0 = Date.parse("2025-04-01T12:00:00.000Z");
const ROOT = "5eed0000-0000-4000-8000-000000000023";
const OTHER = "5eed0000-0000-4000-8000-000000000001";
const REASON = "Contains a phishing link to a fake login page.";
const MEMBER: ReportActor = { reporter: "NightOwl", role: "guest" };
const MOD: ReportActor = { reporter: "SysMod", role: "moderator" };

function setup(enabled = true) {
  const storage = createMemoryStorage({ unrelated: "keep" });
  let now = T0;
  const repo = createLocalRepository({ storage, now: () => now });
  const reports = createLocalReports({ storage, enabled, findPost: repo.findPost, now: () => now });
  return { storage, repo, reports, advance: (ms: number) => (now += ms) };
}

describe("local reports (Moderation_Enabled twin)", () => {
  it("returns 404 for every operation when moderation is disabled", () => {
    const { reports, storage } = setup(false);
    expect(() => reports.create(MEMBER, ROOT, { reason: REASON })).toThrow(expect.objectContaining({ code: "NOT_FOUND", status: 404 }));
    expect(() => reports.list(MOD)).toThrow(expect.objectContaining({ code: "NOT_FOUND" }));
    expect(() => reports.review(MOD, ROOT, { status: "reviewed", version: 1 })).toThrow(expect.objectContaining({ code: "NOT_FOUND" }));
    expect(storage.getItem(LOCAL_NAMESPACE)).toBeNull();
  });

  it("validates the trimmed reason, the post ID, and the post's existence", () => {
    const { reports } = setup();
    for (const reason of ["short", "         x         ", "x".repeat(501), 42]) {
      expect(() => reports.create(MEMBER, ROOT, { reason })).toThrow(
        expect.objectContaining({ code: "VALIDATION_ERROR", status: 400, fields: { reason: expect.any(String) } }),
      );
    }
    expect(() => reports.create(MEMBER, "not-an-id", { reason: REASON })).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
    expect(() => reports.create(MEMBER, "00000000-0000-4000-8000-000000000000", { reason: REASON })).toThrow(
      expect.objectContaining({ code: "NOT_FOUND" }),
    );
    const ok = reports.create(MEMBER, ROOT, { reason: `  ${"y".repeat(500)}  ` });
    expect(ok.report.reason).toHaveLength(500);
  });

  it("creates an open report and dedupes the same reporter and post within 24 hours", () => {
    const { reports, advance } = setup();
    const first = parseCreatedReportResponse(reports.create(MEMBER, ROOT, { reason: `  ${REASON}  ` }));
    expect(first.report).toEqual({ reportId: expect.any(String), postId: ROOT, reason: REASON, status: "open", createdAt: "2025-04-01T12:00:00.000Z" });
    advance(60_000);
    expect(reports.create(MEMBER, ROOT, { reason: "A different reason this time." })).toEqual(first);
    const other = reports.create({ reporter: "Another", role: "guest" }, ROOT, { reason: REASON });
    expect(other.report.reportId).not.toBe(first.report.reportId);
    expect(reports.list(MOD).reports).toHaveLength(2);
    advance(REPORT_DEDUPE_MS);
    expect(reports.create(MEMBER, ROOT, { reason: REASON }).report.reportId).not.toBe(first.report.reportId);
  });

  it("replaces a reviewed duplicate with a new open report", () => {
    const { reports } = setup();
    const first = reports.create(MEMBER, ROOT, { reason: REASON });
    reports.review(MOD, first.report.reportId, { status: "reviewed", version: 1 });
    const again = reports.create(MEMBER, ROOT, { reason: REASON });
    expect(again.report.reportId).not.toBe(first.report.reportId);
    expect(again.report.status).toBe("open");
  });

  it("is moderator-only for the queue and review, with no report data otherwise", () => {
    const { reports } = setup();
    const { report } = reports.create(MEMBER, ROOT, { reason: REASON });
    for (const role of ["guest", "member"] as const) {
      const actor = { reporter: "X", role };
      expect(() => reports.list(actor)).toThrow(expect.objectContaining({ code: "FORBIDDEN", status: 403, fields: undefined }));
      expect(() => reports.review(actor, report.reportId, { status: "reviewed", version: 1 })).toThrow(
        expect.objectContaining({ code: "FORBIDDEN" }),
      );
    }
    expect(reports.list(MOD).reports[0]?.status).toBe("open");
  });

  it("lists by status in createdAt then reportId order with scoped cursors and no reporter fields", () => {
    const { reports, advance } = setup();
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      ids.push(reports.create({ reporter: `R${i}x`, role: "guest" }, i % 2 ? ROOT : OTHER, { reason: REASON }).report.reportId);
      if (i !== 2) advance(1000); // reports 2 and 3 share a timestamp
    }
    const page1 = parseReportsResponse(reports.list(MOD, { limit: 2 }), "open");
    expect(page1.page.hasMore).toBe(true);
    const page2 = reports.list(MOD, { limit: 2, cursor: page1.page.nextCursor! });
    const page3 = reports.list(MOD, { limit: 2, cursor: page2.page.nextCursor! });
    expect(page3.page).toEqual({ hasMore: false, nextCursor: null });
    const seen = [...page1.reports, ...page2.reports, ...page3.reports];
    const expected = [...seen].sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.reportId < b.reportId ? -1 : 1));
    expect(seen.map((r) => r.reportId)).toEqual(expected.map((r) => r.reportId));
    expect(new Set(seen.map((r) => r.reportId))).toEqual(new Set(ids));

    const item = seen.find((r) => r.postId === ROOT)!;
    expect(item.post?.postId).toBe(ROOT);
    expect(item).toMatchObject({ boardId: item.post?.boardId, handle: item.post?.handle, version: 1, reviewedAt: null });
    expect(JSON.stringify(seen)).not.toMatch(/reporter|reviewedBy|R0x/);

    expect(() => reports.list(MOD, { status: "reviewed", cursor: page1.page.nextCursor! })).toThrow(
      expect.objectContaining({ code: "INVALID_CURSOR" }),
    );
    expect(() => reports.list(MOD, { status: "closed" })).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
    expect(() => reports.list(MOD, { limit: 51 })).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
  });

  it("reviews open -> reviewed at the current version and rejects stale versions with 409", () => {
    const { reports, advance } = setup();
    const { report } = reports.create(MEMBER, ROOT, { reason: REASON });
    advance(5000);
    expect(() => reports.review(MOD, report.reportId, { status: "reviewed", version: 2 })).toThrow(
      expect.objectContaining({ code: "REPORT_VERSION_CONFLICT", status: 409 }),
    );
    expect(() => reports.review(MOD, report.reportId, { status: "open", version: 1 })).toThrow(
      expect.objectContaining({ code: "VALIDATION_ERROR" }),
    );
    const done = parseReviewedReportResponse(reports.review(MOD, report.reportId, { status: "reviewed", version: 1 }));
    expect(done.report).toEqual({ reportId: report.reportId, postId: ROOT, status: "reviewed", reviewedAt: "2025-04-01T12:00:05.000Z", version: 2 });
    expect(() => reports.review(MOD, report.reportId, { status: "reviewed", version: 2 })).toThrow(
      expect.objectContaining({ code: "REPORT_VERSION_CONFLICT" }),
    );
    expect(reports.list(MOD).reports).toEqual([]);
    expect(reports.list(MOD, { status: "reviewed" }).reports[0]).toMatchObject({ status: "reviewed", version: 2 });
    expect(() => reports.review(MOD, "00000000-0000-4000-8000-000000000000", { status: "reviewed", version: 1 })).toThrow(
      expect.objectContaining({ code: "NOT_FOUND" }),
    );
  });

  it("shares the versioned namespace with local posts and is cleared by reset", () => {
    const { storage, repo, reports } = setup();
    reports.create(MEMBER, ROOT, { reason: REASON });
    const { post } = repo.createRootPost({ boardId: "COMMUNITY", title: "Local hello", content: "Hi." }, "LocalUser");
    expect(reports.list(MOD).reports).toHaveLength(1); // a post write keeps reports
    reports.create(MEMBER, post.postId, { reason: REASON });
    expect(repo.findPost(post.postId)).toEqual(post); // a report write keeps posts and never edits them
    expect(storage.keys()).toEqual([LOCAL_NAMESPACE, "unrelated"]);

    expect(resetLocalData(storage, RESET_CONFIRMATION).reset).toBe(true);
    expect(reports.list(MOD).reports).toEqual([]);
    expect(storage.keys()).toEqual(["unrelated"]);
  });

  it("ignores malformed stored reports", () => {
    const storage = createMemoryStorage({
      [LOCAL_NAMESPACE]: JSON.stringify({ version: 1, posts: [], reports: [{ reportId: "x" }, null, 7] }),
    });
    const repo = createLocalRepository({ storage });
    const reports = createLocalReports({ storage, enabled: true, findPost: repo.findPost });
    expect(reports.list(MOD).reports).toEqual([]);
  });
});

describe("local ApiClient report methods", () => {
  it("are 404 when disabled, need a session, replay a retried intent, and refuse the guest queue", async () => {
    const off = createLocalApiClient({ storage: createMemoryStorage(), now: () => T0 });
    await expect(off.reportPost(ROOT, { reason: REASON })).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 });
    await expect(off.listReports()).rejects.toMatchObject({ code: "NOT_FOUND" });

    const api = createLocalApiClient({ storage: createMemoryStorage(), now: () => T0, moderationEnabled: true });
    await expect(api.reportPost(ROOT, { reason: REASON })).rejects.toMatchObject({ code: "UNAUTHENTICATED", status: 401 });
    await api.createSession({ handle: "NightOwl", accountType: "guest" });
    const intent = createMutationIntent();
    const first = await api.reportPost(ROOT, { reason: REASON }, { intent });
    expect(await api.reportPost(ROOT, { reason: REASON }, { intent })).toEqual(first);
    await expect(api.reportPost(ROOT, { reason: "Changed reason text here." }, { intent })).rejects.toBeInstanceOf(TypeError);
    await expect(api.listReports({ status: "open" })).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
    await expect(api.reviewReport(first.report.reportId, { version: 1 })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});
