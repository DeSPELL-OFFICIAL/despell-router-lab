"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { Prepared } from "@/lib/reactive/card";
import { readClient } from "@/lib/reactive/clients";
import type { Plan } from "@/lib/reactive/plan";
import type { Platform } from "@/lib/reactive/platform";
import { problemOf } from "@/lib/reactive/problems";
import { simulatePlan } from "@/lib/reactive/simulate";

/*
  A plan and its simulation, made together so the card can never pair a
  simulation with another plan. Built again when its inputs change, and every
  `everyMs` so the simulation is of a recent block.
*/
export function usePrepared<P extends Plan>(platform: Platform, key: readonly unknown[], build: (nowSec: number) => P, enabled: boolean, everyMs = 12_000) {
  const q = useQuery({
    queryKey: ["reactive-prep", ...key],
    queryFn: async (): Promise<Prepared> => {
      const plan = build(Math.floor(Date.now() / 1000));
      return { plan, sim: await simulatePlan(readClient, platform, plan) };
    },
    enabled,
    refetchInterval: enabled ? everyMs : false,
    placeholderData: keepPreviousData,
    retry: 0,
  });
  return {
    prepared: enabled ? (q.data ?? null) : null,
    stale: q.isPlaceholderData,
    preparedAt: q.dataUpdatedAt,
    error: q.error && !q.data ? problemOf(q.error, "reading") : null,
  };
}
