"use client";

import { useState } from "react";

type ShareReceiptButtonProps = {
  receiptId: string;
  receiptNumber: string;
  businessName: string;
};

function receiptFilename(receiptNumber: string) {
  const safeName = receiptNumber.trim().replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return `${safeName || "receipt"}.pdf`;
}

function downloadFile(file: File) {
  const objectUrl = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = file.name;
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1_000);
}

export function ShareReceiptButton({ receiptId, receiptNumber, businessName }: ShareReceiptButtonProps) {
  const [status, setStatus] = useState<"idle" | "preparing" | "shared" | "downloaded" | "error">("idle");

  const shareReceipt = async (downloadOnly = false) => {
    const mobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)
      || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    setStatus("preparing");

    try {
      const response = await fetch(`/api/msme/receipts/${encodeURIComponent(receiptId)}/pdf`, {
        credentials: "include",
        cache: "no-store",
      });

      const contentType = response.headers.get("content-type") ?? "";
      if (!response.ok || !contentType.includes("application/pdf")) {
        throw new Error("Unable to prepare receipt.");
      }
      const blob = await response.blob();
      const file = new File([blob], receiptFilename(receiptNumber), { type: "application/pdf" });
      const shareData = {
        files: [file],
        title: `Receipt ${receiptNumber}`,
        text: `Payment receipt ${receiptNumber} from ${businessName}.`,
      };

      if (!downloadOnly && mobile && navigator.share && navigator.canShare?.({ files: [file] })) {
        try {
          await navigator.share(shareData);
          setStatus("shared");
          return;
        } catch (error) {
          if (error instanceof DOMException && error.name === "AbortError") {
            setStatus("idle");
            return;
          }
          // A browser may reject sharing after the PDF fetch consumes user activation.
        }
      }

      downloadFile(file);
      setStatus("downloaded");
    } catch (error) {
      console.error("[receipt-share][failed]", error);
      setStatus("error");
    }
  };

  const label = status === "preparing" ? "Preparing receipt…" : "Share via WhatsApp";

  return (
    <div className="flex flex-col items-start gap-1">
      <button
        type="button"
        data-whatsapp-share
        onClick={() => shareReceipt()}
        disabled={status === "preparing"}
        className="rounded-lg bg-[#25D366] px-4 py-2 text-sm font-semibold text-emerald-950 hover:bg-[#20bd5a] disabled:cursor-wait disabled:opacity-60"
      >
        {label}
      </button>
      <button type="button" className="py-2 text-sm font-semibold text-emerald-800 underline"
        disabled={status === "preparing"} onClick={() => shareReceipt(true)}>
        Download receipt PDF
      </button>
      <p aria-live="polite" className="max-w-64 text-xs text-slate-500">
        {status === "shared" && "Check your selected app to finish sending."}
        {status === "downloaded" && <>Download started. Attach the PDF in WhatsApp or <a href="https://web.whatsapp.com/" target="_blank" rel="noopener noreferrer" className="font-bold underline">open WhatsApp Web</a>.</>}
        {status === "error" && "The receipt could not be prepared. Please try again."}
        {status === "idle" && "On mobile, choose WhatsApp. On desktop, download the PDF and attach it in WhatsApp Web."}
      </p>
    </div>
  );
}
