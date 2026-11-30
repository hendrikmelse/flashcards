import { Navigate, Outlet, useLocation } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { SIGNED_OUT, useMe } from "../api/hooks";
import { NotFoundPage } from "../pages/NotFoundPage";

export function RequireAuth() {
  const { data: user, isPending, isError } = useMe();
  const location = useLocation();
  const qc = useQueryClient();

  if (isPending) return <p className="status">Loading…</p>;
  if (isError) {
    return <p className="status error">Could not reach the server. Try again shortly.</p>;
  }
  if (!user) {
    // `signedOut`: the server ended the session, as opposed to there never having been one.
    const signedOut = qc.getQueryData(SIGNED_OUT) === true;
    return <Navigate to="/login" replace state={{ from: location.pathname, signedOut }} />;
  }
  return <Outlet />;
}

// Login and register are pointless once signed in. Someone who was sent to sign in goes back to the
// page they came from (the sign-in form does the same; whichever of the two acts first, they agree).
export function PublicOnly() {
  const { data: user, isPending } = useMe();
  const location = useLocation();
  if (isPending) return <p className="status">Loading…</p>;
  if (user) return <Navigate to={(location.state as { from?: string } | null)?.from ?? "/"} replace />;
  return <Outlet />;
}

// The admin pages are for admin accounts. To anyone else they do not exist: the address shows the
// page not found page, as it would for any address that leads nowhere, without redirecting.
// (Sits inside RequireAuth, so the user is known by now.)
export function RequireAdmin() {
  const { data: user } = useMe();
  if (user?.role !== "admin") return <NotFoundPage />;
  return <Outlet />;
}
