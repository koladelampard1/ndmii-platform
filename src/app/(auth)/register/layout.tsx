import type { ReactNode } from "react";
import { redirect } from "next/navigation";
import { signedInDashboard } from "@/lib/auth/signed-in-dashboard";

export default async function RegistrationLayout({ children }: { children: ReactNode }) {
  const dashboard = await signedInDashboard();
  if (dashboard) redirect(dashboard);
  return children;
}
