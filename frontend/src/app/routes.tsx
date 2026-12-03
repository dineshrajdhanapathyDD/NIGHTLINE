import { Link, type RouteObject } from "react-router";
import { BoardDetail } from "../components/community/BoardDetail";
import { BoardList } from "../components/community/BoardList";
import { MessageComposer } from "../components/community/MessageComposer";
import { MessageThread } from "../components/community/MessageThread";
import { SearchView } from "../components/community/SearchView";
import { GameWindow } from "../components/game/GameWindow";
import { FileLibrary } from "../components/library/FileLibrary";
import { ModerationQueue } from "../components/moderation/ModerationQueue";
import { StatusPanel } from "../components/status/StatusPanel";
import { SysopPanel } from "../components/sysop/SysopPanel";
import { ConnectionScreen } from "../components/terminal/ConnectionScreen";
import { TerminalLayout } from "../components/terminal/TerminalLayout";
import type { AppConfig } from "./config";
import { EnterRoute } from "./EnterRoute";
import { NotFound } from "./NotFound";
import { ProfileRoute } from "./ProfileRoute";

/**
 * Route table (design 13.1). P1/P2 routes are only registered when their public
 * flag is on; a disabled direct route falls through to NotFound. Hiding a route
 * is not a security boundary: the server still authorizes P1 operations.
 */

interface RoutePageProps {
  readonly title: string;
  readonly summary: string;
  readonly backTo?: string;
  readonly backLabel?: string;
}

/** Minimal real page used until the feature screen for a route is built. */
function RoutePage({ title, summary, backTo = "/boards", backLabel = "Back to boards" }: RoutePageProps) {
  return (
    <section aria-labelledby="page-title">
      <h1 id="page-title" className="text-2xl text-primary">{title}</h1>
      <p className="mt-2">{summary}</p>
      <Link to={backTo} className="mt-4 inline-flex min-h-11 items-center">
        {backLabel}
      </Link>
    </section>
  );
}

function page(path: string, title: string, summary: string, back?: Pick<RoutePageProps, "backTo" | "backLabel">): RouteObject {
  return { path, element: <RoutePage title={title} summary={summary} {...back} /> };
}

export function buildRoutes(config: AppConfig): RouteObject[] {
  const routes: RouteObject[] = [
    { path: "/", element: <ConnectionScreen /> },
    { path: "/enter", element: <EnterRoute /> },
    page("/terminal", "Terminal", "Command transcript."),
    { path: "/boards", element: <BoardList /> },
    { path: "/boards/:boardId", element: <BoardDetail /> },
    { path: "/threads/:threadId", element: <MessageThread /> },
    { path: "/compose/:boardId", element: <MessageComposer mode="root" /> },
    { path: "/threads/:threadId/reply", element: <MessageComposer mode="reply" /> },
    { path: "/search", element: <SearchView /> },
    { path: "/sysop", element: <SysopPanel /> },
    { path: "/profile", element: <ProfileRoute /> },
  ];

  if (config.statusEnabled) {
    routes.push({ path: "/status", element: <StatusPanel /> });
  }
  if (config.gameEnabled) {
    routes.push({ path: "/game", element: <GameWindow /> });
  }
  if (config.moderationEnabled) {
    // Review happens inline in the queue (there is no single-report GET), so
    // `/moderation/reports/:reportId` is not registered and falls to NotFound.
    routes.push({ path: "/moderation", element: <ModerationQueue /> });
  }
  if (config.fileLibraryEnabled) {
    routes.push({ path: "/library", element: <FileLibrary /> });
  }

  routes.push({ path: "*", element: <NotFound /> });
  // Pathless layout: every page renders inside the persistent terminal shell.
  return [{ element: <TerminalLayout />, children: routes }];
}
