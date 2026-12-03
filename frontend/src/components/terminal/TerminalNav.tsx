import { NavLink } from "react-router";
import { commandForNavPath } from "../../app/commandRouter";
import { useFeatures, type NavItem } from "../../lib/state/feature";

export interface TerminalNavProps {
  readonly items: readonly NavItem[];
}

/**
 * Persistent visible navigation for every enabled feature (Requirement 3.7),
 * so terminal commands are never the only path. NavLink sets `aria-current`.
 * Each link is tagged with its equivalent command from the shared router, so
 * the visible control and the command resolve to the same route.
 */
export function TerminalNav({ items }: TerminalNavProps) {
  const { config } = useFeatures();
  return (
    <nav aria-label="Primary" className="border-b border-border px-4 py-2">
      <ul className="flex flex-wrap gap-2">
        {items.map((item) => (
          <li key={item.to}>
            <NavLink
              to={item.to}
              end={item.to === "/"}
              data-command={commandForNavPath(item.to, config) ?? undefined}
              className="inline-flex min-h-11 min-w-11 items-center justify-center px-2 aria-[current=page]:text-secondary"
            >
              {item.label}
            </NavLink>
          </li>
        ))}
      </ul>
    </nav>
  );
}
