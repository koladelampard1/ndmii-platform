import { getAuthenticatedUser } from "@/lib/auth/session";
import { getDefaultDashboardRoute } from "@/lib/auth/authorization";

export async function signedInDashboard() {
  const user = await getAuthenticatedUser();
  if (!user?.role || user.role === "public" || user.role === "workspace_user") return null;
  return getDefaultDashboardRoute(user.role);
}
