import { NextResponse } from "next/server";
import { isValidEmailAddress, normalizeEmail } from "@/lib/auth/email-validation";
import { createServiceRoleSupabaseClient } from "@/lib/supabase/server";

type EmailStatusRequest = {
  email?: string;
};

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

export async function POST(request: Request) {
  const payload = (await request.json().catch(() => ({}))) as EmailStatusRequest;
  const email = normalizeEmail(String(payload.email ?? ""));

  if (!isValidEmailAddress(email)) {
    return NextResponse.json({ registered: false }, { status: 400 });
  }

  try {
    const supabase = await createServiceRoleSupabaseClient();
    const { data: existingProfile, error: profileError } = await supabase
      .from("users")
      .select("id")
      .eq("email", email)
      .maybeSingle();

    if (existingProfile?.id) {
      return NextResponse.json({ registered: true, checked: true });
    }

    if (profileError) {
      console.error("[register:email-status-lookup-failed]", {
        source: "profile",
        code: profileError.code ?? null,
        message: profileError.message,
      });
    }

    const registeredAuthEmail = await isRegisteredAuthEmail(supabase, email);
    return NextResponse.json({ registered: registeredAuthEmail, checked: true });
  } catch (error) {
    console.error("[register:email-status-unavailable]", {
      message: error instanceof Error ? error.message : "Unknown email status lookup error.",
    });
    return NextResponse.json({ registered: false, checked: false });
  }
}
