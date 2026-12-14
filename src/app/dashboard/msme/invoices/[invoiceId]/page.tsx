import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { CalendarDays, Check, Clipboard, Download, Edit3, Info, Landmark, Mail, Plus, Save, Trash2, User, X } from "lucide-react";
import { getProviderWorkspaceContext } from "@/lib/data/provider-operations";
import { createServiceRoleSupabaseClient } from "@/lib/supabase/server";
import {
  assertInvoiceTransition,
  calculateLineTotal,
  formatDate,
  formatNaira,
  generatePublicInvoiceToken,
  invoiceFinancialFieldsLocked,
  invoiceStatusClasses,
  publicInvoiceTokenExpiry,
  recalculateInvoiceTotals,
} from "@/lib/data/invoicing";
import { filterPayloadByColumns, getTableColumns, logActivityEvent, logInvoiceEvent } from "@/lib/data/commercial-ops";
import { buildInvoiceBankingReadiness, loadMsmeBankingProfile, verificationStatusLabel } from "@/lib/data/msme-banking";
import { syncPaidInvoiceToBookkeeping, syncRefundInvoiceToBookkeeping } from "@/lib/data/bookkeeping";
import { DBIN_CANONICAL_ORIGIN } from "@/lib/routing/dbin-hosts";
import { CopyPublicLink } from "@/components/msme/copy-public-link";
export const runtime = "nodejs";

type InvoiceEmailNotice =
  | "invoice_email_sent"
  | "missing_customer_email"
  | "missing_invoice_items"
  | "invalid_invoice_total"
  | "email_not_configured"
  | "public_link_unavailable"
  | "pdf_generation_failed"
  | "email_send_failed";

function publicInvoicePath(invoice: { public_token?: string | null; public_token_revoked_at?: string | null }) {
  if (!invoice.public_token || invoice.public_token_revoked_at) return null;
  return `/invoice/${invoice.public_token}`;
}

async function loadInvoiceTotalsSnapshot(invoiceId: string) {
  const supabase = await createServiceRoleSupabaseClient();
  const { data, error } = await supabase.from("invoices").select("id,subtotal,vat_amount,total_amount,status").eq("id", invoiceId).maybeSingle();
  return { data, error };
}

function buildInvoiceStatusPayload(action: string, nowIso: string, invoiceColumns: Set<string>, paidAtIso?: string) {
  const status = action === "issue_invoice" ? "issued" : action === "mark_paid" ? "paid" : action === "mark_partially_paid" ? "partially_paid" : action === "refund_invoice" ? "refunded" : "cancelled";
  const payload: Record<string, unknown> = { status };

  if (action === "issue_invoice" && invoiceColumns.has("issued_at")) payload.issued_at = nowIso;
  if (action === "mark_paid" && invoiceColumns.has("paid_at")) payload.paid_at = paidAtIso ?? nowIso;
  if (action === "refund_invoice" && invoiceColumns.has("refunded_at")) payload.refunded_at = nowIso;
  if (action === "cancel_invoice" && invoiceColumns.has("cancelled_at")) payload.cancelled_at = nowIso;
  if (invoiceColumns.has("updated_at")) payload.updated_at = nowIso;

  return payload;
}

function invoiceStatusSelect(invoiceColumns: Set<string>) {
  const columns = ["id", "status"];
  for (const column of ["issued_at", "paid_at", "cancelled_at", "updated_at"]) {
    if (invoiceColumns.has(column)) columns.push(column);
  }
  return columns.join(",");
}

function redirectWithInvoiceEmailNotice(invoiceId: string, notice: InvoiceEmailNotice): never {
  const key = notice === "invoice_email_sent" ? "notice" : "error";
  redirect(`/dashboard/msme/invoices/${invoiceId}?${key}=${notice}`);
}

function formatEmailAmount(currency: string | null | undefined, totalAmount: number | string | null | undefined) {
  const amount = Number(totalAmount ?? 0).toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${String(currency ?? "₦")}${amount}`;
}

function resolveBusinessInvoiceName(msmeName?: string | null, providerName?: string | null) {
  return String(msmeName || providerName || "Your Business").trim();
}

function humanizeInvoiceValue(value: string | null | undefined) {
  return String(value ?? "")
    .replace(/[_-]/g, " ")
    .split(" ")
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(" ");
}

function buildWhiteLabelFromEmail(businessName: string) {
  const sender = process.env.DBIN_INVOICE_FROM_EMAIL?.trim() || process.env.LCDBO_CORRESPONDENCE_FROM_EMAIL?.trim();
  if (!sender) return null;
  const safeName = businessName.replace(/[<>"\r\n]/g, "").trim() || "DBIN Business";
  const address = sender.match(/<([^<>]+)>/)?.[1] ?? sender;
  return `${safeName} <${address}>`;
}

async function sendInvoiceEmailAction(formData: FormData) {
  "use server";
  const workspace = await getProviderWorkspaceContext();
  const supabase = await createServiceRoleSupabaseClient();
  const invoiceId = String(formData.get("invoice_id") ?? "").trim();

  if (!invoiceId) redirect("/dashboard/msme/invoices?error=missing_invoice");

  const { data: invoice, error } = await supabase
    .from("invoices")
    .select("id,invoice_number,customer_name,customer_email,due_date,total_amount,currency,public_token,public_token_revoked_at,public_token_expires_at")
    .eq("id", invoiceId)
    .eq("provider_profile_id", workspace.provider.id)
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (!invoice) redirect("/dashboard/msme/invoices?error=missing_invoice");

  const { data: items, error: itemError } = await supabase
    .from("invoice_items")
    .select("id")
    .eq("invoice_id", invoiceId)
    .limit(1);

  if (itemError) throw new Error(itemError.message);

  const customerEmail = String(invoice.customer_email ?? "").trim();
  if (!customerEmail) redirectWithInvoiceEmailNotice(invoiceId, "missing_customer_email");
  if ((items ?? []).length === 0) redirectWithInvoiceEmailNotice(invoiceId, "missing_invoice_items");
  if (Number(invoice.total_amount ?? 0) <= 0) redirectWithInvoiceEmailNotice(invoiceId, "invalid_invoice_total");

  const resendApiKey = process.env.RESEND_API_KEY;
  if (!resendApiKey) redirectWithInvoiceEmailNotice(invoiceId, "email_not_configured");

  const publicPath = publicInvoicePath(invoice);
  const publicLink = publicPath && invoice.public_token_expires_at && new Date(invoice.public_token_expires_at).getTime() > Date.now()
    ? `${DBIN_CANONICAL_ORIGIN}${publicPath}` : null;
  if (!publicLink) redirectWithInvoiceEmailNotice(invoiceId, "public_link_unavailable");
  const businessName = resolveBusinessInvoiceName(workspace.msme.business_name, workspace.provider.display_name);
  const invoiceNumber = String(invoice.invoice_number ?? invoice.id);
  const subject = `Invoice ${invoiceNumber} from ${businessName}`;
  const body = [
    `Hello ${invoice.customer_name},`,
    "",
    `Your invoice ${invoiceNumber} from ${businessName} is ready.`,
    "",
    `Amount: ${formatEmailAmount(invoice.currency, invoice.total_amount)}`,
    `Due date: ${formatDate(invoice.due_date)}`,
    `View invoice: ${publicLink}`,
    "",
    "Thank you,",
    businessName,
  ].join("\n");
  const fromEmail = buildWhiteLabelFromEmail(businessName);
  if (!fromEmail) redirectWithInvoiceEmailNotice(invoiceId, "email_not_configured");

  const resendResponse = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${resendApiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: fromEmail,
      to: [customerEmail],
      subject,
      text: body,
      html: `<p>Hello ${String(invoice.customer_name).replace(/[&<>"']/g, "")},</p><p>Your invoice <strong>${invoiceNumber.replace(/[&<>"']/g, "")}</strong> from ${businessName.replace(/[&<>"']/g, "")} is ready.</p><p><a href="${publicLink}">View invoice</a></p>`,
    }),
  });

  const resendResult = (await resendResponse.json().catch(() => null)) as { id?: string; message?: string } | null;
  if (!resendResponse.ok) {
    console.error("[invoice-email:send-failed]", { operation: "invoice_email_send", invoiceId, status: resendResponse.status, message: resendResult?.message ?? null });
    redirectWithInvoiceEmailNotice(invoiceId, "email_send_failed");
  }

  await logInvoiceEvent(supabase, {
    invoiceId,
    eventType: "invoice_sent_email",
    actorRole: workspace.role,
    actorId: workspace.msme.id,
    source: "provider_dashboard",
    metadata: { resend_id: resendResult?.id ?? null, public_link_enabled: Boolean(publicLink) },
  });

  revalidatePath(`/dashboard/msme/invoices/${invoiceId}`);
  redirectWithInvoiceEmailNotice(invoiceId, "invoice_email_sent");
}

async function invoiceMutationAction(formData: FormData) {
  "use server";
  const workspace = await getProviderWorkspaceContext();
  const supabase = await createServiceRoleSupabaseClient();

  const invoiceId = String(formData.get("invoice_id") ?? "");
  const action = String(formData.get("action") ?? "");
  const nowIso = new Date().toISOString();
  console.info("[invoice-mutation:start]", { action, invoiceId, providerId: workspace.provider.id });

  const { data: invoice, error: loadError } = await supabase
    .from("invoices")
    .select("id,provider_profile_id,status,total_amount")
    .eq("id", invoiceId)
    .eq("provider_profile_id", workspace.provider.id)
    .maybeSingle();

  if (loadError || !invoice) throw new Error("Invoice not found for this provider.");
  console.info("[invoice-mutation:invoice-loaded]", { operation: "invoice_mutation", invoiceId, providerId: workspace.provider.id, status: invoice.status });

  if (action === "add_item") {
    if (invoiceFinancialFieldsLocked(invoice.status)) throw new Error("Financial fields are locked after invoice issuance.");
    if (!invoiceId) throw new Error("Missing invoiceId before adding invoice item");
    const quantity = Number(formData.get("quantity") ?? 1);
    const unitPrice = Number(formData.get("unit_price") ?? 0);
    const lineTotal = calculateLineTotal(quantity, unitPrice);
    const payload = {
      invoice_id: invoiceId,
      item_name: String(formData.get("item_name") ?? "").trim(),
      description: String(formData.get("description") ?? "").trim() || null,
      quantity,
      unit_price: unitPrice,
      line_total: lineTotal,
      vat_applicable: String(formData.get("vat_applicable") ?? "on") === "on",
    };
    console.info("[invoice-mutation:add-item]", { operation: "add_item", invoiceId, providerId: workspace.provider.id });
    const { data: insertedRows, error } = await supabase.from("invoice_items").insert(payload).select("id,invoice_id,item_name,quantity,unit_price,line_total,vat_applicable");
    if (error) throw new Error(error.message);
    console.info("[invoice-mutation:add-item:insert-result]", { operation: "add_item", invoiceId, status: insertedRows?.length ? "inserted" : "empty" });
    await recalculateInvoiceTotals(invoiceId);
    console.info("[invoice-mutation:add-item:totals-recalculated]", { operation: "invoice_totals_recalculate", invoiceId, status: "updated" });
  }

  if (action === "update_item") {
    if (invoiceFinancialFieldsLocked(invoice.status)) throw new Error("Financial fields are locked after invoice issuance.");
    const itemId = String(formData.get("item_id") ?? "");
    const quantity = Number(formData.get("quantity") ?? 1);
    const unitPrice = Number(formData.get("unit_price") ?? 0);
    const lineTotal = calculateLineTotal(quantity, unitPrice);
    const itemColumns = await getTableColumns(supabase, "invoice_items");
    const payload = filterPayloadByColumns(
      {
        item_name: String(formData.get("item_name") ?? "").trim(),
        description: String(formData.get("description") ?? "").trim() || null,
        quantity,
        unit_price: unitPrice,
        line_total: lineTotal,
        vat_applicable: String(formData.get("vat_applicable") ?? "") === "on",
      },
      itemColumns
    );
    console.info("[invoice-mutation:update-item]", { invoiceId, itemId, operation: "update_item" });
    const { data: updatedRows, error } = await supabase
      .from("invoice_items")
      .update(payload)
      .eq("id", itemId)
      .eq("invoice_id", invoiceId)
      .select("id,invoice_id,item_name,quantity,unit_price,line_total,vat_applicable");
    if (error) throw new Error(error.message);
    console.info("[invoice-mutation:update-item:update-result]", { operation: "update_item", invoiceId, status: updatedRows?.length ? "updated" : "empty" });
  }

  if (action === "remove_item") {
    if (invoiceFinancialFieldsLocked(invoice.status)) throw new Error("Financial fields are locked after invoice issuance.");
    const itemId = String(formData.get("item_id") ?? "");
    console.info("[invoice-mutation:remove-item]", { operation: "remove_item", invoiceId, providerId: workspace.provider.id });
    const { error } = await supabase.from("invoice_items").delete().eq("id", itemId).eq("invoice_id", invoiceId);
    if (error) throw new Error(error.message);
  }

  if (action === "issue_invoice" || action === "cancel_invoice" || action === "refund_invoice") {
    const toStatus = action === "issue_invoice" ? "issued" : action === "refund_invoice" ? "refunded" : "cancelled";
    assertInvoiceTransition(invoice.status, toStatus);
    const invoiceColumns = await getTableColumns(supabase, "invoices");
    const payload = buildInvoiceStatusPayload(action, nowIso, invoiceColumns);
    const selectColumns = invoiceStatusSelect(invoiceColumns);
    console.info("[invoice-status][action]", action);
    console.info("[invoice-status][invoice-id]", invoiceId);
    console.info("[invoice-mutation:status-update:before]", { operation: action, invoiceId, providerId: workspace.provider.id, status: invoice.status });
    const { data: updatedRows, error } = await supabase
      .from("invoices")
      .update(payload)
      .eq("id", invoiceId)
      .eq("provider_profile_id", workspace.provider.id)
      .select(selectColumns);
    console.info("[invoice-status][update-result]", { operation: action, invoiceId, providerId: workspace.provider.id, status: (updatedRows as any)?.[0]?.status ?? null, message: error?.message ?? null });
    if (error) throw new Error(error.message);
    console.info("[invoice-mutation:status-update:result]", { operation: action, invoiceId, status: (updatedRows as any)?.[0]?.status ?? null });
    if (action === "refund_invoice") {
      await syncRefundInvoiceToBookkeeping({
        invoiceId,
        actorRole: workspace.role,
        actorId: workspace.appUserId,
      });
    }
  }

  if (action === "mark_paid") {
    assertInvoiceTransition(invoice.status, "paid");
    const paidReference = String(formData.get("payment_reference") ?? "").trim() || `MANUAL-${Date.now()}`;
    const paidDate = String(formData.get("payment_date") ?? "").trim();
    const paidNote = String(formData.get("payment_note") ?? "").trim() || null;
    const paidAtIso = paidDate ? new Date(paidDate).toISOString() : nowIso;

    const paymentColumns = await getTableColumns(supabase, "invoice_payments");
    let syncedPaymentId: string | null = null;
    if (paymentColumns.has("invoice_id")) {
      const paymentPayload = filterPayloadByColumns(
        {
          invoice_id: invoiceId,
          payment_reference: paidReference,
          payment_method: "manual_provider_confirmation",
          payment_status: "success",
          amount: Number(invoice.total_amount ?? 0),
          paid_at: paidAtIso,
          note: paidNote,
          metadata: paidNote ? { note: paidNote } : undefined,
          created_at: nowIso,
        },
        paymentColumns
      );
      const { data: paymentRow, error: paymentError } = await supabase.from("invoice_payments").insert(paymentPayload).select("id").maybeSingle();
      if (paymentError) console.info("[invoice-mark-paid:payment-fallback]", { operation: "mark_paid", invoiceId, providerId: workspace.provider.id, message: paymentError.message });
      syncedPaymentId = paymentRow?.id ?? null;
    }

    const invoiceColumns = await getTableColumns(supabase, "invoices");
    const invoiceUpdate = buildInvoiceStatusPayload(action, nowIso, invoiceColumns, paidAtIso);
    const selectColumns = invoiceStatusSelect(invoiceColumns);
    console.info("[invoice-status][action]", action);
    console.info("[invoice-status][invoice-id]", invoiceId);
    const { data: updatedRows, error: updateError } = await supabase
      .from("invoices")
      .update(invoiceUpdate)
      .eq("id", invoiceId)
      .eq("provider_profile_id", workspace.provider.id)
      .select(selectColumns);
    console.info("[invoice-status][update-result]", { operation: action, invoiceId, providerId: workspace.provider.id, status: (updatedRows as any)?.[0]?.status ?? null, message: updateError?.message ?? null });
    if (updateError) throw new Error(updateError.message);

    await logInvoiceEvent(supabase, {
      invoiceId,
      eventType: "invoice_marked_paid",
      actorRole: workspace.role,
      actorId: workspace.msme.id,
      source: "provider_manual_reconciliation",
      fromStatus: String(invoice.status ?? "draft"),
      toStatus: "paid",
      metadata: { payment_reference: paidReference, payment_date: paidAtIso, note: paidNote },
    });

    await logActivityEvent(supabase, {
      action: "invoice_marked_paid",
      entityType: "invoice",
      entityId: invoiceId,
      actorUserId: workspace.appUserId,
      metadata: { payment_reference: paidReference },
    });

    await syncPaidInvoiceToBookkeeping({
      invoiceId,
      paymentId: syncedPaymentId,
      actorRole: workspace.role,
      actorId: workspace.appUserId,
    });
  }

  if (action === "regenerate_public_token" || action === "revoke_public_token") {
    if (["cancelled", "refunded"].includes(invoice.status) && action === "regenerate_public_token") {
      throw new Error("Public links cannot be regenerated for cancelled or refunded invoices.");
    }
    const invoiceColumns = await getTableColumns(supabase, "invoices");
    const payload = filterPayloadByColumns(
      action === "regenerate_public_token"
        ? {
            public_token: generatePublicInvoiceToken(),
            public_token_expires_at: publicInvoiceTokenExpiry(),
            public_token_revoked_at: null,
            updated_at: nowIso,
          }
        : {
            public_token_revoked_at: nowIso,
            updated_at: nowIso,
          },
      invoiceColumns
    );
    const { error: tokenError } = await supabase
      .from("invoices")
      .update(payload)
      .eq("id", invoiceId)
      .eq("provider_profile_id", workspace.provider.id);
    if (tokenError) throw new Error(tokenError.message);
  }

  if (["add_item", "update_item", "remove_item"].includes(action)) {
    await recalculateInvoiceTotals(invoiceId);
    console.info("[invoice-mutation:totals-recalculated]", { operation: "invoice_totals_recalculate", invoiceId, status: "updated" });
    const { error: afterTotalsError } = await loadInvoiceTotalsSnapshot(invoiceId);
    console.info("[invoice-mutation:totals-after]", { operation: "invoice_totals_recalculate", invoiceId, message: afterTotalsError?.message ?? null });
  }

  await logInvoiceEvent(supabase, {
    invoiceId,
    eventType: action,
    actorRole: workspace.role,
    actorId: workspace.msme.id,
    source: "provider_dashboard",
    fromStatus: String(invoice.status ?? "draft"),
    toStatus:
      action === "issue_invoice"
        ? "issued"
        : action === "cancel_invoice"
          ? "cancelled"
          : action === "mark_paid"
            ? "paid"
            : action === "refund_invoice"
              ? "refunded"
              : null,
    metadata: {},
  });

  revalidatePath(`/dashboard/msme/invoices/${invoiceId}`);
  revalidatePath("/dashboard/msme/invoices");
  revalidatePath("/dashboard/msme/revenue");
  revalidatePath(`/invoice/${invoiceId}`);
  console.info("[invoice-mutation:revalidated]", { operation: "invoice_mutation", invoiceId, providerId: workspace.provider.id });
  const notice =
    action === "issue_invoice"
      ? "invoice_issued"
      : action === "cancel_invoice"
        ? "invoice_cancelled"
        : action === "mark_paid"
          ? "invoice_paid"
          : action === "regenerate_public_token"
            ? "public_token_regenerated"
            : action === "revoke_public_token"
              ? "public_token_revoked"
              : action === "remove_item"
                ? "item_removed"
                : "item_saved";
  redirect(`/dashboard/msme/invoices/${invoiceId}?notice=${notice}`);
}

export default async function MsmeInvoiceDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ invoiceId: string }>;
  searchParams: Promise<{ error?: string; notice?: string }>;
}) {
  const { invoiceId } = await params;
  const query = await searchParams;
  const workspace = await getProviderWorkspaceContext();
  const supabase = await createServiceRoleSupabaseClient();

  const { data: invoice, error } = await supabase
    .from("invoices")
    .select("id,invoice_number,customer_name,customer_email,customer_phone,status,due_date,issued_at,subtotal,vat_rate,vat_amount,total_amount,currency,public_token,public_token_expires_at,public_token_revoked_at")
    .eq("id", invoiceId)
    .eq("msme_id", workspace.msme.id)
    .maybeSingle();

  console.info("[msme-invoice-detail:read]", {
    operation: "msme_invoice_detail_read",
    providerId: workspace.provider.id,
    providerProfileId: workspace.provider.id,
    msmeId: workspace.msme.id,
    queryTable: "invoices",
    ownershipField: "msme_id",
    readCount: invoice ? 1 : 0,
    code: error?.code ?? null,
    message: error?.message ?? null,
  });
  if (error) throw new Error(error.message);
  if (!invoice) redirect("/dashboard/msme/invoices");

  const { data: items, error: itemError } = await supabase
    .from("invoice_items")
    .select("id,item_name,description,quantity,unit_price,line_total,vat_applicable")
    .eq("invoice_id", invoiceId)
    .order("created_at", { ascending: true });

  if (itemError) throw new Error(itemError.message);

  const invoicePdfUrl = `/api/msme/invoices/${invoice.id}/pdf`;
  const invoicePublicPath = publicInvoicePath(invoice);
  const invoicePublicUrl = invoicePublicPath && (!invoice.public_token_expires_at || new Date(invoice.public_token_expires_at).getTime() > Date.now())
    ? `${DBIN_CANONICAL_ORIGIN}${invoicePublicPath}` : null;
  const bankingReadiness = buildInvoiceBankingReadiness(await loadMsmeBankingProfile(supabase, workspace.msme.id));
  const phoneDigits = String(invoice.customer_phone ?? "").replace(/\D/g, "");
  const businessName = resolveBusinessInvoiceName(workspace.msme.business_name, workspace.provider.display_name);
  const whatsappBody = encodeURIComponent(
    [
      `Hello ${invoice.customer_name}, your invoice ${invoice.invoice_number} from ${businessName} is ready.`,
      "",
      `Amount: ${formatNaira(invoice.total_amount)}`,
      `Due date: ${formatDate(invoice.due_date)}`,
      invoicePublicUrl ? `View invoice: ${invoicePublicUrl}` : "Public access is currently disabled.",
    ].join("\n")
  );
  const whatsappHref = phoneDigits ? `https://wa.me/${phoneDigits}?text=${whatsappBody}` : null;
  const invoiceItems = items ?? [];
  const invoiceStatus = String(invoice.status ?? "draft");
  const invoiceStatusLabel = invoiceStatus.replaceAll("_", " ");
  const invoiceDateLabel = formatDate(invoice.issued_at ?? invoice.due_date);
  const dueDateLabel = formatDate(invoice.due_date);

  return (
    <section className="space-y-6">
      {query.error ? (
        <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
          {query.error === "missing_customer_email"
            ? "Add a customer email before sending this invoice."
            : query.error === "missing_invoice_items"
              ? "Add at least one invoice item before sending this invoice."
              : query.error === "invalid_invoice_total"
                ? "Invoice total must be greater than zero before sending."
                : query.error === "email_not_configured"
                  ? "Email sending is not configured. Set a verified invoice sender and try again."
                  : query.error === "public_link_unavailable"
                    ? "Generate a new public invoice link before sending by email."
                  : query.error === "pdf_generation_failed"
                    ? "Unable to generate the invoice PDF attachment."
                    : query.error === "email_send_failed"
                      ? "Unable to send invoice email right now."
                      : "Unable to send invoice email."}
        </p>
      ) : null}

      {query.notice ? (
        <p className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
          {query.notice === "invoice_issued"
            ? "Invoice issued successfully."
            : query.notice === "invoice_email_sent"
              ? "Invoice sent successfully."
              : query.notice === "invoice_cancelled"
                ? "Invoice cancelled successfully."
                : query.notice === "invoice_paid"
                  ? "Invoice marked as paid successfully."
                  : query.notice === "public_token_regenerated"
                    ? "Public invoice access link regenerated."
                    : query.notice === "public_token_revoked"
                      ? "Public invoice access link revoked."
                      : query.notice === "item_removed"
                        ? "Invoice item removed and totals refreshed."
                        : "Invoice item saved and totals refreshed."}
        </p>
      ) : null}

      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_360px]">
        <div className="space-y-6">
          <header className="rounded-lg border border-slate-200 bg-white px-5 py-5 shadow-sm sm:px-6">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
              <div>
                <p className="text-sm font-semibold text-slate-900">{businessName}</p>
                <div className="mt-1 flex flex-wrap items-center gap-3">
                  <h2 className="text-2xl font-bold tracking-tight text-slate-950 sm:text-3xl">{invoice.invoice_number}</h2>
                  <span className={`inline-flex w-fit rounded-md border px-2.5 py-1 text-xs font-bold uppercase ${invoiceStatusClasses(invoiceStatus)}`}>
                    {invoiceStatusLabel}
                  </span>
                </div>
              </div>
            </div>

            <div className="mt-7 grid gap-6 lg:grid-cols-[1.15fr_0.75fr_1fr]">
              <div className="flex items-start gap-3">
                <User className="mt-0.5 h-5 w-5 text-slate-500" />
                <div>
                  <p className="text-sm font-semibold text-slate-700">Customer</p>
                  <p className="mt-2 text-base font-bold text-slate-900">{invoice.customer_name}</p>
                  <p className="mt-1 break-all text-sm font-medium text-slate-600">{invoice.customer_email ?? "No email on file"}</p>
                  <p className="mt-1 text-sm font-medium text-slate-600">{invoice.customer_phone ?? "No customer phone"}</p>
                </div>
              </div>

              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-1">
                <div className="flex items-start gap-3">
                  <CalendarDays className="mt-0.5 h-5 w-5 text-slate-500" />
                  <div>
                    <p className="text-sm font-semibold text-slate-700">Invoice date</p>
                    <p className="mt-2 text-base font-bold text-slate-900">{invoiceDateLabel}</p>
                  </div>
                </div>
                <div className="flex items-start gap-3">
                  <CalendarDays className="mt-0.5 h-5 w-5 text-slate-500" />
                  <div>
                    <p className="text-sm font-semibold text-slate-700">Due date</p>
                    <p className="mt-2 text-base font-bold text-slate-900">{dueDateLabel}</p>
                  </div>
                </div>
              </div>

            </div>
          </header>

          <article className="overflow-hidden rounded-lg border border-slate-200 bg-white shadow-sm">
            <div className="flex flex-col gap-3 border-b border-slate-100 px-5 py-5 sm:flex-row sm:items-start sm:justify-between sm:px-6">
              <div>
                <h3 className="text-xl font-bold text-slate-950">Invoice items</h3>
                <p className="mt-1 text-sm font-medium text-slate-500">Review line items, VAT treatment, and totals before sending.</p>
              </div>
              <button
                type="button"
                className="inline-flex w-fit items-center justify-center gap-2 rounded-lg border border-emerald-300 bg-white px-3.5 py-2 text-sm font-bold text-emerald-700 hover:bg-emerald-50"
              >
                <Plus className="h-4 w-4" />
                Add item
              </button>
            </div>

            <div className="hidden overflow-x-auto lg:block">
              <div className="min-w-[980px] p-5">
                <div className="overflow-hidden rounded-lg border border-slate-200">
                  <div className="grid grid-cols-[1.1fr_1.75fr_0.45fr_0.8fr_0.55fr_0.85fr_0.7fr] gap-4 border-b border-slate-200 bg-slate-50 px-4 py-3 text-xs font-bold uppercase text-slate-500">
                    <span>Item</span>
                    <span>Description</span>
                    <span className="text-center">Qty</span>
                    <span className="text-right">Unit price</span>
                    <span className="text-center">VAT</span>
                    <span className="text-right">Line total</span>
                    <span className="text-right">Actions</span>
                  </div>
                  {invoiceItems.map((item) => (
                    <div key={item.id} className="grid grid-cols-[1.1fr_1.75fr_0.45fr_0.8fr_0.55fr_0.85fr_0.7fr] gap-4 border-b border-slate-100 px-4 py-4 last:border-b-0">
                      <form id={`update-item-${item.id}`} action={invoiceMutationAction} className="contents">
                        <input type="hidden" name="action" value="update_item" />
                        <input type="hidden" name="invoice_id" value={invoice.id} />
                        <input type="hidden" name="item_id" value={item.id} />
                        <input name="item_name" defaultValue={item.item_name} className="h-10 w-full rounded-md border border-transparent bg-transparent px-0 text-sm font-bold text-slate-900 outline-none focus:border-emerald-300 focus:bg-white focus:px-3 focus:ring-2 focus:ring-emerald-100" />
                        <input name="description" defaultValue={item.description ?? ""} className="h-10 w-full rounded-md border border-transparent bg-transparent px-0 text-sm font-medium text-slate-700 outline-none focus:border-emerald-300 focus:bg-white focus:px-3 focus:ring-2 focus:ring-emerald-100" />
                        <input name="quantity" type="number" step={0.01} min={0.01} defaultValue={item.quantity} className="h-10 w-full rounded-md border border-transparent bg-transparent px-0 text-center text-sm font-bold text-slate-900 outline-none focus:border-emerald-300 focus:bg-white focus:px-2 focus:ring-2 focus:ring-emerald-100" />
                        <input name="unit_price" type="number" step={0.01} min={0} defaultValue={item.unit_price} className="h-10 w-full rounded-md border border-transparent bg-transparent px-0 text-right text-sm font-bold text-slate-900 outline-none focus:border-emerald-300 focus:bg-white focus:px-2 focus:ring-2 focus:ring-emerald-100" />
                        <label className="inline-flex h-10 items-center justify-center gap-2 text-sm font-bold text-slate-700">
                          <input type="checkbox" name="vat_applicable" defaultChecked={item.vat_applicable} className="h-4 w-4 rounded border-slate-300 text-emerald-700 focus:ring-emerald-600" />
                          <span className="rounded-md border border-emerald-200 bg-emerald-50 px-2 py-1 text-xs font-bold text-emerald-700">VAT</span>
                        </label>
                        <p className="flex h-10 items-center justify-end text-sm font-bold text-slate-950">{formatNaira(item.line_total)}</p>
                      </form>
                      <div className="flex h-10 items-center justify-end gap-2">
                        <button
                          type="submit"
                          form={`update-item-${item.id}`}
                          className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-emerald-100 bg-white text-emerald-700 hover:bg-emerald-50"
                          aria-label="Save invoice item"
                          title="Save invoice item"
                        >
                          <Edit3 className="h-4 w-4" />
                        </button>
                        <form action={invoiceMutationAction}>
                          <input type="hidden" name="action" value="remove_item" />
                          <input type="hidden" name="invoice_id" value={invoice.id} />
                          <input type="hidden" name="item_id" value={item.id} />
                          <button
                            className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-red-100 bg-white text-red-600 hover:bg-red-50"
                            aria-label="Remove invoice item"
                            title="Remove invoice item"
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        </form>
                      </div>
                    </div>
                  ))}

                  <form action={invoiceMutationAction} className="grid grid-cols-[1.1fr_1.75fr_0.45fr_0.8fr_0.55fr_0.85fr_0.7fr] gap-4 bg-white px-4 py-4">
                    <input type="hidden" name="action" value="add_item" />
                    <input type="hidden" name="invoice_id" value={invoice.id} />
                    <input required name="item_name" placeholder="Item name" className="h-10 rounded-lg border border-slate-200 px-3 text-sm font-medium outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-100" />
                    <input name="description" placeholder="Description" className="h-10 rounded-lg border border-slate-200 px-3 text-sm font-medium outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-100" />
                    <input name="quantity" type="number" step={0.01} min={0.01} defaultValue={1} className="h-10 rounded-lg border border-slate-200 px-3 text-center text-sm font-medium outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-100" />
                    <input name="unit_price" type="number" step={0.01} min={0} defaultValue={0} className="h-10 rounded-lg border border-slate-200 px-3 text-right text-sm font-medium outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-100" />
                    <label className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-white text-sm font-bold text-slate-700">
                      <input type="checkbox" name="vat_applicable" defaultChecked className="h-4 w-4 rounded border-slate-300 text-emerald-700 focus:ring-emerald-600" />
                      VAT
                    </label>
                    <p className="flex h-10 items-center justify-end text-sm font-bold text-slate-950">₦0.00</p>
                    <div className="flex h-10 items-center justify-end gap-2">
                      <button
                        type="submit"
                        className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-emerald-100 bg-white text-emerald-700 hover:bg-emerald-50"
                        aria-label="Add invoice item"
                        title="Add invoice item"
                      >
                        <Save className="h-4 w-4" />
                      </button>
                      <button
                        type="reset"
                        className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-500 hover:bg-slate-50"
                        aria-label="Clear invoice item"
                        title="Clear invoice item"
                      >
                        <X className="h-4 w-4" />
                      </button>
                    </div>
                  </form>
                </div>
                <p className="mt-4 text-sm font-medium text-slate-500">All amounts in NGN</p>
              </div>
            </div>

            <div className="grid gap-3 p-4 lg:hidden">
              {invoiceItems.map((item) => (
                <article key={item.id} className="rounded-lg border border-slate-200 bg-white p-4">
                  <form id={`mobile-update-item-${item.id}`} action={invoiceMutationAction} className="space-y-3">
                    <input type="hidden" name="action" value="update_item" />
                    <input type="hidden" name="invoice_id" value={invoice.id} />
                    <input type="hidden" name="item_id" value={item.id} />
                    <div>
                      <label className="mb-1 block text-xs font-bold uppercase text-slate-500">Item</label>
                      <input name="item_name" defaultValue={item.item_name} className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm font-bold text-slate-900 outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-100" />
                    </div>
                    <div>
                      <label className="mb-1 block text-xs font-bold uppercase text-slate-500">Description</label>
                      <input name="description" defaultValue={item.description ?? ""} className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm font-medium text-slate-900 outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-100" />
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="mb-1 block text-xs font-bold uppercase text-slate-500">Qty</label>
                        <input name="quantity" type="number" step={0.01} min={0.01} defaultValue={item.quantity} className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm font-medium text-slate-900 outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-100" />
                      </div>
                      <div>
                        <label className="mb-1 block text-xs font-bold uppercase text-slate-500">Unit price</label>
                        <input name="unit_price" type="number" step={0.01} min={0} defaultValue={item.unit_price} className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm font-medium text-slate-900 outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-100" />
                      </div>
                    </div>
                    <div className="flex items-center justify-between gap-3 rounded-lg bg-slate-50 px-3 py-2">
                      <label className="inline-flex items-center gap-2 text-sm font-bold text-slate-700">
                        <input type="checkbox" name="vat_applicable" defaultChecked={item.vat_applicable} className="h-4 w-4 rounded border-slate-300 text-emerald-700" />
                        VAT
                      </label>
                      <span className="text-sm font-bold text-slate-950">{formatNaira(item.line_total)}</span>
                    </div>
                  </form>
                  <div className="mt-3 flex gap-2">
                    <button type="submit" form={`mobile-update-item-${item.id}`} className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm font-bold text-emerald-700 hover:bg-emerald-100">
                      <Save className="h-4 w-4" />
                      Save item
                    </button>
                    <form action={invoiceMutationAction} className="flex-1">
                      <input type="hidden" name="action" value="remove_item" />
                      <input type="hidden" name="invoice_id" value={invoice.id} />
                      <input type="hidden" name="item_id" value={item.id} />
                      <button className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-red-200 bg-white px-3 py-2 text-sm font-bold text-red-700 hover:bg-red-50">
                        <Trash2 className="h-4 w-4" />
                        Remove
                      </button>
                    </form>
                  </div>
                </article>
              ))}

              <form action={invoiceMutationAction} className="grid gap-3 rounded-lg border border-slate-200 bg-white p-4">
                <input type="hidden" name="action" value="add_item" />
                <input type="hidden" name="invoice_id" value={invoice.id} />
                <input required name="item_name" placeholder="Item name" className="rounded-lg border border-slate-200 px-3 py-2 text-sm outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-100" />
                <input name="description" placeholder="Description" className="rounded-lg border border-slate-200 px-3 py-2 text-sm outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-100" />
                <div className="grid grid-cols-2 gap-3">
                  <input name="quantity" type="number" step={0.01} min={0.01} defaultValue={1} className="rounded-lg border border-slate-200 px-3 py-2 text-sm outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-100" />
                  <input name="unit_price" type="number" step={0.01} min={0} defaultValue={0} className="rounded-lg border border-slate-200 px-3 py-2 text-sm outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-100" />
                </div>
                <div className="flex items-center justify-between gap-3">
                  <label className="inline-flex items-center gap-2 rounded-lg bg-white text-sm font-bold text-slate-700">
                    <input type="checkbox" name="vat_applicable" defaultChecked className="h-4 w-4 rounded border-slate-300 text-emerald-700" />
                    VAT
                  </label>
                  <button type="submit" className="inline-flex items-center justify-center gap-2 rounded-lg bg-emerald-700 px-4 py-2 text-sm font-bold text-white hover:bg-emerald-800">
                    <Save className="h-4 w-4" />
                    Add item
                  </button>
                </div>
              </form>
              <p className="px-1 text-sm font-medium text-slate-500">All amounts in NGN</p>
            </div>
          </article>

          <section className="rounded-lg border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
            <h3 className="text-xl font-bold text-slate-950">Invoice timeline</h3>
            <div className="mt-5 space-y-0">
              {[
                { icon: Clipboard, title: "Invoice created", body: "Invoice has been created as a draft.", time: invoiceDateLabel },
                { icon: Edit3, title: "Draft saved", body: "Invoice details updated.", time: query.notice ? "Just now" : invoiceDateLabel },
                { icon: Clipboard, title: "Lifecycle status", body: invoiceStatus === "draft" ? "Draft invoices can still be edited." : "Financial fields are locked after issuance.", time: invoiceStatus === "draft" ? "—" : invoiceStatusLabel },
              ].map((event, index, events) => {
                const Icon = event.icon;
                return (
                  <div key={event.title} className="grid grid-cols-[36px_minmax(0,1fr)_auto] gap-4">
                    <div className="flex flex-col items-center">
                      <span
                        className={`inline-flex h-9 w-9 items-center justify-center rounded-full ${
                          index === 0 ? "bg-emerald-100 text-emerald-700" : index === 1 ? "bg-blue-100 text-blue-700" : "bg-slate-100 text-slate-600"
                        }`}
                      >
                        <Icon className="h-4 w-4" />
                      </span>
                      {index < events.length - 1 ? <span className="h-9 w-px bg-slate-200" /> : null}
                    </div>
                    <div className="pb-7">
                      <p className="text-sm font-bold text-slate-900">{event.title}</p>
                      <p className="mt-1 text-sm font-medium text-slate-600">{event.body}</p>
                    </div>
                    <p className="hidden whitespace-nowrap text-sm font-medium text-slate-500 sm:block">{event.time}</p>
                  </div>
                );
              })}
            </div>
          </section>

          <div className="rounded-lg border border-emerald-100 bg-emerald-50 px-5 py-4 text-sm font-semibold text-emerald-800">
            <Check className="mr-2 inline h-4 w-4" />
            Tip: Issue your invoice when you are ready to notify the customer. You can still edit while in draft mode.
          </div>
        </div>

        <aside className="space-y-4">
          <section className="rounded-lg border border-slate-200 bg-white shadow-sm">
            <div className="border-b border-slate-100 p-5">
              <h3 className="text-xl font-bold text-slate-950">Summary</h3>
              <div className="mt-5 space-y-4">
                <p className="flex justify-between gap-4 text-base font-semibold text-slate-700">
                  <span>Subtotal</span>
                  <span className="text-right font-bold text-slate-950">{formatNaira(invoice.subtotal)}</span>
                </p>
                <p className="flex justify-between gap-4 text-base font-semibold text-slate-700">
                  <span>VAT ({invoice.vat_rate}%)</span>
                  <span className="text-right font-bold text-slate-950">{formatNaira(invoice.vat_amount)}</span>
                </p>
              </div>
            </div>
            <div className="border-b border-slate-100 p-5">
              <div className="rounded-lg bg-emerald-50/55 px-4 py-4">
                <p className="text-base font-bold text-slate-800">Total amount</p>
                <p className="mt-1 text-3xl font-black tracking-tight text-slate-950">{formatNaira(invoice.total_amount)}</p>
              </div>
            </div>
            <div className="p-5">
              <div className="flex items-start justify-between gap-4">
                <div>
                  <p className="text-base font-bold text-slate-900">Invoice status</p>
                  <p className="mt-2 text-sm font-medium text-slate-500">Created on {invoiceDateLabel}</p>
                </div>
                <span className={`inline-flex rounded-md border px-2.5 py-1 text-xs font-bold uppercase ${invoiceStatusClasses(invoiceStatus)}`}>{invoiceStatusLabel}</span>
              </div>
            </div>
          </section>

          <section className="space-y-3 rounded-lg border border-slate-200 bg-white p-5 shadow-sm">
            <div>
              <h3 className="text-xl font-bold text-slate-950">Status actions</h3>
              <p className="mt-1 text-sm font-medium text-slate-500">Update lifecycle and payment state.</p>
            </div>
            <a
              href={invoicePdfUrl}
              download
              className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-blue-200 bg-blue-50 px-3 py-3 text-center text-sm font-bold text-blue-800 hover:bg-blue-100"
            >
              <Download className="h-4 w-4" />
              Download PDF
            </a>
            <form action={invoiceMutationAction}>
              <input type="hidden" name="action" value="issue_invoice" />
              <input type="hidden" name="invoice_id" value={invoice.id} />
              <button type="submit" disabled={invoiceStatus !== "draft"} className="w-full rounded-lg bg-emerald-700 px-3 py-3 text-sm font-bold text-white shadow-sm hover:bg-emerald-800 disabled:cursor-not-allowed disabled:bg-slate-300">Issue invoice</button>
            </form>
            <form action={invoiceMutationAction} className="space-y-2">
              <input type="hidden" name="action" value="mark_paid" />
              <input type="hidden" name="invoice_id" value={invoice.id} />
              <input name="payment_reference" placeholder="Payment reference" className="w-full rounded-lg border border-emerald-100 bg-white px-3 py-2 text-sm outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-100" />
              <input name="payment_date" type="date" className="w-full rounded-lg border border-emerald-100 bg-white px-3 py-2 text-sm outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-100" />
              <input name="payment_note" placeholder="Optional payment note" className="w-full rounded-lg border border-emerald-100 bg-white px-3 py-2 text-sm outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-100" />
              <button disabled={["draft", "paid", "refunded", "cancelled"].includes(invoiceStatus)} className="w-full rounded-lg border border-emerald-300 bg-white px-3 py-3 text-sm font-bold text-emerald-700 hover:bg-emerald-50 disabled:cursor-not-allowed disabled:border-slate-200 disabled:bg-slate-100 disabled:text-slate-400">Confirm payment manually</button>
            </form>
            <form action={invoiceMutationAction}>
              <input type="hidden" name="action" value="cancel_invoice" />
              <input type="hidden" name="invoice_id" value={invoice.id} />
              <button disabled={["paid", "refunded", "cancelled"].includes(invoiceStatus)} className="w-full rounded-lg border border-red-300 bg-white px-3 py-3 text-sm font-bold text-red-600 hover:bg-red-50 disabled:cursor-not-allowed disabled:border-slate-200 disabled:bg-slate-100 disabled:text-slate-400">Cancel invoice</button>
            </form>
          </section>

          <section className="space-y-3 rounded-lg border border-slate-200 bg-white p-5 shadow-sm">
            <div>
              <h3 className="text-xl font-bold text-slate-950">Public access</h3>
              <p className="mt-1 text-sm font-medium text-slate-500">Customer links use signed tokens and can be revoked.</p>
            </div>
            <p className="break-all rounded-lg bg-slate-50 px-3 py-2 text-xs font-medium text-slate-600">
              {invoicePublicUrl ?? "Public access is revoked or expired. Generate a new link to share this invoice."}
            </p>
            {invoicePublicUrl && <CopyPublicLink url={invoicePublicUrl} />}
            <p className="text-xs font-medium text-slate-500">Expires: {formatDate(invoice.public_token_expires_at)}</p>
            <form action={invoiceMutationAction}>
              <input type="hidden" name="action" value="regenerate_public_token" />
              <input type="hidden" name="invoice_id" value={invoice.id} />
              <button disabled={["refunded", "cancelled"].includes(invoiceStatus)} className="w-full rounded-lg border border-blue-200 bg-blue-50 px-3 py-3 text-sm font-bold text-blue-800 hover:bg-blue-100 disabled:cursor-not-allowed disabled:border-slate-200 disabled:bg-slate-100 disabled:text-slate-400">Regenerate public link</button>
            </form>
            <form action={invoiceMutationAction}>
              <input type="hidden" name="action" value="revoke_public_token" />
              <input type="hidden" name="invoice_id" value={invoice.id} />
              <button disabled={Boolean(invoice.public_token_revoked_at)} className="w-full rounded-lg border border-red-200 bg-white px-3 py-3 text-sm font-bold text-red-600 hover:bg-red-50 disabled:cursor-not-allowed disabled:border-slate-200 disabled:bg-slate-100 disabled:text-slate-400">Revoke public link</button>
            </form>
          </section>

          <section className="rounded-lg border border-slate-200 bg-white p-5 shadow-sm">
            <h3 className="flex items-center gap-2 text-xl font-bold text-slate-950">
              <Landmark className="h-5 w-5 text-emerald-700" />
              Payment profile
            </h3>
            <div className="mt-4 space-y-3 text-sm">
              <p className="flex justify-between gap-4">
                <span className="font-medium text-slate-500">Bank</span>
                <span className="text-right font-bold text-slate-900">{bankingReadiness.bank_name ?? "Not configured"}</span>
              </p>
              <p className="flex justify-between gap-4">
                <span className="font-medium text-slate-500">Account name</span>
                <span className="text-right font-bold text-slate-900">{bankingReadiness.account_name ?? "Not configured"}</span>
              </p>
              <p className="flex justify-between gap-4">
                <span className="font-medium text-slate-500">Account</span>
                <span className="text-right font-bold text-slate-900">{bankingReadiness.account_number_masked ?? "Not configured"}</span>
              </p>
              <p className="flex justify-between gap-4">
                <span className="font-medium text-slate-500">Currency</span>
                <span className="text-right font-bold text-slate-900">{bankingReadiness.currency}</span>
              </p>
              <p className="flex justify-between gap-4">
                <span className="font-medium text-slate-500">Payment method</span>
                <span className="text-right font-bold text-slate-900">{humanizeInvoiceValue(bankingReadiness.preferred_payment_method)}</span>
              </p>
              <p className="flex justify-between gap-4">
                <span className="font-medium text-slate-500">Readiness</span>
                <span className="text-right font-bold text-slate-900">{bankingReadiness.configured ? "Configured" : "Not configured"}</span>
              </p>
              <p className="flex justify-between gap-4">
                <span className="font-medium text-slate-500">Status</span>
                <span className="text-right font-bold text-slate-900">{bankingReadiness.payout_ready ? "Payout ready" : verificationStatusLabel(bankingReadiness.verification_status)}</span>
              </p>
            </div>
            <p className="mt-4 rounded-lg border border-blue-100 bg-blue-50 px-3 py-2 text-xs leading-5 text-blue-900">
              Invoice workflows consume only safe banking summary fields. Full account numbers are not exposed here.
            </p>
          </section>

          <section className="rounded-lg border border-slate-200 bg-white shadow-sm">
            <div className="space-y-2 p-5">
              <div>
                <h3 className="text-xl font-bold text-slate-950">Send invoice</h3>
                <p className="mt-1 text-sm font-medium text-slate-500">Share signed invoice access with your customer.</p>
              </div>
              <form action={sendInvoiceEmailAction}>
                <input type="hidden" name="invoice_id" value={invoice.id} />
                <button
                  type="submit"
                  className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-emerald-700 px-3 py-3 text-center text-sm font-bold text-white hover:bg-emerald-800"
                >
                  <Mail className="h-4 w-4" />
                  Send via email
                </button>
              </form>
              <a
                href={whatsappHref ?? "#"}
                target={whatsappHref ? "_blank" : undefined}
                rel={whatsappHref ? "noreferrer" : undefined}
                className={`inline-flex w-full items-center justify-center gap-2 rounded-lg border px-3 py-3 text-center text-sm font-bold ${
                  whatsappHref ? "border-emerald-300 bg-white text-emerald-700 hover:bg-emerald-50" : "cursor-not-allowed border-slate-200 bg-slate-100 text-slate-400"
                }`}
                aria-disabled={!whatsappHref}
              >
                <Check className="h-4 w-4" />
                Send via WhatsApp
              </a>
            </div>
            <div className="flex gap-3 border-t border-slate-100 bg-slate-50 px-5 py-4">
              <Info className="mt-0.5 h-4 w-4 shrink-0 text-slate-500" />
              <p className="text-sm font-medium text-slate-600">Once issued, your customer will be able to view and pay this invoice.</p>
            </div>
          </section>
        </aside>
      </div>
    </section>
  );
}
