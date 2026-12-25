import { RefreshReceipts } from "./refresh-receipts";
import Link from "next/link";
import { getProviderWorkspaceContext } from "@/lib/data/provider-operations";
import { createServiceRoleSupabaseClient } from "@/lib/supabase/server";
import { formatNaira, formatDate } from "@/lib/data/invoicing";

export default async function ReceiptsPage() {
  const workspace = await getProviderWorkspaceContext();
  const supabase = await createServiceRoleSupabaseClient();
  const { data, error } = await supabase.from("business_receipts")
    .select("id,receipt_number,customer_name,amount,payment_date,description,invoice_id")
    .eq("provider_profile_id", workspace.provider.id)
    .eq("msme_id", workspace.msme.id)
    .order("created_at", { ascending: false }).limit(100);
  if (error) throw new Error(error.message);
  return <main className="space-y-6">
    <header className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border bg-white p-6">
      <div><h1 className="text-2xl font-bold text-slate-950">Receipts</h1><p className="text-sm text-slate-600">{workspace.msme.business_name} · {workspace.msme.msme_id}</p></div>
      <RefreshReceipts />
      <Link href="/dashboard/msme/receipts/new" className="rounded-lg bg-emerald-700 px-4 py-3 font-semibold text-white">Create a receipt</Link>
    </header>
    <div className="space-y-3">{(data ?? []).map((receipt) => <Link key={receipt.id} href={`/dashboard/msme/receipts/${receipt.id}`} className="block rounded-xl border bg-white p-5 hover:border-emerald-400"><div className="flex justify-between gap-3"><span className="font-semibold">{receipt.receipt_number}</span><span className="font-semibold">{formatNaira(receipt.amount)}</span></div><p className="mt-1 text-sm text-slate-600">{receipt.customer_name} · {formatDate(receipt.payment_date)}</p><p className="mt-1 text-sm text-slate-500">{receipt.description}</p></Link>)}
    {(data ?? []).length === 0 && <p className="rounded-xl border bg-white p-8 text-center text-slate-600">No receipts yet. Create one when a payment has been received.</p>}</div>
  </main>;
}
