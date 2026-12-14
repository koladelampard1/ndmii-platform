"use client";

import { useState } from "react";

export function CopyPublicLink({ url }: { url: string }) {
  const [copied, setCopied] = useState(false);
  return <div className="flex flex-wrap gap-2">
    <input aria-label="Public invoice link" readOnly value={url} onFocus={(event) => event.currentTarget.select()} className="min-w-0 flex-1 rounded-lg border border-slate-200 px-3 py-2 text-xs" />
    <button type="button" onClick={async () => { try { await navigator.clipboard.writeText(url); setCopied(true); } catch { setCopied(false); } }} className="rounded-lg bg-blue-800 px-3 py-2 text-sm font-semibold text-white">{copied ? "Copied" : "Copy link"}</button>
    <a href={url} target="_blank" rel="noreferrer" className="rounded-lg border border-blue-200 px-3 py-2 text-sm font-semibold text-blue-800">Open link</a>
  </div>;
}
