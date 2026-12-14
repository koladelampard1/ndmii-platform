import { redirect } from "next/navigation";
import { getProviderWorkspaceContext } from "@/lib/data/provider-operations";
import { createServiceRoleSupabaseClient } from "@/lib/supabase/server";
import { formatNaira } from "@/lib/data/invoicing";
import { nigeriaToday, validReceiptPaymentDate } from "@/lib/data/receipt-date";

async function createReceipt(formData: FormData) {
  "use server";
  const workspace = await getProviderWorkspaceContext();
  const supabase = await createServiceRoleSupabaseClient();
  const value = (key: string) => String(formData.get(key) ?? "").trim();
  const amount = Number(value("amount"));
  const paymentDate = value("payment_date");
  if (!validReceiptPaymentDate(paymentDate)) {
    redirect("/dashboard/msme/receipts/new?error=date");
  }
  if (!value("customer_name") || value("customer_name").length > 200 || !value("description") || value("description").length > 1000
    || !Number.isFinite(amount) || amount <= 0
    || !["bank_transfer", "cash", "card", "other"].includes(value("payment_method"))) {
    redirect("/dashboard/msme/receipts/new?error=invalid");
  }
  const invoiceId = value("invoice_id") || null;
  if (invoiceId) {
    const { data: invoice } = await supabase.from("invoices").select("id,status,customer_name,total_amount")
      .eq("id", invoiceId).eq("provider_profile_id", workspace.provider.id).maybeSingle();
    if (!invoice || invoice.status !== "paid" || invoice.customer_name !== value("customer_name") || Math.abs(Number(invoice.total_amount) - amount) > 0.01) {
      redirect("/dashboard/msme/receipts/new?error=invoice");
    }
  }
  const { data, error } = await supabase.from("business_receipts").insert({
    provider_profile_id: workspace.provider.id, msme_id: workspace.msme.id,
    invoice_id: invoiceId, receipt_number: `RCP-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
    customer_name: value("customer_name"), customer_email: value("customer_email") || null,
    description: value("description"), amount, payment_method: value("payment_method"),
    payment_reference: value("payment_reference") || null, payment_date: paymentDate,
  }).select("id").single();
  if (error?.code === "23505" && invoiceId) redirect("/dashboard/msme/receipts/new?error=duplicate");
  if (error || !data) throw new Error(error?.message ?? "Unable to create receipt");
  redirect(`/dashboard/msme/receipts/${data.id}`);
}

export default async function NewReceiptPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const workspace = await getProviderWorkspaceContext();
  const supabase = await createServiceRoleSupabaseClient();
  const { data: paidInvoices } = await supabase.from("invoices").select("id,invoice_number,customer_name,total_amount")
    .eq("provider_profile_id", workspace.provider.id).eq("status", "paid").order("created_at", { ascending: false }).limit(100);
  const { error } = await searchParams;
  const today = nigeriaToday();
  return <main className="mx-auto max-w-2xl rounded-2xl border bg-white p-6 shadow-sm">
    <h1 className="text-2xl font-bold">Create a receipt</h1><p className="mt-1 text-sm text-slate-600">Use this only to acknowledge money already received. It does not collect payment or mark an invoice paid.</p>
    {error && <p role="alert" className="mt-4 rounded-lg bg-red-50 p-3 text-sm text-red-800">{error === "invoice" ? "A linked invoice must be paid and match the customer and amount." : error === "duplicate" ? "This invoice already has a receipt." : error === "date" ? "Choose a valid date received, no later than today in Nigeria." : "Enter a customer, description, and an amount greater than zero."}</p>}
    <form action={createReceipt} className="mt-6 grid gap-4">
      <label className="grid gap-1 text-sm font-semibold">Paid invoice (optional)<select name="invoice_id" className="rounded-lg border p-3"><option value="">Other payment</option>{(paidInvoices ?? []).map((invoice) => <option key={invoice.id} value={invoice.id}>{invoice.invoice_number} · {invoice.customer_name} · {formatNaira(invoice.total_amount)}</option>)}</select></label>
      <label className="grid gap-1 text-sm font-semibold">Customer name<input required name="customer_name" maxLength={200} className="rounded-lg border p-3" /></label>
      <label className="grid gap-1 text-sm font-semibold">Customer email (optional)<input name="customer_email" type="email" className="rounded-lg border p-3" /></label>
      <label className="grid gap-1 text-sm font-semibold">What was paid for?<textarea required name="description" maxLength={1000} rows={3} className="rounded-lg border p-3" /></label>
      <div className="grid gap-4 sm:grid-cols-2"><label className="grid gap-1 text-sm font-semibold">Amount received (₦)<input required name="amount" type="number" min="0.01" step="0.01" className="rounded-lg border p-3" /></label><label className="grid gap-1 text-sm font-semibold">Date received<input required name="payment_date" type="date" max={today} defaultValue={today} className="rounded-lg border p-3" /></label></div>
      <label className="grid gap-1 text-sm font-semibold">Payment method<select name="payment_method" className="rounded-lg border p-3"><option value="bank_transfer">Bank transfer</option><option value="cash">Cash</option><option value="card">Card</option><option value="other">Other</option></select></label>
      <label className="grid gap-1 text-sm font-semibold">Payment reference (optional)<input name="payment_reference" maxLength={200} className="rounded-lg border p-3" /></label>
      <button className="rounded-lg bg-emerald-700 px-4 py-3 font-semibold text-white">Create receipt</button>
    </form>
  </main>;
}
