import { PDFDocument, StandardFonts, rgb } from "pdf-lib";

export type EmailReceipt = {
  receipt_number: string;
  customer_name: string;
  description: string;
  amount: number;
  payment_date: string;
  payment_method: string;
  payment_reference: string | null;
};

export function escapeReceiptHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character] ?? character);
}

export function receiptEmailHtml(receipt: EmailReceipt, businessName: string): string {
  const safe = escapeReceiptHtml;
  const amount = new Intl.NumberFormat("en-NG", { style: "currency", currency: "NGN" }).format(receipt.amount);
  return `<div style="max-width:600px;margin:auto;font-family:Arial,sans-serif;color:#172a25;line-height:1.6">
    <p style="color:#047857;font-weight:bold">PAYMENT RECEIPT</p>
    <h1 style="font-size:26px;margin:0">${safe(receipt.receipt_number)}</h1>
    <p>${safe(businessName)} acknowledges receiving payment from ${safe(receipt.customer_name)}.</p>
    <div style="background:#ecfdf5;padding:20px;border-radius:12px;font-size:25px;font-weight:bold">${safe(amount)}</div>
    <p><strong>Date received:</strong> ${safe(receipt.payment_date)}<br>
    <strong>Payment method:</strong> ${safe(receipt.payment_method.replaceAll("_", " "))}<br>
    ${receipt.payment_reference ? `<strong>Reference:</strong> ${safe(receipt.payment_reference)}<br>` : ""}
    <strong>For:</strong> ${safe(receipt.description).replaceAll("\n", "<br>")}</p>
    <p style="color:#64748b;font-size:12px">This receipt acknowledges a payment recorded by ${safe(businessName)} through DBIN.</p>
  </div>`;
}

export async function receiptPdf(receipt: EmailReceipt, businessName: string): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([595, 842]);
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const printable = (value: string) => value.replace(/[^\x20-\x7e]/g, " ").replace(/\s+/g, " ").trim();
  const draw = (value: string, y: number, size = 12, strong = false) => page.drawText(printable(value), {
    x: 52, y, size, font: strong ? bold : regular, color: rgb(0.10, 0.18, 0.16), maxWidth: 491,
  });
  page.drawRectangle({ x: 0, y: 812, width: 595, height: 30, color: rgb(0.02, 0.42, 0.31) });
  draw("PAYMENT RECEIPT", 756, 13, true);
  draw(receipt.receipt_number, 720, 24, true);
  draw(`Issued by ${businessName}`, 687, 12);
  page.drawLine({ start: { x: 52, y: 668 }, end: { x: 543, y: 668 }, thickness: 1, color: rgb(0.8, 0.88, 0.85) });
  draw(`Received from: ${receipt.customer_name}`, 635);
  draw(`Date received: ${receipt.payment_date}`, 608);
  draw(`Amount received: NGN ${Number(receipt.amount).toLocaleString("en-NG", { minimumFractionDigits: 2 })}`, 571, 17, true);
  draw(`Payment method: ${receipt.payment_method.replaceAll("_", " ")}`, 535);
  if (receipt.payment_reference) draw(`Reference: ${receipt.payment_reference}`, 508);
  draw("For:", 466, 12, true);
  let y = 443;
  const words = printable(receipt.description).split(" ");
  let line = "";
  for (const word of words) {
    if (regular.widthOfTextAtSize(`${line} ${word}`.trim(), 12) > 490 && line) {
      if (y < 95) break;
      draw(line, y); y -= 18; line = word;
    } else line = `${line} ${word}`.trim();
  }
  if (line && y >= 95) draw(line, y);
  draw("This acknowledges a payment recorded by the business through DBIN.", 56, 10);
  return pdf.save();
}
