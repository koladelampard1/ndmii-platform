import Link from "next/link";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getProviderWorkspaceContext } from "@/lib/data/provider-operations";
import { createServiceRoleSupabaseClient } from "@/lib/supabase/server";
import { calculateLineTotal, generateInvoiceNumber, generatePublicInvoiceToken, publicInvoiceTokenExpiry, recalculateInvoiceTotals } from "@/lib/data/invoicing";
import { filterPayloadByColumns, getTableColumns, logActivityEvent, logInvoiceEvent, normalizeInvoiceStatus } from "@/lib/data/commercial-ops";

async function createInvoiceAction(formData: FormData) {
  "use server";

  const workspace = await getProviderWorkspaceContext();
  const supabase = await createServiceRoleSupabaseClient();
  const quoteId = String(formData.get("quote_id") ?? "").trim() || null;
  const quantity = Number(formData.get("quantity") ?? 1);
  const unitPrice = Number(formData.get("unit_price") ?? 0);
  const lineTotal = calculateLineTotal(quantity, unitPrice);
  const vatRate = Number(formData.get("vat_rate") ?? 7.5);
  const vatApplies = String(formData.get("vat_applicable") ?? "on") === "on";
  const vatAmount = vatApplies ? Number((lineTotal * (vatRate / 100)).toFixed(2)) : 0;
  const totalAmount = Number((lineTotal + vatAmount).toFixed(2));

  if (quoteId) {
    if (!Number.isFinite(totalAmount) || totalAmount <= 0) {
      redirect("/dashboard/msme/invoices/new?error=invalid_invoice_total");
    }
    const { data: sourceQuote, error: sourceQuoteError } = await supabase
      .from("provider_quotes")
      .select("id,status")
      .eq("id", quoteId)
      .eq("provider_profile_id", workspace.provider.id)
      .maybeSingle();

    if (sourceQuoteError) throw new Error(sourceQuoteError.message);
    if (!sourceQuote || String(sourceQuote.status ?? "").toLowerCase() !== "accepted") {
      redirect("/dashboard/msme/invoices/new?error=quote_not_accepted");
    }

    const { data: existingLink, error: existingLinkError } = await supabase
      .from("quote_invoice_links")
      .select("invoice_id")
      .eq("quote_id", quoteId)
      .limit(1)
      .maybeSingle();
    if (existingLinkError) throw new Error(existingLinkError.message);
    if (existingLink?.invoice_id) redirect(`/dashboard/msme/invoices/${existingLink.invoice_id}`);
  }

  const invoiceColumns = await getTableColumns(supabase, "invoices");
  const rawInvoicePayload = {
    provider_profile_id: workspace.provider.id,
    msme_id: workspace.msme.id,
    invoice_number: generateInvoiceNumber(),
    public_token: generatePublicInvoiceToken(),
    public_token_expires_at: publicInvoiceTokenExpiry(),
    public_token_revoked_at: null,
    customer_name: String(formData.get("customer_name") ?? "").trim(),
    customer_email: String(formData.get("customer_email") ?? "").trim() || null,
    customer_phone: String(formData.get("customer_phone") ?? "").trim() || null,
    due_date: String(formData.get("due_date") ?? "") || null,
    currency: "NGN",
    vat_rate: vatRate,
    status: normalizeInvoiceStatus("draft"),
    subtotal: lineTotal,
    vat_amount: vatAmount,
    total_amount: totalAmount,
  };
  const invoicePayload = filterPayloadByColumns(rawInvoicePayload, invoiceColumns.size ? invoiceColumns : new Set(Object.keys(rawInvoicePayload)));

  const { data: invoice, error: invoiceError } = await supabase
  .from("invoices")
  .insert(invoicePayload)
  .select()
  .single();

  if (invoiceError) throw new Error(invoiceError.message);
  const invoiceId = invoice?.id;
  console.info("[invoice-create]", { operation: "invoice_create", invoiceId, providerId: workspace.provider.id });
  if (!invoiceId) {
    throw new Error("Invoice insert succeeded but invoiceId missing before inserting invoice_items");
  }

  const itemPayload = {
    invoice_id: invoiceId,
    item_name: String(formData.get("item_name") ?? "").trim() || "Service item",
    description: String(formData.get("description") ?? "").trim() || null,
    quantity,
    unit_price: unitPrice,
    line_total: lineTotal,
    vat_applicable: vatApplies,
  };

  const { error: itemError } = await supabase.from("invoice_items").insert(itemPayload);

  if (itemError) throw new Error(itemError.message);

  await recalculateInvoiceTotals(invoiceId);

  await logInvoiceEvent(supabase, {
    invoiceId,
    eventType: "invoice_created",
    actorRole: workspace.role,
    actorId: workspace.msme.id,
    source: quoteId ? "quote_conversion" : "manual",
    toStatus: "draft",
    metadata: { quote_id: quoteId, source: quoteId ? "quote_conversion" : "manual" },
  });

  if (quoteId) {
    const linkColumns = await getTableColumns(supabase, "quote_invoice_links");
    if (linkColumns.has("quote_id") && linkColumns.has("invoice_id")) {
      await supabase.from("quote_invoice_links").insert({ quote_id: quoteId, invoice_id: invoiceId });
    }
    const quoteColumns = await getTableColumns(supabase, "provider_quotes");
    await supabase.from("provider_quotes").update(filterPayloadByColumns({ status: "converted", updated_at: new Date().toISOString() }, quoteColumns)).eq("id", quoteId).eq("provider_profile_id", workspace.provider.id);
    const historyColumns = await getTableColumns(supabase, "quote_status_history");
    if (historyColumns.has("quote_id") && historyColumns.has("to_status")) {
      await supabase.from("quote_status_history").insert(
        filterPayloadByColumns(
          {
            quote_id: quoteId,
            from_status: "accepted",
            to_status: "converted",
            changed_by: workspace.appUserId,
            changed_by_role: workspace.role,
            note: "Accepted quote converted from invoice workspace.",
            created_at: new Date().toISOString(),
          },
          historyColumns
        )
      );
    }
    console.info("[invoice-conversion]", { operation: "quote_convert_invoice", quoteId, invoiceId, providerId: workspace.provider.id, status: "converted" });
  }

  await logActivityEvent(supabase, {
    action: "invoice_created",
    entityType: "invoice",
    entityId: invoiceId,
    actorUserId: workspace.appUserId,
    metadata: { amount: lineTotal, from_quote: Boolean(quoteId) },
  });

  revalidatePath("/dashboard/msme/invoices");
  redirect(`/dashboard/msme/invoices/${invoiceId}`);
}

export default async function NewMsmeInvoicePage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const params = await searchParams;
  const workspace = await getProviderWorkspaceContext();
  const supabase = await createServiceRoleSupabaseClient();

  const { data: quotes, error } = await supabase
    .from("provider_quotes")
    .select("id,requester_name,request_summary,status")
    .eq("provider_profile_id", workspace.provider.id)
    .eq("status", "accepted")
    .order("created_at", { ascending: false })
    .limit(20);

  if (error) {
  console.error("[invoice-new][quotes:error]", { operation: "invoice_quote_lookup", code: error.code ?? null, message: error.message });
}


  const inputClass = "mt-2 w-full rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm text-slate-900 outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100";
  const labelClass = "block text-sm font-semibold text-slate-700";

  return (
    <section className="mx-auto max-w-5xl space-y-6 pb-12">
      <header className="rounded-2xl border border-slate-200 bg-white px-6 py-7 shadow-sm sm:px-8">
        <Link href="/dashboard/msme/invoices" className="text-sm font-semibold text-emerald-700 hover:underline">← All invoices</Link>
        <h1 className="mt-4 text-3xl font-bold tracking-tight text-slate-950">Create an invoice</h1>
        <p className="mt-2 max-w-2xl text-sm leading-6 text-slate-600">Add a customer and the first item. You can review totals and add more items before issuing the invoice.</p>
      </header>
      {params.error === "quote_not_accepted" && <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">Only accepted quotes can be converted into invoices.</p>}
      {params.error === "invalid_invoice_total" && <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">Quote conversion requires a positive invoice total.</p>}
      <form action={createInvoiceAction} className="space-y-5">
        <section className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8">
          <div className="mb-6"><span className="text-xs font-bold uppercase tracking-widest text-emerald-700">01 · Bill to</span><h2 className="mt-1 text-xl font-bold text-slate-950">Customer details</h2></div>
          <div className="grid gap-5 sm:grid-cols-2">
            <label className={labelClass}>Customer name <span className="text-rose-600">*</span><input required name="customer_name" autoComplete="name" className={inputClass} placeholder="Customer or business name" /></label>
            <label className={labelClass}>Due date <span className="text-rose-600">*</span><input required name="due_date" type="date" className={inputClass} /></label>
            <label className={labelClass}>Customer email<input name="customer_email" type="email" autoComplete="email" className={inputClass} placeholder="name@example.com" /></label>
            <label className={labelClass}>Customer phone<input name="customer_phone" type="tel" autoComplete="tel" className={inputClass} placeholder="Optional" /></label>
          </div>
        </section>
        <section className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8">
          <div className="mb-6"><span className="text-xs font-bold uppercase tracking-widest text-emerald-700">02 · Charge</span><h2 className="mt-1 text-xl font-bold text-slate-950">First line item</h2><p className="mt-1 text-sm text-slate-600">Additional items can be added on the invoice page.</p></div>
          <div className="grid gap-5 sm:grid-cols-2">
            <label className={labelClass}>Item name <span className="text-rose-600">*</span><input required name="item_name" className={inputClass} placeholder="Product or service" /></label>
            <label className={labelClass}>Description<input name="description" className={inputClass} placeholder="Optional details" /></label>
            <label className={labelClass}>Quantity<input name="quantity" type="number" min={0.01} step={0.01} defaultValue={1} className={inputClass} /></label>
            <label className={labelClass}>Unit price (₦)<input name="unit_price" type="number" min={0} step={0.01} defaultValue={0} className={inputClass} /></label>
          </div>
          <div className="mt-6 flex flex-wrap items-center gap-5 border-t border-slate-100 pt-5">
            <label className="flex items-center gap-2 text-sm font-medium text-slate-700"><input name="vat_applicable" type="checkbox" defaultChecked className="h-4 w-4 accent-emerald-700" /> Apply VAT to this item</label>
            <label className="flex items-center gap-2 text-sm font-medium text-slate-700">VAT rate (%)<input name="vat_rate" defaultValue={7.5} type="number" min={0} step={0.1} className="w-20 rounded-lg border border-slate-200 px-2 py-2 text-sm" /></label>
          </div>
        </section>
        {(quotes ?? []).length > 0 && <details className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm"><summary className="cursor-pointer text-sm font-semibold text-slate-800">Creating from an accepted quote? <span className="font-normal text-slate-500">Optional</span></summary><label className={`mt-5 ${labelClass}`}>Source quote<select name="quote_id" className={inputClass}><option value="">Manual invoice</option>{(quotes ?? []).map((quote) => <option key={quote.id} value={quote.id}>{quote.requester_name} · {quote.request_summary}</option>)}</select></label></details>}
        <div className="flex flex-wrap items-center justify-end gap-4"><Link href="/dashboard/msme/invoices" className="rounded-xl px-5 py-3 text-sm font-semibold text-slate-600 hover:bg-slate-100">Cancel</Link><button className="rounded-xl bg-emerald-700 px-6 py-3 text-sm font-bold text-white shadow-sm hover:bg-emerald-800">Create draft invoice</button></div>
      </form>
    </section>
  );
}
