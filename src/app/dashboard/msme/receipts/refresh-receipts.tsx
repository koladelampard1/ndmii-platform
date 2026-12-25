"use client";

import { useRouter } from "next/navigation";
import { useEffect, useTransition } from "react";

export function RefreshReceipts() {
  const router = useRouter();
  const [pending, startTransition] = useTransition();

  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === "visible") router.refresh();
    };
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) refresh();
    };
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("pageshow", restore);
    return () => {
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("pageshow", restore);
    };
  }, [router]);

  return (
    <button type="button" disabled={pending} onClick={() => startTransition(() => router.refresh())}
      className="rounded-lg border px-4 py-3 font-semibold text-emerald-800 disabled:opacity-60">
      {pending ? "Refreshing…" : "Refresh receipts"}
    </button>
  );
}
