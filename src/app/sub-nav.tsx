"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

/** A row of sibling pages under one nav item (e.g. Pipeline: in conversation, apply queue, sent). */
export function SubNav({ label, links }: { label: string; links: { href: string; label: string }[] }) {
  const pathname = usePathname();
  return (
    <nav aria-label={label} className="mt-4 flex gap-1 overflow-x-auto border-b border-theme-surface-border">
      {links.map((link) => {
        const active = pathname === link.href;
        return (
          <Link
            key={link.href}
            href={link.href}
            aria-current={active ? "page" : undefined}
            className={`-mb-px inline-flex min-h-11 shrink-0 items-center border-b-2 px-3 text-sm font-medium transition-colors ${
              active
                ? "border-theme-accent text-theme-text"
                : "border-transparent text-theme-text-dim hover:border-theme-surface-border-strong hover:text-theme-text"
            }`}
          >
            {link.label}
          </Link>
        );
      })}
    </nav>
  );
}

export const PIPELINE_LINKS = [
  { href: "/pipeline", label: "In conversation" },
  { href: "/apply", label: "Apply queue" },
  { href: "/applied", label: "Sent" },
];
