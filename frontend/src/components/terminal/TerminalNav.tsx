import { useRef, useState, type KeyboardEvent } from "react";
import { NavLink, useLocation } from "react-router";
import { commandForNavPath } from "../../app/commandRouter";
import { useFeatures, type NavItem } from "../../lib/state/feature";
import { BUTTON_CLASS } from "../community/SafeErrorNotice";

export interface TerminalNavProps {
  readonly items: readonly NavItem[];
}

export const NAV_LIST_ID = "primary-nav-list";

/**
 * Persistent visible navigation for every enabled feature (Requirement 3.7),
 * so terminal commands are never the only path. NavLink sets `aria-current`.
 * Each link is tagged with its equivalent command from the shared router, so
 * the visible control and the command resolve to the same route.
 *
 * Below the `md` breakpoint the list collapses behind a labeled disclosure
 * button (`aria-expanded`/`aria-controls`). Escape closes it and returns focus
 * to the button; choosing a link closes it. From `md` up the list is always
 * shown and the button is hidden.
 */
export function TerminalNav({ items }: TerminalNavProps) {
  const { config } = useFeatures();
  const { pathname } = useLocation();
  const [open, setOpen] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const current = items.find((item) => (item.to === "/" ? pathname === "/" : pathname.startsWith(item.to)));

  function close(returnFocus: boolean) {
    setOpen(false);
    // Only when the button is rendered (mobile layout); on desktop the link stays visible and keeps focus.
    const toggle = toggleRef.current;
    if (returnFocus && toggle !== null && window.getComputedStyle(toggle).display !== "none") toggle.focus();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key === "Escape" && open) {
      event.preventDefault();
      close(true);
    }
  }

  return (
    <nav aria-label="Primary" className="border-b border-border px-4 py-2" onKeyDown={handleKeyDown}>
      <button
        ref={toggleRef}
        type="button"
        className={`${BUTTON_CLASS} gap-2 md:hidden`}
        aria-expanded={open}
        aria-controls={NAV_LIST_ID}
        onClick={() => setOpen((value) => !value)}
      >
        <span aria-hidden="true" className="text-primary">
          {open ? "[-]" : "[+]"}
        </span>
        Menu
        {current !== undefined && (
          <span className="text-text-muted">
            <span className="sr-only">, current page </span>
            <span aria-hidden="true">: </span>
            {current.label}
          </span>
        )}
      </button>
      <ul
        id={NAV_LIST_ID}
        className={`${open ? "flex" : "hidden"} mt-2 flex-col gap-1 md:mt-0 md:flex md:flex-row md:flex-wrap md:gap-2`}
      >
        {items.map((item) => (
          <li key={item.to}>
            <NavLink
              to={item.to}
              end={item.to === "/"}
              data-command={commandForNavPath(item.to, config) ?? undefined}
              className="nl-nav-link inline-flex min-h-11 min-w-11 w-full items-center px-2 md:w-auto md:justify-center"
              onClick={() => close(true)}
            >
              {item.label}
            </NavLink>
          </li>
        ))}
      </ul>
    </nav>
  );
}
