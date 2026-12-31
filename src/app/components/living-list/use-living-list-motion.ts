"use client";

import { useCallback, useLayoutEffect, useRef } from "react";

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined") return true;
  if (document.documentElement.dataset.motion === "reduced") return true;
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

/**
 * FLIP animation hook for living-list rows.
 * Measures each registered row's vertical position before and after a reorder
 * and smoothly glides it into its new slot when motion is enabled.
 */
export function useLivingListFlip(orderKey: string) {
  const nodesRef = useRef<Map<string, HTMLElement>>(new Map());
  const prevTopsRef = useRef<Map<string, number>>(new Map());

  const registerRow = useCallback((id: string, node: HTMLElement | null) => {
    if (node) {
      nodesRef.current.set(id, node);
    } else {
      nodesRef.current.delete(id);
    }
  }, []);

  useLayoutEffect(() => {
    const nextTops = new Map<string, number>();
    for (const [id, el] of nodesRef.current.entries()) {
      nextTops.set(id, el.getBoundingClientRect().top);
    }

    if (!prefersReducedMotion()) {
      for (const [id, el] of nodesRef.current.entries()) {
        const prevTop = prevTopsRef.current.get(id);
        const nextTop = nextTops.get(id);
        if (prevTop === undefined || nextTop === undefined) continue;
        const deltaY = prevTop - nextTop;
        if (Math.abs(deltaY) < 1) continue;

        el.style.transition = "none";
        el.style.transform = `translateY(${deltaY}px)`;
        // Force reflow so the browser registers the inverted start position.
        void el.getBoundingClientRect();
        el.style.transition = "transform var(--mt-duration-move, 260ms) var(--mt-ease-out, cubic-bezier(0.22, 1, 0.36, 1))";
        el.style.transform = "translateY(0)";
      }
    }

    prevTopsRef.current = nextTops;
  }, [orderKey]);

  return { registerRow };
}
