"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { DEPLOYMENT, type CircuitDeployment } from "@/lib/circuit/circuit";
import { checkFromQuery, checkFromReading, circuitGate, newestFailure, UNREACHABLE_TITLE, type CircuitCheck, type ReadFailure } from "@/lib/circuit/check";
import { readLive, xLayerJsonRpc, type LivePool, type LiveReading } from "@/lib/circuit/live-judgment";
import { xLayerClient } from "@/lib/circuit/xlayer-eval";
import type { ContestGate } from "@/lib/swap/view";

const firstLine = (e: unknown) => (e instanceof Error ? ((e as { shortMessage?: string }).shortMessage ?? e.message) : String(e)).split("\n")[0];

const liveKey = (deployment: CircuitDeployment, pool: LivePool, amountRaw: bigint) =>
  ["live-judgment", deployment.processor, deployment.circuitId.toString(), pool.card.pool, amountRaw.toString()] as const;

const readNow = (pool: LivePool, amountRaw: bigint) =>
  readLive(pool, amountRaw, { rpc: xLayerJsonRpc(), client: xLayerClient(), deployment: DEPLOYMENT, nowMs: Date.now() });

/**
 * The live check for one pool and one trade amount: the pool read on X Layer and judged by the circuit, once when
 * the page opens and again on [Re-judge]. "checking" until it is in, which keeps a card's sign button off. No
 * background refetch (reconnect, focus, remount) turns a finished check back to checking: a pending gate between two
 * transactions would stop a swap halfway.
 *
 * `recheck` judges the pool again from scratch, for the card to call right before each transaction. Its reading
 * replaces the one on screen, so the page shows the judgment the transaction went out on; when it cannot read X Layer,
 * that failure is the newest outcome on screen too (X Layer not reached, held) until a later reading.
 */
export function useLiveCheck(
  pool: LivePool,
  amountRaw: bigint,
): { check: CircuitCheck; rejudge: () => void; asking: boolean; rejudgeFailed: boolean; recheck: () => Promise<ContestGate> } {
  const deployment = DEPLOYMENT;
  const queryClient = useQueryClient();
  const key = liveKey(deployment, pool, amountRaw);
  const keyText = key.join("|");
  const [recheckFailure, setRecheckFailure] = useState<(ReadFailure & { key: string }) | null>(null);
  const q = useQuery({
    queryKey: key,
    queryFn: () => readNow(pool, amountRaw),
    retry: 1,
    staleTime: Infinity,
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  });
  const [rejudging, setRejudging] = useState(false);
  const rejudge = () => {
    setRejudging(true);
    void q.refetch().finally(() => setRejudging(false));
  };
  const recheck = useCallback(async (): Promise<ContestGate> => {
    let reading: LiveReading;
    try {
      reading = await readNow(pool, amountRaw);
    } catch (error) {
      const reason = firstLine(error);
      setRecheckFailure({ key: liveKey(deployment, pool, amountRaw).join("|"), reason, at: Date.now() });
      return { state: "hold", title: UNREACHABLE_TITLE, items: `· ${reason}` };
    }
    queryClient.setQueryData(liveKey(deployment, pool, amountRaw), reading);
    return circuitGate(checkFromReading(deployment, reading));
  }, [pool, amountRaw, deployment, queryClient]);
  const failure = newestFailure(
    q.error ? { reason: firstLine(q.error), at: q.errorUpdatedAt } : null,
    recheckFailure?.key === keyText ? recheckFailure : null,
  );
  const { check, rejudgeFailed } = checkFromQuery(deployment, {
    rejudging,
    data: q.data,
    dataUpdatedAt: q.dataUpdatedAt,
    failure: failure?.reason ?? null,
    failureUpdatedAt: failure?.at ?? 0,
  });
  return { check, rejudge, asking: check.kind === "checking", rejudgeFailed, recheck };
}
