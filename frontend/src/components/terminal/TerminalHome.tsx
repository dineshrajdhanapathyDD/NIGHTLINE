import { Link } from "react-router";
import { commandForNavPath } from "../../app/commandRouter";
import { navigationItems, useFeatures } from "../../lib/state/feature";
import { useSession } from "../../lib/state/session";
import { AsciiRule } from "../community/retro";
import { CARD_CLASS, LINK_CLASS } from "../community/SafeErrorNotice";
import { TypingText } from "../fx/TypingText";
import { HelpListing } from "./CommandHistory";

/** Nav entries that are not feature areas (the connection screen and this page). */
const NOT_AREAS = new Set(["/", "/terminal"]);

/** One-line menu descriptions. Static text about each area, never data. */
const AREA_NOTES: Readonly<Record<string, string>> = {
  "/boards": "Message boards, threads in posting order",
  "/search": "Keyword search across the boards",
  "/sysop": "Ask the System Operator about posts",
  "/profile": "Your handle and session record",
  "/status": "Verified system status readout",
  "/game": "CODEBREAKER door game",
  "/moderation": "Report review queue",
  "/library": "Curated file area",
};

export const WELCOME_TEXT = "CONNECT - Welcome to NIGHTLINE.";

/**
 * Terminal home at `/terminal`: a BBS main menu. The transcript and prompt
 * come from `TerminalLayout`; this view adds the welcome banner, a numbered
 * menu of areas, and the command list (the same HELP output, with P1
 * availability notes). Menu entries come from `navigationItems`, so P1/P2
 * areas appear only when their flag is on and moderation also needs a
 * moderator session. Menu numbers are decoration; each entry shows the
 * command that opens it when one exists.
 */
export function TerminalHome() {
  const { config } = useFeatures();
  const { session } = useSession();
  const areas = navigationItems(config, session?.role ?? null).filter((item) => !NOT_AREAS.has(item.to));

  return (
    <section aria-labelledby="terminal-title" className="flex min-w-0 flex-col gap-4">
      <h1 id="terminal-title" className="text-2xl text-primary">
        NIGHTLINE Terminal
      </h1>
      <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">
        <TypingText as="p" text={WELCOME_TEXT} className="text-primary" testId="terminal-welcome" />
        <p>Type HELP for commands, or pick an area below.</p>
      </div>

      <nav aria-labelledby="terminal-menu-title" className={`${CARD_CLASS} p-3 sm:p-4`}>
        <h2 id="terminal-menu-title" className="text-lg text-text-bright">
          Main menu
        </h2>
        <AsciiRule char="=" className="my-2" />
        <ol className="flex flex-col">
          {areas.map((item, index) => {
            const command = commandForNavPath(item.to, config);
            return (
              <li key={item.to} className="flex flex-wrap items-center gap-x-3">
                <span aria-hidden="true" className="text-warning">
                  [{String(index + 1).padStart(2, "0")}]
                </span>
                <Link to={item.to} className={`${LINK_CLASS} text-primary`}>
                  {item.label}
                </Link>
                <span className="min-w-0 text-text-muted [overflow-wrap:anywhere]">
                  {AREA_NOTES[item.to] ?? ""}
                  {command !== null && (
                    <>
                      {" "}
                      <span aria-hidden="true">-</span> <span className="sr-only">Command: </span>
                      <code className="text-text-bright">{command}</code>
                    </>
                  )}
                </span>
              </li>
            );
          })}
        </ol>
        <AsciiRule char="=" className="mt-2" />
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
