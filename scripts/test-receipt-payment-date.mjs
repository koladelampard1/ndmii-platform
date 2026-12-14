import assert from "node:assert/strict";
import { test } from "node:test";
import { nigeriaToday, validReceiptPaymentDate } from "../src/lib/data/receipt-date.ts";

test("Nigeria today remains valid when the UTC server is still on the previous day", () => {
  const now = new Date("2026-12-14T23:17:00.000Z");
  assert.equal(nigeriaToday(now), "2026-12-15");
  assert.equal(validReceiptPaymentDate("2026-12-15", now), true);
  assert.equal(validReceiptPaymentDate("2026-12-16", now), false);
});

test("rejects impossible calendar dates and allows past payments", () => {
  const now = new Date("2026-12-15T12:00:00.000Z");
  assert.equal(validReceiptPaymentDate("2026-02-30", now), false);
  assert.equal(validReceiptPaymentDate("2026-12-01", now), true);
});
