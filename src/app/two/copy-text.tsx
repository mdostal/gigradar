"use client";

import { useState } from "react";

/** Copies the approved text. It sends nothing and approves nothing. */
export function CopyText({ text, className }: { text: string; className: string }) {
  const [notice, setNotice] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setNotice("Copied. Nothing was sent.");
    } catch {
      setNotice("The clipboard is not available. Select the text above and copy it.");
    }
  }
  return (
    <>
      <button type="button" className={className} onClick={copy}>Copy the text</button>
      <span role="status" className="self-center text-sm text-brand-text-dim">{notice}</span>
    </>
  );
}
