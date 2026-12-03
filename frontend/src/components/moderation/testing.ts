/** Test helpers for moderation components (not a test file itself). */
import type { ApiClient } from "../../lib/api/client";
import type { Session } from "../../lib/api/schemas";
import { createLocalApiClient } from "../../lib/local/client";
import { createLocalReports, type LocalReports, type ReportActor } from "../../lib/local/reports";
import { createLocalRepository, createMemoryStorage } from "../../lib/local/repository";

export const ROOT = "5eed0000-0000-4000-8000-000000000023";
export const OTHER = "5eed0000-0000-4000-8000-000000000001";
export const REASON = "Contains a phishing link to a fake login page.";

const MODERATOR: ReportActor = { reporter: "SysMod", role: "moderator" };

export interface ModeratorHarness {
  readonly client: ApiClient;
  /** The same local report store the client reads, for seeding and out-of-band changes. */
  readonly reports: LocalReports;
  /** Files a report as a community member. */
  report(reporter: string, postId: string, reason?: string): string;
}

/**
 * The real Local_Mode client and report rules, with the session resolved as a
 * moderator. Local_Mode itself never grants a moderator session; this stands
 * in for the server's session resolution so the queue UI can be exercised.
 */
export function moderatorHarness(now: () => number = Date.now): ModeratorHarness {
  const storage = createMemoryStorage();
  const base = createLocalApiClient({ storage, now, moderationEnabled: true });
  const repo = createLocalRepository({ storage, now });
  const reports = createLocalReports({ storage, enabled: true, findPost: repo.findPost, now });
  const session: Session = { handle: "SysMod", role: "moderator", expiresAt: new Date(now() + 3_600_000).toISOString() };
  const client: ApiClient = {
    ...base,
    getCurrentSession: () => Promise.resolve({ session }),
    listReports: (input = {}) => Promise.resolve().then(() => reports.list(MODERATOR, input)),
    reviewReport: (reportId, input) =>
      Promise.resolve().then(() => reports.review(MODERATOR, reportId, { status: "reviewed", version: input.version })),
  };
  return {
    client,
    reports,
    report: (reporter, postId, reason = REASON) =>
      reports.create({ reporter, role: "guest" }, postId, { reason }).report.reportId,
  };
}
