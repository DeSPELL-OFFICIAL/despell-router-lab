"use client";

import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import type { Address } from "viem";
import { useConnection, useSwitchChain } from "wagmi";
import { useWalletPicker } from "@/components/wallet/providers";
import type { Prerequisite } from "@/components/sign-card/sign-card";
import type { Board } from "@/lib/reactive/board";
import { CHAIN_NAME, type Platform } from "@/lib/reactive/platform";
import type { Params } from "@/lib/reactive/reads";
import type { WatchHealth } from "@/lib/reactive/owner";
import type { Wallet } from "@/lib/reactive/swap-plan";
import { firstLine } from "@/lib/swap/outcome";
import { RIGHT_CHAIN, useBoard, useClock, useOwnPositions, useParams, useWalletRead, useWatch } from "./use-live";

/* What every panel reads, read once for the page. */

export type Live = {
  platform: Platform;
  amountIn: bigint;
  setAmountIn: (a: bigint) => void;
  board: Board | null;
  boardFailing: boolean;
  /** Where the connected account's pools are on the hook; null until that was read. */
  ownPositions: readonly number[] | null;
  /** Whether reading that keeps failing. */
  ownFailing: boolean;
  freshBoard: () => Promise<Board>;
  params: Params | null;
  watch: WatchHealth | null;
  watchFailing: boolean;
  account: Address | null;
  rightNetwork: boolean;
  wallet: Wallet | null;
  /** This browser's clock, ms, ticking every second; 0 before the first tick. */
  now: number;
  /** Connect or switch, when the wallet is not ready; null when it is. */
  walletStep: (onError: (message: string) => void) => Prerequisite | null;
};

const LiveContext = createContext<Live | null>(null);

export function useLive(): Live {
  const live = useContext(LiveContext);
  if (!live) throw new Error("useLive outside LiveProvider");
  return live;
}

/** 1 USDC: an amount the testnet pools can fill, so the first quote shows a route. */
export const DEFAULT_AMOUNT = 1_000_000n;

export function LiveProvider({ platform, children }: { platform: Platform; children: ReactNode }) {
  const [amountIn, setAmountIn] = useState(DEFAULT_AMOUNT);
  const connection = useConnection();
  const account = connection.address ?? null;
  const picker = useWalletPicker();
  const switchChain = useSwitchChain();
  // Among many pools the board reads the first and newest ones; the visitor's own are read too, wherever they are.
  const own = useOwnPositions(platform, account);
  const b = useBoard(platform, amountIn, own.positions ?? undefined);
  const params = useParams(platform);
  const watch = useWatch(platform);
  const wallet = useWalletRead(platform, account);
  const now = useClock();
  const rightNetwork = connection.chainId === RIGHT_CHAIN;
  const value = useMemo<Live>(
    () => ({
      platform,
      amountIn,
      setAmountIn,
      board: b.board,
      boardFailing: b.failing,
      ownPositions: own.positions,
      ownFailing: own.failed,
      freshBoard: b.fresh,
      params: params.data ?? null,
      watch: watch.data ?? null,
      watchFailing: watch.isError,
      account,
      rightNetwork,
      wallet: wallet.data && account && wallet.data.account.toLowerCase() === account.toLowerCase() ? wallet.data : null,
      now,
      walletStep: (onError) => {
        if (!account) return { label: "Connect wallet", onClick: () => picker.setOpen(true), busy: connection.status === "connecting" };
        if (!rightNetwork) return { label: `Switch to ${CHAIN_NAME}`, onClick: () => switchChain.mutate({ chainId: RIGHT_CHAIN }, { onError: (e) => onError(`Network not switched: ${firstLine(e)}`) }), busy: switchChain.isPending };
        return null;
      },
    }),
    [platform, amountIn, b.board, b.failing, own.positions, own.failed, b.fresh, params.data, watch.data, watch.isError, account, rightNetwork, wallet.data, now, picker, connection.status, switchChain],
  );
  return <LiveContext.Provider value={value}>{children}</LiveContext.Provider>;
}
