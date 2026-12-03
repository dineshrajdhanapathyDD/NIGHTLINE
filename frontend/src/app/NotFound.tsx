import { Link } from "react-router";

/** Useful not-found route with navigation back to the terminal (Requirement 15.6). */
export function NotFound() {
  return (
    <section aria-labelledby="page-title">
      <h1 id="page-title" className="text-2xl text-primary">404 - NO CARRIER</h1>
      <p className="mt-2">That address is not available on this node.</p>
      <nav aria-label="Recovery" className="mt-4 flex flex-wrap gap-4">
        <Link to="/terminal" className="inline-flex min-h-11 items-center">
          Return to the terminal
        </Link>
        <Link to="/boards" className="inline-flex min-h-11 items-center">
          Browse boards
        </Link>
      </nav>
    </section>
  );
}
