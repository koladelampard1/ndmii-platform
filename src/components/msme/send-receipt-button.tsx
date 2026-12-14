"use client";

import { useFormStatus } from "react-dom";

export function SendReceiptButton() {
  const { pending } = useFormStatus();
  return <button type="submit" disabled={pending} className="rounded-lg border border-emerald-700 px-4 py-2 text-sm font-semibold text-emerald-800 hover:bg-emerald-50 disabled:cursor-wait disabled:opacity-60">
    {pending ? "Sending receipt…" : "Send receipt by email"}
  </button>;
}
