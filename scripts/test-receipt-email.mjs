import assert from "node:assert/strict";
import { test } from "node:test";
import { escapeReceiptHtml, receiptEmailHtml, receiptPdf } from "../src/lib/data/receipt-email.ts";

const receipt = {
  receipt_number: "RCP-TEST123", customer_name: "A & B <Ltd>",
  description: "Payment for supplies", amount: 12500, payment_date: "2026-12-15",
  payment_method: "bank_transfer", payment_reference: "TX-123",
};

test("email contains the saved payment details and escapes customer content", () => {
  const html = receiptEmailHtml(receipt, "Example Business");
  assert.match(html, /RCP-TEST123/);
  assert.match(html, /A &amp; B &lt;Ltd&gt;/);
  assert.match(html, /TX-123/);
  assert.doesNotMatch(html, /A & B <Ltd>/);
  assert.equal(escapeReceiptHtml('"<test>"'), "&quot;&lt;test&gt;&quot;");
});

test("receipt attachment is a PDF", async () => {
  const bytes = await receiptPdf(receipt, "Example Business");
  assert.equal(Buffer.from(bytes.subarray(0, 5)).toString(), "%PDF-");
});
