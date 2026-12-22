import { NextResponse } from "next/server";
import { getProviderWorkspaceContext } from "@/lib/data/provider-operations";
import { receiptPdf } from "@/lib/data/receipt-email";
import { createServiceRoleSupabaseClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

function filenamePart(value: string, fallback: string) {
  return value
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "") || fallback;
}

export async function GET(_request: Request, { params }: { params: Promise<{ receiptId: string }> }) {
  try {
    const { receiptId } = await params;
    const workspace = await getProviderWorkspaceContext();
    const supabase = await createServiceRoleSupabaseClient();

    const { data: receipt, error } = await supabase
      .from("business_receipts")
      .select("id,receipt_number,customer_name,description,amount,payment_method,payment_reference,payment_date")
      .eq("id", receiptId)
      .eq("provider_profile_id", workspace.provider.id)
      .maybeSingle();

    if (error) throw new Error(error.message);
    if (!receipt) {
      return NextResponse.json({ error: "Receipt not found." }, { status: 404 });
    }

    const businessName = String(workspace.msme.business_name || workspace.provider.display_name || "DBIN Business").trim();
    const pdfBytes = await receiptPdf(receipt, businessName);
    const filename = `${filenamePart(receipt.receipt_number, "receipt")}.pdf`;
    const pdfBody = Uint8Array.from(pdfBytes).buffer;

    return new NextResponse(pdfBody, {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "private, no-store",
        "Content-Length": String(pdfBytes.length),
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    console.error("[receipt-pdf][route-error]", {
      message: error instanceof Error ? error.message : "Unknown server error",
    });
    return NextResponse.json({ error: "Unable to generate receipt PDF." }, { status: 500 });
  }
}
