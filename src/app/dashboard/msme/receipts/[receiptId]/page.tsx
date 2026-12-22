import Link from "next/link";
import { notFound } from "next/navigation";
import { redirect } from "next/navigation";
import { getProviderWorkspaceContext } from "@/lib/data/provider-operations";
import { createServiceRoleSupabaseClient } from "@/lib/supabase/server";
import { formatNaira, formatDate } from "@/lib/data/invoicing";
import { PrintReceipt } from "@/components/msme/print-receipt";
import { receiptEmailHtml, receiptPdf } from "@/lib/data/receipt-email";
import { SendReceiptButton } from "@/components/msme/send-receipt-button";
import { ShareReceiptButton } from "@/components/msme/share-receipt-button";

export const runtime = "nodejs";

async function sendReceiptEmail(formData: FormData) {
  "use server";
  const receiptId = String(formData.get("receipt_id") ?? "").trim();
  const workspace = await getProviderWorkspaceContext();
  const supabase = await createServiceRoleSupabaseClient();
  const { data: receipt, error } = await supabase.from("business_receipts")
    .select("id,receipt_number,customer_name,customer_email,description,amount,payment_method,payment_reference,payment_date")
    .eq("id", receiptId).eq("provider_profile_id", workspace.provider.id).maybeSingle();
  if (error) throw new Error(error.message);
  if (!receipt) notFound();
  const destination = String(receipt.customer_email ?? "").trim();
  const returnTo = `/dashboard/msme/receipts/${receipt.id}`;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(destination)) redirect(`${returnTo}?error=missing_email`);
  const apiKey = process.env.RESEND_API_KEY;
  const configuredSender = process.env.DBIN_INVOICE_FROM_EMAIL?.trim() || process.env.LCDBO_CORRESPONDENCE_FROM_EMAIL?.trim();
  if (!apiKey || !configuredSender) redirect(`${returnTo}?error=email_not_configured`);

  const businessName = String(workspace.msme.business_name || workspace.provider.display_name || "DBIN Business").trim();
  const senderName = businessName.replace(/[<>"\r\n]/g, "").trim() || "DBIN Business";
  const senderAddress = configuredSender.match(/<([^<>]+)>/)?.[1] ?? configuredSender;
  let response: Response;
  try {
    const attachment = await receiptPdf(receipt, businessName);
    response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: `${senderName} <${senderAddress}>`, to: [destination],
        subject: `Receipt ${receipt.receipt_number} from ${senderName}`,
        html: receiptEmailHtml(receipt, businessName),
        attachments: [{ filename: `${receipt.receipt_number.replace(/[^a-zA-Z0-9-]/g, "-")}.pdf`, content: Buffer.from(attachment).toString("base64") }],
      }),
    });
  } catch (cause) {
    console.error("[receipt-email:request-failed]", { receiptId: receipt.id, cause });
    redirect(`${returnTo}?error=email_send_failed`);
  }
  if (!response.ok) {
    const payload = await response.json().catch(() => null) as { message?: string } | null;
    console.error("[receipt-email:send-failed]", { receiptId: receipt.id, status: response.status, message: payload?.message ?? null });
    redirect(`${returnTo}?error=email_send_failed`);
  }
  redirect(`${returnTo}?notice=email_sent`);
}

export default async function ReceiptPage({ params, searchParams }: { params: Promise<{ receiptId: string }>; searchParams: Promise<{ error?: string; notice?: string }> }) {
  const { receiptId } = await params;
  const { error: emailError, notice } = await searchParams;
  const workspace = await getProviderWorkspaceContext();
  const supabase = await createServiceRoleSupabaseClient();
  const { data: receipt } = await supabase.from("business_receipts").select("receipt_number,customer_name,customer_email,description,amount,payment_method,payment_reference,payment_date,invoice_id,created_at")
    .eq("id", receiptId).eq("provider_profile_id", workspace.provider.id).maybeSingle();
  if (!receipt) notFound();
  const businessName = String(workspace.msme.business_name || workspace.provider.display_name || "DBIN Business").trim();
  return <main className="mx-auto max-w-2xl space-y-5 rounded-2xl border bg-white p-8 shadow-sm print:border-0 print:shadow-none">
    {notice === "email_sent" && <p role="status" className="rounded-lg bg-emerald-50 p-3 text-sm text-emerald-800 print:hidden">Receipt sent to {receipt.customer_email}.</p>}
    {emailError && <p role="alert" className="rounded-lg bg-rose-50 p-3 text-sm text-rose-800 print:hidden">{emailError === "missing_email" ? "Add a customer email when creating a receipt to send it by email." : emailError === "email_not_configured" ? "Email sending is not configured. Contact support." : "The receipt could not be sent. Please try again."}</p>}
    <div className="flex items-start justify-between gap-4"><div><p className="text-sm font-bold uppercase tracking-widest text-emerald-700">Payment receipt</p><h1 className="mt-2 text-3xl font-bold">{receipt.receipt_number}</h1></div><span className="rounded-full bg-emerald-50 px-3 py-1 text-sm font-semibold text-emerald-800">Payment received</span></div>
    <p className="text-lg font-semibold">{businessName}</p>
    <div className="grid gap-4 border-y py-5 text-sm sm:grid-cols-2"><div><p className="text-slate-500">Received from</p><p className="font-semibold">{receipt.customer_name}</p><p>{receipt.customer_email}</p></div><div><p className="text-slate-500">Date received</p><p className="font-semibold">{formatDate(receipt.payment_date)}</p></div></div>
    <div><p className="text-sm text-slate-500">For</p><p className="font-medium">{receipt.description}</p></div>
    <div className="rounded-xl bg-emerald-50 p-5"><p className="text-sm">Amount received</p><p className="text-3xl font-bold">{formatNaira(receipt.amount)}</p></div>
    <p className="text-sm text-slate-600">Method: {receipt.payment_method.replaceAll("_", " ")}{receipt.payment_reference ? ` · Reference: ${receipt.payment_reference}` : ""}</p>
    {receipt.invoice_id && <Link href={`/dashboard/msme/invoices/${receipt.invoice_id}`} className="text-sm font-semibold text-emerald-700">View linked invoice</Link>}
    <p className="text-xs text-slate-500">Issued by {businessName} through DBIN. This acknowledges a payment recorded by the business.</p>
    <div className="flex flex-wrap items-center justify-between gap-3 print:hidden"><Link href="/dashboard/msme/receipts" className="text-sm font-semibold text-emerald-700">← All receipts</Link><div className="flex flex-wrap items-start gap-2"><PrintReceipt /><ShareReceiptButton receiptId={receiptId} receiptNumber={receipt.receipt_number} businessName={businessName} />{receipt.customer_email && <form action={sendReceiptEmail}><input type="hidden" name="receipt_id" value={receiptId} /><SendReceiptButton /></form>}</div></div>
    {!receipt.customer_email && <p className="text-sm text-slate-500 print:hidden">This receipt has no customer email, so it can be printed or saved as a PDF.</p>}
  </main>;
}
