"use client";

import { useState } from "react";

export function CopyReply({ body, destination }: { body: string; destination?: string }) {
  const [notice, setNotice] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(body);
      setNotice("Draft copied. Nothing sent.");
    } catch {
      setNotice("Clipboard unavailable. Select and copy the draft above.");
    }
  }

  // Keep navigation in the owner's click so popup blocking cannot swallow
  // the new tab while we wait for clipboard permission.
  return <>
    {destination
      ? <a className="underline" href={destination} target="_blank" rel="noopener noreferrer" onClick={copy}>
          Approve, copy and open thread on {new URL(destination).hostname}
        </a>
      : <button type="button" className="underline" onClick={copy}>Approve and copy</button>}
    <p role="status">{notice}</p>
  </>;
}
