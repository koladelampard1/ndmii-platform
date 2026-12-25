import { redirect } from "next/navigation";
import { signedInDashboard } from "@/lib/auth/signed-in-dashboard";
import LoginForm from "./login-form";

type Query = Record<string, string | string[] | undefined>;

export default async function LoginPage({ searchParams }: { searchParams: Promise<Query> }) {
  const { workspace, signedOut, reason } = await searchParams;
  if (!workspace && signedOut !== "1" && !reason) {
    const dashboard = await signedInDashboard();
    if (dashboard) redirect(dashboard);
  }
  return <LoginForm />;
}
