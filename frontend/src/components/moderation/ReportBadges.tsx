import type { ReportStatus } from "../../lib/api/schemas";
import { ADVISORY_LABEL } from "../sysop/SysopResponse";

/**
 * Distinct moderation state labels (Requirement 10.9). Each state differs in
 * its text, colour token, and border style, so it is never conveyed by colour
 * alone. Only palette tokens are used, on the page background.
 */

export const USER_REPORT_LABEL = "User report";
export { ADVISORY_LABEL };

export const REPORT_STATUS_LABELS: Readonly<Record<ReportStatus, string>> = {
  open: "Open",
  reviewed: "Reviewed",
};

const BADGE = "inline-flex items-center px-2 py-1";

export const BADGE_CLASSES = {
  userReport: `${BADGE} border border-solid border-info text-info`,
  advisory: `${BADGE} border-2 border-double border-secondary font-bold text-secondary`,
  open: `${BADGE} border-2 border-solid border-text-bright font-bold text-text-bright`,
  reviewed: `${BADGE} border border-dashed border-border text-text-muted`,
} as const;

export function UserReportBadge() {
  return (
    <span className={BADGE_CLASSES.userReport} data-badge="user-report">
      {USER_REPORT_LABEL}
    </span>
  );
}

export function AdvisoryBadge() {
  return (
    <span className={BADGE_CLASSES.advisory} data-badge="ai-recommendation">
      {ADVISORY_LABEL}
    </span>
  );
}

export function ReportStatusBadge({ status }: { readonly status: ReportStatus }) {
  return (
    <span className={BADGE_CLASSES[status]} data-badge={`status-${status}`}>
      {REPORT_STATUS_LABELS[status]}
    </span>
  );
}
