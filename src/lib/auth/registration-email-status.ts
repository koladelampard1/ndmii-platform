import { normalizeEmail } from "@/lib/auth/email-validation";
import { createServiceRoleSupabaseClient } from "@/lib/supabase/server";

type ServiceRoleClient = Awaited<ReturnType<typeof createServiceRoleSupabaseClient>>;

async function isRegisteredAuthEmail(supabase: ServiceRoleClient, email: string) {
  const usersPerPage = 1_000;
  let page = 1;

  while (page) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: usersPerPage });

    if (error) throw error;
    if (data.users.some((user) => normalizeEmail(user.email ?? "") === email)) return true;

    page = data.nextPage ?? 0;
  }

  return false;
}

export async function isRegisteredEmail(supabase: ServiceRoleClient, email: string) {
  const normalizedEmail = normalizeEmail(email);
  const { data: existingProfile, error: profileError } = await supabase
    .from("users")
    .select("id")
    .eq("email", normalizedEmail)
    .maybeSingle();

  if (existingProfile?.id) return true;

  if (profileError) {
    console.error("[register:email-status-lookup-failed]", {
      source: "profile",
      code: profileError.code ?? null,
      message: profileError.message,
    });
  }

  return isRegisteredAuthEmail(supabase, normalizedEmail);
}
