"use client";

import { useEffect } from "react";
import { getRenderedProfile, setRenderedProfile } from "./rendered-profile-client";

/** Records the profile the page on screen was rendered for; renders nothing. */
export function RenderedProfileSync({ id }: { id: string }) {
  useEffect(() => {
    setRenderedProfile(id);
    return () => {
      if (getRenderedProfile() === id) setRenderedProfile(null);
    };
  }, [id]);
  return null;
}
