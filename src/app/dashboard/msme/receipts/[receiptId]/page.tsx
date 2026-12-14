import Link from "next/link";
import { notFound } from "next/navigation";
import { getProviderWorkspaceContext } from "@/lib/data/provider-operations";
import { createServiceRoleSupabaseClient } from "@/lib/supabase/server";
import { formatNaira, formatDate } from "@/lib/data/invoicing";
import { PrintReceipt } from "@/components/msme/print-receipt";

export default async function ReceiptPage({ params }: { params: Promise<{ receiptId: string }> }) {
  const { receiptId } = await params;
  const workspace = await getProviderWorkspaceContext();
  const supabase = await createServiceRoleSupabaseClient();
  const { data: receipt } = await supabase.from("business_receipts").select("receipt_number,customer_name,customer_email,description,amount,payment_method,payment_reference,payment_date,invoice_id,created_at")
    .eq("id", receiptId).eq("provider_profile_id", workspace.provider.id).maybeSingle();
  if (!receipt) notFound();
  return <main className="mx-auto max-w-2xl space-y-5 rounded-2xl border bg-white p-8 shadow-sm print:border-0 print:shadow-none">
    <div className="flex items-start justify-between gap-4"><div><p className="text-sm font-bold uppercase tracking-widest text-emerald-700">Payment receipt</p><h1 className="mt-2 text-3xl font-bold">{receipt.receipt_number}</h1></div><span className="rounded-full bg-emerald-50 px-3 py-1 text-sm font-semibold text-emerald-800">Payment received</span></div>
    <p className="text-lg font-semibold">{workspace.msme.business_name}</p>
    <div className="grid gap-4 border-y py-5 text-sm sm:grid-cols-2"><div><p className="text-slate-500">Received from</p><p className="font-semibold">{receipt.customer_name}</p><p>{receipt.customer_email}</p></div><div><p className="text-slate-500">Date received</p><p className="font-semibold">{formatDate(receipt.payment_date)}</p></div></div>
    <div><p className="text-sm text-slate-500">For</p><p className="font-medium">{receipt.description}</p></div>
    <div className="rounded-xl bg-emerald-50 p-5"><p className="text-sm">Amount received</p><p className="text-3xl font-bold">{formatNaira(receipt.amount)}</p></div>
    <p className="text-sm text-slate-600">Method: {receipt.payment_method.replaceAll("_", " ")}{receipt.payment_reference ? ` · Reference: ${receipt.payment_reference}` : ""}</p>
    {receipt.invoice_id && <Link href={`/dashboard/msme/invoices/${receipt.invoice_id}`} className="text-sm font-semibold text-emerald-700">View linked invoice</Link>}
    <p className="text-xs text-slate-500">Issued by {workspace.msme.business_name} through DBIN. This acknowledges a payment recorded by the business.</p>
    <div className="flex items-center justify-between print:hidden"><Link href="/dashboard/msme/receipts" className="text-sm font-semibold text-emerald-700">← All receipts</Link><PrintReceipt /></div>
  </main>;
}
