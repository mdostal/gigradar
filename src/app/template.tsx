import type { ReactNode } from "react";

/** Remounts on every navigation, so each route gets the short `.page-enter` rise (off under reduced motion). */
export default function Template({ children }: { children: ReactNode }) {
  return <div className="page-enter">{children}</div>;
}
