import { NextResponse } from "next/server";
import { resolveOrCreateUserProfile } from "@/lib/auth/profile";
import { getRegistrationMode, mapRegistrationErrorMessage } from "@/lib/auth/registration";
import { isRegisteredEmail } from "@/lib/auth/registration-email-status";
import { getRegistrationCampaign } from "@/lib/auth/registration-campaigns";
import { getTableColumns } from "@/lib/data/commercial-ops";
import { generateMsmeId, runKycSimulation } from "@/lib/data/ndmii";
import { ensureWorkflowRecords } from "@/lib/data/msme-workflow";
import { createLcdboEnrolment } from "@/lib/data/lcdbo-enrolment";
import { createServiceRoleSupabaseClient } from "@/lib/supabase/server";
import { BUSINESS_SECTORS, BUSINESS_TYPES, NIGERIAN_STATES, STATE_LGAS } from "@/lib/data/registration-options";

type RegistrationRequest = {
  email: string;
  password: string;
  business_name: string;
  owner_name: string;
  state: string;
  sector: string;
  business_type?: string;
  contact_phone?: string;
  lga?: string;
  address?: string;
  nin?: string;
  bvn?: string;
  cac_number?: string;
  tin?: string;
  registration_path?: string;
  association_id?: string;
  programme?: string;
  source?: string;
  association_slug?: string;
};

function normalizeString(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeRegistrationPath(value: unknown) {
  const path = normalizeString(value);
  if (path === "existing_association_member" || path === "new_association_applicant" || path === "independent") return path;
  return "independent";
}

const OPTIONAL_ONBOARDING_COLUMNS = ["registration_path", "association_id", "verification_status", "registration_context"] as const;

function pickSupportedOptionalFields<T extends Record<string, unknown>>(payload: T, columns: Set<string>) {
  return Object.fromEntries(Object.entries(payload).filter(([key]) => columns.has(key)));
}

function describeSupabaseError(error: { message?: string; code?: string; details?: string; hint?: string } | null | undefined) {
  if (!error) return "Unknown Supabase error.";

  return [
    error.message,
    error.code ? `code: ${error.code}` : null,
    error.details ? `details: ${error.details}` : null,
    error.hint ? `hint: ${error.hint}` : null,
  ]
    .filter(Boolean)
    .join(" ");
}

export async function POST(request: Request) {
  if (getRegistrationMode() !== "demo") {
    return NextResponse.json({ error: "Admin registration is disabled in production mode." }, { status: 403 });
  }

  try {
    const body = (await request.json()) as RegistrationRequest;
    const email = normalizeString(body.email).toLowerCase();
    const password = normalizeString(body.password);
    const businessName = normalizeString(body.business_name);
    const ownerName = normalizeString(body.owner_name);
    const state = normalizeString(body.state);
    const lga = normalizeString(body.lga);
    const sector = normalizeString(body.sector);
    const businessType = normalizeString(body.business_type);
    const registrationPath = normalizeRegistrationPath(body.registration_path);
    const requestedAssociationId = normalizeString(body.association_id);
    const associationSlug = normalizeString(body.association_slug).toLowerCase();
    const programme = normalizeString(body.programme).toLowerCase() === "lcdbo" ? "lcdbo" : "";
    const source = normalizeString(body.source) || (programme === "lcdbo" ? "lcdbo_public_site" : "");
    const campaign = getRegistrationCampaign(source);
    const requiresAssociation = registrationPath === "existing_association_member" || registrationPath === "new_association_applicant";

    if (!email || !password || !businessName || !ownerName || !state || !lga || !sector || !businessType) {
      return NextResponse.json({ error: "Please complete all required fields." }, { status: 400 });
    }

    if (
      !NIGERIAN_STATES.includes(state)
      || !(STATE_LGAS[state] ?? []).includes(lga)
      || !BUSINESS_SECTORS.includes(sector)
      || !BUSINESS_TYPES.includes(businessType)
    ) {
      return NextResponse.json({ error: "Select valid options from the available dropdowns." }, { status: 400 });
    }

    if (password.length < 8) {
      return NextResponse.json({ error: "Password is too weak. Use at least 8 characters." }, { status: 400 });
    }

    const supabase = await createServiceRoleSupabaseClient();

    if (await isRegisteredEmail(supabase, email)) {
      return NextResponse.json(
        {
          code: "EMAIL_ALREADY_REGISTERED",
          error: "This email address is already registered. Please sign in or reset your password.",
        },
        { status: 409 },
      );
    }

    let associationId = requestedAssociationId;
    const resolvedAssociationSlug = campaign?.associationSlug ?? associationSlug;
    if (requiresAssociation && resolvedAssociationSlug) {
      const { data: resolvedAssociation, error: associationError } = await supabase
        .from("associations")
        .select("id,slug,status,state")
        .eq("slug", resolvedAssociationSlug)
        .eq("status", "active")
        .maybeSingle();

      if (associationError || !resolvedAssociation?.id) {
        return NextResponse.json({ error: "This dedicated association registration link is not active yet." }, { status: 409 });
      }

      associationId = resolvedAssociation.id;
    }

    if (requiresAssociation && !associationId) {
      return NextResponse.json({ error: "Please select an MSME association." }, { status: 400 });
    }

    const { data: authUserData, error: authError } = await supabase.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: {
        role: "msme",
        owner_name: ownerName,
        programme: programme || null,
        registration_source: source || null,
        association_slug: resolvedAssociationSlug || null,
        association_id: associationId || null,
        registration_path: registrationPath,
        state,
      },
    });

    if (authError || !authUserData.user?.id) {
      if (await isRegisteredEmail(supabase, email)) {
        return NextResponse.json(
          {
            code: "EMAIL_ALREADY_REGISTERED",
            error: "This email address is already registered. Please sign in or reset your password.",
          },
          { status: 409 },
        );
      }
      return NextResponse.json({ error: mapRegistrationErrorMessage(authError?.message ?? "Unable to create auth user.") }, { status: 400 });
    }

    const authUserId = authUserData.user.id;

    const { data: existingUserByEmail, error: existingUserError } = await supabase
      .from("users")
      .select("id,role")
      .eq("email", email)
      .maybeSingle();

    if (existingUserError) {
      return NextResponse.json({ error: "Account created, but profile sync failed. Please contact support for quick recovery." }, { status: 500 });
    }

    if (existingUserByEmail?.role && existingUserByEmail.role !== "msme") {
      await supabase.auth.admin.deleteUser(authUserId);
      return NextResponse.json({ error: "This email is already linked to a non-MSME account. Please use a different email." }, { status: 409 });
    }

    const profile = await resolveOrCreateUserProfile(supabase, {
      authUserId,
      email,
    });

    if (!profile?.id) {
      await supabase.auth.admin.deleteUser(authUserId);
      return NextResponse.json({ error: "Account created, but profile sync failed. Please contact support for quick recovery." }, { status: 500 });
    }

    if (profile.full_name !== ownerName || profile.role !== "msme") {
      const { error: profileUpdateError } = await supabase
        .from("users")
        .update({ full_name: ownerName, role: "msme", auth_user_id: authUserId })
        .eq("id", profile.id);

      if (profileUpdateError) {
        await supabase.auth.admin.deleteUser(authUserId);
        return NextResponse.json({ error: "Account created, but profile sync failed. Please contact support for quick recovery." }, { status: 500 });
      }
    }

    const msmePublicId = generateMsmeId(state);
    const kycPayload = {
      NIN: normalizeString(body.nin),
      BVN: normalizeString(body.bvn),
      CAC: normalizeString(body.cac_number),
      TIN: normalizeString(body.tin),
    } as const;

    const { checks, overallStatus } = await runKycSimulation(kycPayload);

    const intendedVerificationStatus = requiresAssociation ? "pending_association_approval" : "pending_dbin_verification";
    const baseMsmePayload = {
      msme_id: msmePublicId,
      business_name: businessName,
      owner_name: ownerName,
      state,
      sector,
      contact_email: email,
      contact_phone: normalizeString(body.contact_phone),
      lga,
      address: normalizeString(body.address),
      business_type: businessType,
      nin: kycPayload.NIN,
      bvn: kycPayload.BVN,
      cac_number: kycPayload.CAC,
      tin: kycPayload.TIN,
      review_status: "pending_review",
      created_by: profile.id,
    };
    const optionalOnboardingPayload = {
      registration_path: registrationPath,
      association_id: requiresAssociation ? associationId : null,
      verification_status: intendedVerificationStatus,
      registration_context: {
        ...(programme ? { programme } : {}),
        ...(source ? { source } : {}),
        ...(resolvedAssociationSlug ? { association_slug: resolvedAssociationSlug } : {}),
        ...(campaign ? { campaign: campaign.source, dedicated_registration: true } : {}),
      },
    };

    const msmeColumns = await getTableColumns(supabase, "msmes");
    const supportedOptionalPayload = pickSupportedOptionalFields(optionalOnboardingPayload, msmeColumns);
    const msmePayload = { ...baseMsmePayload, ...supportedOptionalPayload };
    const payloadKeys = Object.keys(msmePayload);
    const optionalColumnAvailability = Object.fromEntries(OPTIONAL_ONBOARDING_COLUMNS.map((column) => [column, msmeColumns.has(column)]));

    console.info("[register:msme-payload-prepared]", {
      finalMsmePayloadKeys: payloadKeys,
      registrationPath,
      associationId: requiresAssociation ? associationId : null,
      optionalColumnAvailability,
      supportedOptionalPayloadKeys: Object.keys(supportedOptionalPayload),
    });

    const { data: existingMsme } = await supabase
      .from("msmes")
      .select("id,msme_id")
      .eq("created_by", profile.id)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    const { data: msme, error: msmeError } = existingMsme?.id
      ? await supabase.from("msmes").update(msmePayload).eq("id", existingMsme.id).select("id,msme_id").single()
      : await supabase.from("msmes").insert(msmePayload).select("id,msme_id").single();

    if (msmeError || !msme?.id) {
      const safeMsmeInsertError = {
        error: "MSME_INSERT_FAILED",
        message: msmeError?.message ?? "MSME write returned no row.",
        code: msmeError?.code ?? null,
        details: msmeError?.details ?? null,
        hint: msmeError?.hint ?? null,
        payloadKeys: Object.keys(msmePayload),
        registrationPath,
        associationIdPresent: Boolean(associationId),
      };

      console.error("[register:profile-sync-failed]", safeMsmeInsertError);

      return NextResponse.json(safeMsmeInsertError, { status: 500 });
    }

    if (requiresAssociation) {
      const membershipType = registrationPath === "existing_association_member" ? "existing_member" : "join_request";
      const { error: membershipError } = await supabase.from("association_memberships").upsert(
        {
          association_id: associationId,
          msme_id: msme.id,
          user_id: profile.id,
          membership_type: membershipType,
          approval_status: "pending",
          reviewed_by: null,
          reviewed_at: null,
        },
        { onConflict: "association_id,msme_id" },
      );

      if (membershipError) {
        console.error("[register:association-membership-failed]", {
          error: {
            message: membershipError.message,
            code: membershipError.code ?? null,
            details: membershipError.details ?? null,
            hint: membershipError.hint ?? null,
          },
          registrationPath,
          associationId,
          msmeId: msme.id,
        });

        return NextResponse.json(
          { error: `Registration was created, but association approval setup failed. ${describeSupabaseError(membershipError)}` },
          { status: 500 },
        );
      }
    }

    await ensureWorkflowRecords(supabase, {
      msmeId: msme.id,
      overallStatus,
      checks,
    });

    if (programme === "lcdbo") {
      try {
        await createLcdboEnrolment({
          msmeId: msme.id,
          actorUserId: profile.id,
          source,
          client: supabase,
        });
      } catch (enrolmentError) {
        console.error("[register:lcdbo-enrolment-failed]", {
          msmeId: msme.id,
          message: enrolmentError instanceof Error ? enrolmentError.message : String(enrolmentError),
        });
        return NextResponse.json(
          { error: "Your DBIN profile was created, but LCDBO enrolment could not be queued. Sign in and use the LCDBO workspace to retry." },
          { status: 500 },
        );
      }
    }

    await supabase.from("activity_logs").insert([
      {
        actor_user_id: profile.id,
        action: "msme_registered",
        entity_type: "msme",
        entity_id: msme.id,
        metadata: { msme_id: msme.msme_id, source: source || "demo_admin_register", programme: programme || null, association_slug: resolvedAssociationSlug || null },
      },
      {
        actor_user_id: profile.id,
        action: "msme_submitted",
        entity_type: "msme",
        entity_id: msme.id,
        metadata: { status: intendedVerificationStatus, registration_path: registrationPath },
      },
    ]);

    return NextResponse.json({
      ok: true,
      msmeId: msme.msme_id,
      verificationStatus: intendedVerificationStatus,
      reviewStatus: baseMsmePayload.review_status,
      message: requiresAssociation
        ? "Registration successful. Your association will confirm your membership before DBIN verification."
        : "Registration successful. Your MSME onboarding is now in DBIN verification.",
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to complete registration.";
    return NextResponse.json({ error: mapRegistrationErrorMessage(message) }, { status: 500 });
  }
}
