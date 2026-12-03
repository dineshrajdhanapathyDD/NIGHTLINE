/**
 * UTC timestamp display (Requirement 5.16). API timestamps render as
 * `YYYY-MM-DD HH:mm:ss UTC` inside `<time dateTime=...>`. The visible text is
 * the complete value (never abbreviated or relative), so assistive technology
 * reads the same unambiguous timestamp; `dateTime` keeps the original value.
 */

function pad(value: number, width = 2): string {
  return String(value).padStart(width, "0");
}

/** Formats an RFC 3339 timestamp as `YYYY-MM-DD HH:mm:ss UTC`. Invalid input is returned unchanged. */
export function formatUtcTimestamp(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return (
    `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ` +
    `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} UTC`
  );
}

export interface TimestampProps {
  readonly value: string;
  readonly className?: string;
}

export function Timestamp({ value, className }: TimestampProps) {
  const text = formatUtcTimestamp(value);
  return (
    <time dateTime={value} title={text} className={className}>
      {text}
    </time>
  );
}
