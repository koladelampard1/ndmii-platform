import { NextResponse } from "next/server";
import { isValidEmailAddress, normalizeEmail } from "@/lib/auth/email-validation";
import { createServiceRoleSupabaseClient } from "@/lib/supabase/server";

type EmailStatusRequest = {
  email?: string;
};

export async function POST(request: Request) {
  const payload = (await request.json().catch(() => ({}))) as EmailStatusRequest;
  const email = normalizeEmail(String(payload.email ?? ""));

  if (!isValidEmailAddress(email)) {
    return NextResponse.json({ registered: false }, { status: 400 });
  }

  try {
    const supabase = await createServiceRoleSupabaseClient();
    const { data: existingUser, error } = await supabase
      .from("users")
      .select("id")
      .eq("email", email)
      .maybeSingle();

    if (error) {
      console.error("[register:email-status-lookup-failed]", {
        code: error.code ?? null,
        message: error.message,
      });
      return NextResponse.json({ registered: false, checked: false });
    }

    return NextResponse.json({ registered: Boolean(existingUser?.id), checked: true });
  } catch (error) {
    console.error("[register:email-status-unavailable]", {
      message: error instanceof Error ? error.message : "Unknown email status lookup error.",
    });
    return NextResponse.json({ registered: false, checked: false });
  }
}
