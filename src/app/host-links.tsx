"use client";

import { useEffect } from "react";

/**
 * Where a clicked link should go when this page is shown inside T3 Code:
 * "host" is T3's own browser tab, "here" keeps a gigradar page in the frame.
 * Exported so it is directly assertable in tests without rendering.
 */
export function frameLinkTarget(href: string, target: string, pageOrigin: string): "host" | "here" | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.origin !== pageOrigin) return "host";
  return target === "_blank" ? "here" : null;
}

/** T3's frame can't open windows, so hand outside links to it. In a normal browser this does nothing. */
export function HostLinks() {
  useEffect(() => {
    if (window.parent === window) return;
    const host = window.location.ancestorOrigins?.[0];
    if (!host) return;
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0) return;
      const link = event.target instanceof Element ? event.target.closest("a") : null;
      if (!link?.href || link.hasAttribute("download")) return;
      const target = frameLinkTarget(link.href, link.target, window.location.origin);
      if (target === null) return;
      event.preventDefault();
      if (target === "here") window.location.assign(link.href);
      else window.parent.postMessage({ type: "t3code:open-link", url: link.href }, host);
    };
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  }, []);
  return null;
}
