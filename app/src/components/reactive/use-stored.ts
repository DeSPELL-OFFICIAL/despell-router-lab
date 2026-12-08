"use client";

import { useCallback, useSyncExternalStore } from "react";

/*
  A small per-browser memory (localStorage), for what the chain cannot say:
  that this visitor saw a refusal, or which positions they added. It may be
  empty or blocked; the page works without it.
*/

const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

function read(key: string): string | null {
  try {
    return window.localStorage.getItem(`reactive:${key}`);
  } catch {
    return null;
  }
}

export function writeStored(key: string, value: string | null) {
  try {
    if (value === null) window.localStorage.removeItem(`reactive:${key}`);
    else window.localStorage.setItem(`reactive:${key}`, value);
  } catch {
    // Not stored: the page asks again next time.
  }
  listeners.forEach((fn) => fn());
}

export function useStored(key: string | null): [string | null, (value: string | null) => void] {
  const value = useSyncExternalStore(
    subscribe,
    () => (key ? read(key) : null),
    () => null,
  );
  const set = useCallback((v: string | null) => {
    if (key) writeStored(key, v);
  }, [key]);
  return [value, set];
}
