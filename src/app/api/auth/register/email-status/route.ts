import { NextResponse } from "next/server";
import { isValidEmailAddress, normalizeEmail } from "@/lib/auth/email-validation";
import { isRegisteredEmail } from "@/lib/auth/registration-email-status";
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
    const registered = await isRegisteredEmail(supabase, email);
    return NextResponse.json({ registered, checked: true });
  } catch (error) {
    console.error("[register:email-status-unavailable]", {
      message: error instanceof Error ? error.message : "Unknown email status lookup error.",
    });
    return NextResponse.json({ registered: false, checked: false });
  }
}
