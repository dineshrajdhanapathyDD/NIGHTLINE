import { Link } from "react-router";
import { navigationItems, useFeatures } from "../../lib/state/feature";
import { useSession } from "../../lib/state/session";
import { LINK_CLASS } from "../community/SafeErrorNotice";
import { HelpListing } from "./CommandHistory";

/** Nav entries that are not feature areas (the connection screen and this page). */
const NOT_AREAS = new Set(["/", "/terminal"]);

/**
 * Terminal home at `/terminal`. The transcript and prompt come from
 * `TerminalLayout`; this view adds the welcome banner, the command list (the
 * same HELP output, with P1 availability notes), and quick links. Quick links
 * come from `navigationItems`, so P1/P2 areas appear only when their flag is on
 * and moderation also needs a moderator session.
 */
export function TerminalHome() {
  const { config } = useFeatures();
  const { session } = useSession();
  const areas = navigationItems(config, session?.role ?? null).filter((item) => !NOT_AREAS.has(item.to));

  return (
    <section aria-labelledby="terminal-title" className="flex flex-col gap-4">
      <h1 id="terminal-title" className="text-2xl text-primary">
        NIGHTLINE Terminal
      </h1>
      <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">
        <p>CONNECT - Welcome to NIGHTLINE.</p>
        <p>Type HELP for commands, or pick an area below.</p>
      </div>

      <nav aria-label="Quick links">
        <h2 className="text-lg text-text-bright">Areas</h2>
        <ul className="mt-2 flex flex-wrap gap-x-6">
          {areas.map((item) => (
            <li key={item.to}>
              <Link to={item.to} className={LINK_CLASS}>
                {item.label}
              </Link>
            </li>
          ))}
        </ul>
      </nav>

      <section aria-labelledby="terminal-commands-title">
        <h2 id="terminal-commands-title" className="mb-2 text-lg text-text-bright">
          Commands
        </h2>
        <HelpListing config={config} />
      </section>
    </section>
  );
}
