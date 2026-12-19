"use client";

import { createContext, useContext } from "react";

// PANT-3053: the T3 side tab opens `/?embed=janus&t3=1`. The mode is kept in
// sessionStorage so a full page load inside that tab (a reload, or a link
// that drops the query) keeps the T3 workspace instead of the standard app.
export const T3_MODE_KEY = "gigradar:t3-mode";

export function t3ModeFromParams(params: { get(name: string): string | null } | null): boolean {
  return params?.get("t3") === "1" && params.get("embed") === "janus";
}

export const T3ModeContext = createContext(false);

export function useT3Mode(): boolean {
  return useContext(T3ModeContext);
}

/** Renders its children only outside the T3 side tab. */
export function OutsideT3({ children }: { children: React.ReactNode }) {
  return useT3Mode() ? null : children;
}

/** Renders its children only inside the T3 side tab. */
export function InsideT3({ children }: { children: React.ReactNode }) {
  return useT3Mode() ? children : null;
}
