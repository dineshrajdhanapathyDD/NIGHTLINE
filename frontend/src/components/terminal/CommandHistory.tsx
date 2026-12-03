import type { AppConfig } from "../../app/config";
import { COMMAND_HELP } from "../../lib/commands/model";
import { isCommandEnabled } from "../../lib/state/feature";
import type { TranscriptEntry } from "../../lib/state/terminal";

export interface CommandHistoryProps {
  readonly entries: readonly TranscriptEntry[];
  readonly config: AppConfig;
}

/** Wrap at whitespace, break long tokens inside the region, keep author line breaks. */
const TEXT = "whitespace-pre-wrap [overflow-wrap:anywhere]";

/** HELP output from COMMAND_HELP; shared by the transcript and the `/terminal` home view. */
export function HelpListing({ config }: { config: AppConfig }) {
  return (
    <dl className="grid gap-2">
      {COMMAND_HELP.map((help) => {
        const enabled = isCommandEnabled(config, help.name);
        return (
          <div key={help.name}>
            <dt className={`text-primary ${TEXT}`}>{help.syntax}</dt>
            <dd className={`pl-4 ${TEXT}`}>
              {help.summary} Example: <code className="text-text-bright">{help.example}</code>
              {help.availability && (
                <span className={enabled ? "text-info" : "text-text-muted"}>
                  {" "}
                  {help.availability} {enabled ? "Enabled on this node." : "Not enabled on this node."}
                </span>
              )}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

function Entry({ entry, config }: { entry: TranscriptEntry; config: AppConfig }) {
  switch (entry.kind) {
    case "input":
      return (
        <p className={`text-text-bright ${TEXT}`}>
          <span aria-hidden="true">&gt; </span>
          <span className="sr-only">Command: </span>
          {entry.text}
        </p>
      );
    case "output":
      return (
        <div className={TEXT}>
          {entry.lines.map((line, i) => (
            <p key={i}>{line}</p>
          ))}
        </div>
      );
    case "error":
      return (
        <div className={`text-error ${TEXT}`}>
          <p>ERROR: {entry.message}</p>
          <p>Syntax: {entry.syntax}</p>
          {entry.suggestion && <p>Did you mean: {entry.suggestion}</p>}
        </div>
      );
    case "help":
      return <HelpListing config={config} />;
  }
}

/**
 * Ordered transcript (design 13.4). All content is rendered as React text
 * nodes, so community or user text with markup is shown literally
 * (Requirement 3.8). The region is a polite log: additions are announced
 * without moving focus (Requirement 3.10).
 */
export function CommandHistory({ entries, config }: CommandHistoryProps) {
  return (
    <section
      role="log"
      aria-live="polite"
      aria-relevant="additions"
      aria-label="Terminal transcript"
      tabIndex={0}
      className="max-h-[50vh] min-h-24 overflow-y-auto border border-border p-3"
    >
      {entries.length === 0 ? (
        <p className="text-text-muted">Transcript empty. Type HELP for commands.</p>
      ) : (
        <ol className="grid gap-2">
          {entries.map((entry) => (
            <li key={entry.id}>
              <Entry entry={entry} config={config} />
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
